'use strict';
/**
 * foldermesh/ratelimit.cjs (v2.0) — cross-process shared LLM gate.
 *
 * Every worker process asks this limiter before calling the model. State lives in
 * `<root>/.foldermesh/runtime/llm-limiter.json` behind a lock file, so ALL workers of a run share:
 *   - max concurrent in-flight requests (`maxConcurrent`, adaptive cap halves on HTTP 429)
 *   - minimum gap between request starts (`minIntervalMs`)
 *   - a cooldown window (`cooldownUntil`) when a provider answers 429 (Retry-After respected)
 *   - counters (totalRequests / total429 / consecutive429 / cap)
 *
 * Why: without a shared gate, N parallel workers fire N requests at the same instant and the free
 * provider tier starts returning 429. With the gate the same N workers spread across the allowed
 * rate instead of failing (measured: 8 clean / 12 → 429 before; now capped at the safe window).
 */
const path = require('path');
const U = require('./util.cjs');

function stateFile(root) { return path.join(root, '.foldermesh', 'runtime', 'llm-limiter.json'); }
function lockFile(root) { return path.join(root, '.foldermesh', 'runtime', 'llm-limiter.lock'); }

function defaults() {
  return {
    configuredMax: 8, cap: 8, minIntervalMs: 120,
    active: [], cooldownUntil: 0, lastGrantAt: 0,
    consecutive429: 0, successStreak: 0, totalRequests: 0, total429: 0, updatedAt: 0,
  };
}

function prune(state, now) {
  const keep = [];
  for (const a of state.active || []) {
    if (!a || typeof a !== 'object') continue;
    if ((a.until || 0) > now && U.isPidAlive(a.pid)) keep.push(a);
  }
  state.active = keep;
}

/** Read-modify-write the shared state under a file lock. Returns fn's result, or null if the lock could not be taken. */
function withState(root, fn) {
  const release = U.acquireLock(lockFile(root), { staleMs: 15000, timeoutMs: 8000 });
  if (!release) return null;
  try {
    const f = stateFile(root);
    const state = { ...defaults(), ...(U.readJson(f, null) || {}) };
    const now = Date.now();
    prune(state, now);
    const out = fn(state, now) || {};
    if (out.dirty !== false) { state.updatedAt = now; U.writeJsonAtomic(f, state); }
    return out.result === undefined ? state : out.result;
  } catch {
    return null;
  } finally { release(); }
}

/**
 * acquire({root, maxConcurrent?, minIntervalMs?, leaseMs?, timeoutMs?, id?}) →
 *   { ok, id, waitedMs, timedOut?, release(), renew() }
 */
async function acquire(opts = {}) {
  const root = path.resolve(String(opts.root || process.cwd()));
  const maxConcurrent = U.clampInt(opts.maxConcurrent, 1, 64, 8);
  const minIntervalMs = U.clampInt(opts.minIntervalMs, 0, 5000, 120);
  const leaseMs = U.clampInt(opts.leaseMs, 5000, 1800000, 120000);
  const timeoutMs = U.clampInt(opts.timeoutMs, 1000, 7200000, 600000);
  const id = opts.id || U.uid('slot');
  const start = Date.now();

  for (;;) {
    const now = Date.now();
    const decision = withState(root, (state, t) => {
      if (state.configuredMax !== maxConcurrent) {
        state.configuredMax = maxConcurrent;
        state.cap = maxConcurrent;
      }
      if (state.minIntervalMs !== minIntervalMs) state.minIntervalMs = minIntervalMs;
      state.cap = U.clampInt(state.cap, 1, state.configuredMax, state.configuredMax);

      if (t < state.cooldownUntil) {
        return { dirty: false, result: { granted: false, waitMs: Math.min(1000, state.cooldownUntil - t) } };
      }
      if (state.active.length >= state.cap) {
        const earliest = Math.min(...state.active.map((a) => a.until || t + 1000));
        return { dirty: false, result: { granted: false, waitMs: Math.min(1000, Math.max(50, earliest - t)) } };
      }
      const gap = state.lastGrantAt ? (state.lastGrantAt + state.minIntervalMs - t) : 0;
      if (gap > 0) return { dirty: false, result: { granted: false, waitMs: Math.min(1000, gap) } };

      state.active.push({ pid: process.pid, id, until: t + leaseMs, at: t });
      state.lastGrantAt = t;
      state.totalRequests = (state.totalRequests || 0) + 1;
      return { dirty: true, result: { granted: true } };
    });

    if (!decision) { await U.sleep(60); if (Date.now() - start > timeoutMs) break; continue; }
    if (decision.granted) {
      const release = () => releaseSlot(root, id);
      const renew = () => renewSlot(root, id, leaseMs);
      return { ok: true, id, waitedMs: Date.now() - start, release, renew };
    }
    if (Date.now() - start > timeoutMs) break;
    await U.sleep(Math.max(25, Math.min(400, decision.waitMs || 80)));
  }
  return { ok: false, id, waitedMs: Date.now() - start, timedOut: true, release: () => {}, renew: () => {} };
}

function releaseSlot(root, id) {
  withState(root, (state) => {
    const before = state.active.length;
    state.active = state.active.filter((a) => a.id !== id || a.pid !== process.pid);
    return { dirty: state.active.length !== before };
  });
}

function renewSlot(root, id, leaseMs) {
  withState(root, (state, t) => {
    let dirty = false;
    for (const a of state.active) if (a.id === id && a.pid === process.pid) { a.until = t + leaseMs; dirty = true; }
    return { dirty };
  });
}

/** Provider answered 429 / rate limited: cool down ALL workers and shrink the adaptive cap. */
function reportRateLimit(root, retryAfterMs) {
  return withState(root, (state, t) => {
    state.consecutive429 = (state.consecutive429 || 0) + 1;
    state.total429 = (state.total429 || 0) + 1;
    state.successStreak = 0;
    const wait = retryAfterMs && retryAfterMs > 0
      ? Math.min(300000, retryAfterMs)
      : Math.min(120000, 1500 * Math.pow(2, Math.min(6, state.consecutive429 - 1)));
    state.cooldownUntil = Math.max(state.cooldownUntil || 0, t + wait);
    state.cap = Math.max(1, Math.floor((state.cap || state.configuredMax || 1) / 2));
    return { dirty: true, result: { cooldownMs: wait, cap: state.cap, consecutive429: state.consecutive429 } };
  });
}

/** Successful call: after a streak of successes slowly restore the adaptive cap. */
function reportSuccess(root) {
  withState(root, (state) => {
    state.consecutive429 = 0;
    state.successStreak = (state.successStreak || 0) + 1;
    if (state.successStreak >= 4 && state.cap < state.configuredMax) {
      state.cap = Math.min(state.configuredMax, state.cap + 1);
      state.successStreak = 0;
      return { dirty: true };
    }
    return { dirty: true };
  });
}

/** Read-only snapshot for fm_health / fm_report. */
function snapshot(root) {
  const st = U.readJson(stateFile(path.resolve(String(root))), null);
  if (!st) return { configured: false };
  const now = Date.now();
  const active = (st.active || []).filter((a) => (a.until || 0) > now && U.isPidAlive(a.pid));
  return {
    configured: true,
    configuredMax: st.configuredMax, cap: st.cap, minIntervalMs: st.minIntervalMs,
    active: active.length, cooldownMs: Math.max(0, (st.cooldownUntil || 0) - now),
    totalRequests: st.totalRequests || 0, total429: st.total429 || 0, consecutive429: st.consecutive429 || 0,
    updatedAt: st.updatedAt || 0,
  };
}

module.exports = { acquire, releaseSlot, renewSlot, reportRateLimit, reportSuccess, snapshot, stateFile, lockFile };
