'use strict';
/**
 * foldermesh/llm.cjs (v2.0) — OpenAI-compatible chat client with production reliability:
 *   - shared cross-process rate limiter (src/ratelimit.cjs) so parallel workers do not stampede the provider
 *   - Retry-After aware 429 cooldown + exponential backoff with full jitter
 *   - model fallback chain + per-model cooldown (models that just failed are skipped for a while)
 *   - optional streaming (SSE) with onDelta callbacks (worker emits live progress events)
 *   - usage normalization + optional cost estimate
 *
 * Config (env): FM_PROVIDER | FM_API_BASE | FM_API_KEY | FM_MODEL | FM_FALLBACK_MODELS | FM_TIMEOUT_MS | FM_MAX_TOKENS
 *   FM_RATE_MAX (shared max concurrent LLM calls, default 8) | FM_RATE_INTERVAL_MS (default 120)
 *   FM_STALL_COOLDOWN_MS (model cooldown after fatal error, default 600000)
 * Secrets are never logged.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const U = require('./util.cjs');
const RL = require('./ratelimit.cjs');

const PRESETS = {
  nvidia: {
    id: 'nvidia', baseUrl: 'https://integrate.api.nvidia.com/v1',
    keys: ['NVIDIA_API_KEY', 'FM_API_KEY'],
    defaultModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    fallbacks: ['nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'],
    disableThinking: true,
  },
  openrouter: {
    id: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1',
    keys: ['OPENROUTER_API_KEY', 'FM_API_KEY'],
    defaultModel: 'nvidia/nemotron-3.5-super-vl:free', fallbacks: [], disableThinking: false,
  },
  openai: { id: 'openai', baseUrl: 'https://api.openai.com/v1', keys: ['OPENAI_API_KEY', 'FM_API_KEY'], defaultModel: 'gpt-4o-mini', fallbacks: [], disableThinking: false },
  deepseek: { id: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', keys: ['DEEPSEEK_API_KEY', 'FM_API_KEY'], defaultModel: 'deepseek-chat', fallbacks: [], disableThinking: false },
  groq: { id: 'groq', baseUrl: 'https://api.groq.com/openai/v1', keys: ['GROQ_API_KEY', 'FM_API_KEY'], defaultModel: 'llama-3.3-70b-versatile', fallbacks: [], disableThinking: false },
};
const ORDER = ['nvidia', 'openrouter', 'openai', 'deepseek', 'groq'];

/** USD per 1M tokens (prompt, completion). Free/unknown = 0. Override with FM_PRICE_JSON. */
const PRICES = {
  'gpt-4o-mini': [0.15, 0.6], 'gpt-4o': [2.5, 10], 'deepseek-chat': [0.27, 1.1],
  'llama-3.3-70b-versatile': [0.59, 0.79],
};

function firstEnv(env, keys) {
  for (const k of keys) { const v = env[k]; if (v && String(v).trim()) return { name: k, value: String(v).trim() }; }
  return null;
}
function splitList(s) {
  if (!s) return null;
  return String(s).split(',').map((x) => x.trim()).filter(Boolean);
}

function detectConfig(env = process.env) {
  const forced = String(env.FM_PROVIDER || '').trim().toLowerCase();
  if (env.FM_API_BASE) {
    const key = env.FM_API_KEY || (forced && PRESETS[forced] && firstEnv(env, PRESETS[forced].keys)?.value) || '';
    const model = String(env.FM_MODEL || '').trim();
    return { provider: forced || 'custom', baseUrl: env.FM_API_BASE.replace(/\/+$/, ''), apiKey: key, model, fallbacks: splitList(env.FM_FALLBACK_MODELS) || [], disableThinking: false, hasKey: !!key };
  }
  let preset = forced && PRESETS[forced] ? PRESETS[forced] : null;
  if (!preset) for (const id of ORDER) { if (firstEnv(env, PRESETS[id].keys)) { preset = PRESETS[id]; break; } }
  if (!preset) return null;
  const key = firstEnv(env, preset.keys);
  const model = String(env.FM_MODEL || preset.defaultModel || '').trim();
  const fallbacks = splitList(env.FM_FALLBACK_MODELS) || preset.fallbacks.slice();
  return { provider: preset.id, baseUrl: preset.baseUrl, apiKey: key ? key.value : '', model, fallbacks: fallbacks.filter((m) => m !== model), disableThinking: preset.disableThinking, keyEnv: key ? key.name : null, hasKey: !!(key && key.value) };
}

function priceFor(model) {
  try {
    const override = process.env.FM_PRICE_JSON ? JSON.parse(process.env.FM_PRICE_JSON) : null;
    if (override && override[model]) return override[model];
  } catch {}
  for (const k of Object.keys(PRICES)) if (model === k || model.endsWith('/' + k)) return PRICES[k];
  return [0, 0];
}
function costUsd(model, usage) {
  const [pin, pout] = priceFor(model);
  return Number(((usage.promptTokens / 1e6) * pin + (usage.completionTokens / 1e6) * pout).toFixed(6));
}

/* ------------------------------------------------------- model health (shared) */
function healthFile() { return path.join(os.homedir(), '.foldermesh', 'model-health.json'); }
function readHealth() { return U.readJson(healthFile(), {}) || {}; }
function modelKey(model) { return String(model || '').toLowerCase(); }
function isCooling(model) {
  const h = readHealth()[modelKey(model)];
  return !!(h && h.until && h.until > Date.now());
}
function markFailure(model, ms) {
  try {
    const h = readHealth();
    h[modelKey(model)] = { until: Date.now() + (ms || 600000), at: Date.now() };
    U.writeJsonAtomic(healthFile(), h);
  } catch {}
}
function markSuccess(model) {
  try {
    const h = readHealth();
    if (h[modelKey(model)]) { delete h[modelKey(model)]; U.writeJsonAtomic(healthFile(), h); }
  } catch {}
}
function healthSnapshot() { return readHealth(); }

/* --------------------------------------------------------------- streaming */
async function readSse(res, onDelta) {
  let text = '';
  let finishReason = null;
  let usage = null;
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line || !line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let j; try { j = JSON.parse(payload); } catch { continue; }
        const ch = j.choices && j.choices[0];
        const delta = ch && ch.delta && ch.delta.content ? String(ch.delta.content) : '';
        if (delta) { text += delta; if (onDelta) { try { onDelta(delta, text.length); } catch {} } }
        if (ch && ch.finish_reason) finishReason = ch.finish_reason;
        if (j.usage) usage = j.usage;
      }
    }
  } catch (e) {
    // if we already have text, return what we got; otherwise surface the error
    if (!text.trim()) throw e;
  }
  return { text, finishReason, usage };
}

/**
 * One chat completion with limiter + retries + model fallback.
 * opts: { model?, fallbacks?, config?, maxTokens?, timeoutMs?, retries?, temperature?, thinking?,
 *         stream?, onDelta?, limiter?: { root, maxConcurrent?, minIntervalMs? }, signal? }
 * Returns { text, model, usage, finishReason, attempts, latencyMs, costUsd, waitedMs, rateLimited, streamed }
 */
async function chat(messages, opts = {}) {
  const cfg = opts.config || detectConfig();
  if (!cfg) throw new Error('no AI provider configured: set NVIDIA_API_KEY / OPENROUTER_API_KEY / OPENAI_API_KEY / FM_API_KEY (or FM_API_BASE + FM_API_KEY)');
  if (!cfg.apiKey) throw new Error(`provider ${cfg.provider} needs an API key`);
  const all = [opts.model || cfg.model, ...(opts.fallbacks || cfg.fallbacks || [])].filter(Boolean);
  // put non-cooling models first (stable order)
  const models = [...all.filter((m) => !isCooling(m)), ...all.filter((m) => isCooling(m))];
  if (!models.length) throw new Error('no model configured: set FM_MODEL or pass model');
  const timeoutMs = U.clampInt(opts.timeoutMs || process.env.FM_TIMEOUT_MS, 5000, 1800000, 120000);
  const maxTokens = U.clampInt(opts.maxTokens || process.env.FM_MAX_TOKENS, 64, 32000, 8000);
  const retries = U.clampInt(opts.retries === undefined ? 2 : opts.retries, 0, 6, 2);
  const limiter = opts.limiter ? { root: opts.limiter.root, maxConcurrent: opts.limiter.maxConcurrent || U.clampInt(process.env.FM_RATE_MAX, 1, 64, 8), minIntervalMs: opts.limiter.minIntervalMs === undefined ? U.clampInt(process.env.FM_RATE_INTERVAL_MS, 0, 5000, 120) : opts.limiter.minIntervalMs } : null;

  let lastErr = null; let attempts = 0; let waitedMs = 0; let rateLimited = false;
  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi];
    if (all.length > 1 && isCooling(model) && mi < all.filter((m) => !isCooling(m)).length) continue;
    for (let attempt = 0; attempt <= retries; attempt++) {
      attempts++;
      let slot = null;
      const t0 = Date.now();
      try {
        if (limiter) {
          slot = await RL.acquire({ root: limiter.root, maxConcurrent: limiter.maxConcurrent, minIntervalMs: limiter.minIntervalMs, timeoutMs: timeoutMs + 60000 });
          if (!slot.ok) throw Object.assign(new Error('limiter wait timed out'), { retryable: true, status: 429 });
          waitedMs += slot.waitedMs;
        }
        const body = { model, messages, temperature: opts.temperature === undefined ? 0.15 : opts.temperature, max_tokens: maxTokens, stream: !!opts.stream };
        if (cfg.disableThinking && !opts.thinking) body.chat_template_kwargs = { enable_thinking: false };
        const controller = new AbortController();
        const onAbort = () => { try { controller.abort(); } catch {} };
        if (opts.signal) { if (opts.signal.aborted) controller.abort(); else opts.signal.addEventListener('abort', onAbort, { once: true }); }
        const timer = setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs);
        let res;
        try {
          res = await fetch(`${cfg.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}`, accept: opts.stream ? 'text/event-stream' : 'application/json' },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        } finally { /* timer cleared below */ }
        if (!res.ok) {
          clearTimeout(timer);
          const errText = (await res.text().catch(() => '')).slice(0, 400);
          const retryAfter = U.parseRetryAfter(res.headers.get('retry-after') || res.headers.get('x-ratelimit-reset-after'));
          const fatalForModel = [400, 404, 410, 422].includes(res.status) && /degraded|end of life|not supported|unsupported|does not exist|invalid model|unknown model|model.*not.*found/i.test(errText);
          const e = new Error(`HTTP ${res.status} (${model}): ${errText}`);
          e.status = res.status; e.errText = errText; e.fatalForModel = fatalForModel; e.retryAfter = retryAfter;
          throw e;
        }
        let text = ''; let finishReason = null; let usage = null; let streamed = false;
        if (opts.stream) {
          try {
            const s = await readSse(res, opts.onDelta);
            text = s.text; finishReason = s.finishReason; usage = s.usage; streamed = true;
          } catch (e) { text = ''; }
          finally { clearTimeout(timer); }
        }
        if (!streamed) {
          try {
            const j = await res.json();
            const ch = j.choices && j.choices[0] ? j.choices[0] : null;
            text = ch && ch.message ? String(ch.message.content || '') : '';
            finishReason = ch ? (ch.finish_reason || null) : null;
            usage = j.usage || null;
          } finally { clearTimeout(timer); }
        }
        if (!text.trim()) throw new Error('empty completion');
        const norm = U.normalizeUsage(usage);
        const latencyMs = Date.now() - t0;
        markSuccess(model);
        if (limiter) { try { RL.reportSuccess(limiter.root); } catch {} }
        return {
          text, model, usage: usage || norm, finishReason, attempts, latencyMs, waitedMs, rateLimited, streamed,
          costUsd: costUsd(model, norm), tokens: norm,
        };
      } catch (e) {
        lastErr = e;
        const status = e.status || 0;
        const aborted = e && (e.name === 'AbortError' || /aborted|abort/i.test(String(e.message || '')));
        rateLimited = status === 429;
        if (status === 429 && limiter) { try { RL.reportRateLimit(limiter.root, e.retryAfter || null); } catch {} }
        if (e.fatalForModel) { markFailure(model, U.parseRetryAfter(process.env.FM_STALL_COOLDOWN_MS || 0) || 600000); break; }
        const retryable = status === 0 || status === 429 || status >= 500 || status === 408 || aborted || e.retryable;
        if (!retryable || attempt === retries) break;
        let delay = U.backoffDelay(attempt, status === 429 ? 1200 : 600, 30000);
        if (status === 429 && e.retryAfter) delay = Math.max(delay, Math.min(120000, e.retryAfter));
        if (aborted) delay = Math.min(delay, 1200);
        await U.sleep(delay);
      } finally {
        if (slot && slot.release) { try { slot.release(); } catch {} }
      }
    }
  }
  const err = new Error(`all models failed (${all.join(' → ')}): ${lastErr ? lastErr.message : 'unknown'}`);
  err.attempts = attempts; err.rateLimited = rateLimited; err.cause = lastErr;
  throw err;
}

module.exports = { detectConfig, chat, splitList, PRESETS, healthSnapshot, isCooling, markFailure, markSuccess, costUsd, priceFor, limiterState: (root) => RL.snapshot(root) };
