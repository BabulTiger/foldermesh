'use strict';
/**
 * foldermesh/util.cjs (v2.0) — dependency-free helpers: paths, atomic writes, locks, hashing,
 * JSONL logs, retry/backoff math, duration formatting.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function nowIso() { return new Date().toISOString(); }

function uid(prefix = 'fm') {
  const t = Date.now().toString(36);
  const r = crypto.randomBytes(4).toString('hex');
  return `${prefix}-${t}-${r}`;
}

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, obj) {
  writeFileAtomic(file, JSON.stringify(obj, null, 2));
}

/** Atomic text write: tmp file in the same dir + rename (retries on Windows EPERM/EBUSY). */
function writeFileAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try { fs.renameSync(tmp, file); return true; } catch (e) { lastErr = e; sleepSync(15 * (i + 1)); }
  }
  try { fs.unlinkSync(tmp); } catch {}
  throw lastErr || new Error('atomic write failed: ' + file);
}

/** True when `target` resolves inside `base` (or equals it). Prevents path traversal. */
function within(base, target) {
  const b = path.resolve(base);
  const t = path.resolve(target);
  const rel = path.relative(b, t);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Normalize a folder name given by a user/model: "src/api/" -> "src/api"; rejects absolute / traversal. */
function cleanFolderName(raw) {
  let s = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!s) return '';
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) throw new Error(`folder must be relative: ${raw}`);
  const parts = s.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) throw new Error(`folder may not contain '..': ${raw}`);
  if (parts.some((p) => /[<>:"|?*\x00-\x1f]/.test(p))) throw new Error(`folder has illegal characters: ${raw}`);
  return parts.join('/');
}

/** Safe relative path inside a folder (for generated files). */
function cleanRelPath(raw) {
  let s = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s) return '';
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) throw new Error(`file path must be relative: ${raw}`);
  const parts = s.split('/').filter((p) => p && p !== '.');
  if (!parts.length) return '';
  if (parts.some((p) => p === '..')) throw new Error(`file path may not contain '..': ${raw}`);
  if (parts.some((p) => /[<>:"|?*\x00-\x1f]/.test(p))) throw new Error(`file path has illegal characters: ${raw}`);
  return parts.join('/');
}

function clampInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}
function clampNum(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

function sleep(ms) { return new Promise((r) => setTimeout(r, Math.max(0, ms))); }
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms)); }
  catch { const end = Date.now() + ms; while (Date.now() < end) { /* spin */ } }
}

function fileSizeSafe(f) { try { return fs.statSync(f).size; } catch { return 0; } }

/* ------------------------------------------------------------- hashing */
function sha256(str) { return crypto.createHash('sha256').update(str).digest('hex'); }
function sha256File(file) { try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; } }

/* --------------------------------------------------------- pid / locks */
function isPidAlive(pid) {
  if (!pid || !Number.isFinite(Number(pid))) return false;
  try { process.kill(Number(pid), 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

/**
 * Cross-process lock file (exclusive create). Returns a release() function, or null on timeout.
 * Stale locks (owner pid dead or older than staleMs) are broken automatically.
 */
function acquireLock(lockPath, opts = {}) {
  const staleMs = opts.staleMs || 30000;
  const timeoutMs = opts.timeoutMs || 15000;
  const start = Date.now();
  ensureDir(path.dirname(lockPath));
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      let released = false;
      return () => {
        if (released) return; released = true;
        try {
          const cur = readJson(lockPath, null);
          if (cur && cur.pid === process.pid) fs.unlinkSync(lockPath);
        } catch {}
      };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') {
        if (Date.now() - start > timeoutMs) return null;
        sleepSync(10); continue;
      }
      // stale check
      try {
        const st = fs.statSync(lockPath);
        const info = readJson(lockPath, null);
        const dead = info && info.pid && !isPidAlive(info.pid);
        const old = Date.now() - st.mtimeMs > staleMs;
        if (dead || old) { try { fs.unlinkSync(lockPath); } catch {} continue; }
      } catch { /* lock vanished — retry */ }
      if (Date.now() - start > timeoutMs) return null;
      sleepSync(12 + Math.floor(Math.random() * 8));
    }
  }
}

/* --------------------------------------------------------- JSONL logs */
function appendJsonl(file, obj) {
  try { ensureDir(path.dirname(file)); fs.appendFileSync(file, JSON.stringify({ t: nowIso(), ...obj }) + '\n', 'utf8'); return true; }
  catch { return false; }
}
function readJsonl(file, maxLines = 2000) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const lines = raw.split('\n').filter(Boolean);
  const slice = lines.length > maxLines ? lines.slice(lines.length - maxLines) : lines;
  const out = [];
  for (const l of slice) { try { out.push(JSON.parse(l)); } catch {} }
  return out;
}

/* -------------------------------------------------------- retry helpers */
function parseRetryAfter(value) {
  if (!value) return null;
  const s = String(value).trim();
  const secs = Number(s);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(600000, Math.round(secs * 1000));
  const date = Date.parse(s);
  if (Number.isFinite(date)) return Math.min(600000, Math.max(0, date - Date.now()));
  return null;
}

/** Exponential backoff with full jitter. */
function backoffDelay(attempt, baseMs = 600, capMs = 30000) {
  const exp = Math.min(capMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  return Math.floor(Math.random() * exp);
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const p = Number(usage.prompt_tokens || usage.input_tokens || 0) || 0;
  const c = Number(usage.completion_tokens || usage.output_tokens || 0) || 0;
  const t = Number(usage.total_tokens || (p + c)) || (p + c);
  return { promptTokens: p, completionTokens: c, totalTokens: t };
}

function fmtDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return n + 'ms';
  if (n < 60000) return (n / 1000).toFixed(2) + 's';
  return Math.floor(n / 60000) + 'm ' + Math.round((n % 60000) / 1000) + 's';
}

function truncate(str, max) {
  const s = String(str == null ? '' : str);
  return s.length <= max ? s : s.slice(0, max) + '…';
}

module.exports = {
  nowIso, uid, ensureDir, readJson, writeJsonAtomic, writeFileAtomic, within, cleanFolderName, cleanRelPath,
  clampInt, clampNum, sleep, sleepSync, fileSizeSafe, sha256, sha256File, isPidAlive, acquireLock,
  appendJsonl, readJsonl, parseRetryAfter, backoffDelay, normalizeUsage, fmtDuration, truncate,
};
