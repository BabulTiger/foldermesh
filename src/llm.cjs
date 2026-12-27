'use strict';
/**
 * foldermesh/llm.cjs — minimal OpenAI-compatible chat client (zero deps).
 * Config comes from environment (secrets are never logged):
 *   FM_PROVIDER          optional: nvidia | openrouter | openai | deepseek | groq | custom
 *   FM_API_BASE          optional base URL override (custom provider)
 *   FM_API_KEY           optional key override (else provider key env is used)
 *   FM_MODEL             primary model
 *   FM_FALLBACK_MODELS   comma separated fallback chain
 *   FM_TIMEOUT_MS        per request timeout (default 120000)
 *   FM_MAX_TOKENS        max output tokens (default 8000)
 */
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

function firstEnv(env, keys) {
  for (const k of keys) { const v = env[k]; if (v && String(v).trim()) return { name: k, value: String(v).trim() }; }
  return null;
}

function detectConfig(env = process.env) {
  const forced = String(env.FM_PROVIDER || '').trim().toLowerCase();
  if (env.FM_API_BASE) {
    const key = env.FM_API_KEY || (forced && PRESETS[forced] && firstEnv(env, PRESETS[forced].keys)?.value) || '';
    const model = String(env.FM_MODEL || '').trim();
    return { provider: forced || 'custom', baseUrl: env.FM_API_BASE.replace(/\/+$/, ''), apiKey: key, model, fallbacks: splitList(env.FM_FALLBACK_MODELS), disableThinking: false, hasKey: !!key };
  }
  let preset = forced && PRESETS[forced] ? PRESETS[forced] : null;
  if (!preset) {
    for (const id of ORDER) { if (firstEnv(env, PRESETS[id].keys)) { preset = PRESETS[id]; break; } }
  }
  if (!preset) return null;
  const key = firstEnv(env, preset.keys);
  const model = String(env.FM_MODEL || preset.defaultModel || '').trim();
  const fallbacks = splitList(env.FM_FALLBACK_MODELS) || preset.fallbacks.slice();
  return { provider: preset.id, baseUrl: preset.baseUrl, apiKey: key ? key.value : '', model, fallbacks: fallbacks.filter((m) => m !== model), disableThinking: preset.disableThinking, keyEnv: key ? key.name : null, hasKey: !!(key && key.value) };
}

function splitList(s) {
  if (!s) return null;
  return String(s).split(',').map((x) => x.trim()).filter(Boolean);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One chat completion with retry on transient errors; returns {text, model, usage}. */
async function chat(messages, opts = {}) {
  const cfg = opts.config || detectConfig();
  if (!cfg) throw new Error('no AI provider configured: set NVIDIA_API_KEY / OPENROUTER_API_KEY / OPENAI_API_KEY / FM_API_KEY (or FM_API_BASE + FM_API_KEY)');
  if (!cfg.apiKey) throw new Error(`provider ${cfg.provider} needs an API key`);
  const models = [opts.model || cfg.model, ...(opts.fallbacks || cfg.fallbacks || [])].filter(Boolean);
  if (!models.length) throw new Error('no model configured: set FM_MODEL or pass model');
  const timeoutMs = Number(opts.timeoutMs || process.env.FM_TIMEOUT_MS || 120000);
  const maxTokens = Number(opts.maxTokens || process.env.FM_MAX_TOKENS || 8000);
  const retries = Number(opts.retries === undefined ? 2 : opts.retries);
  let lastErr = null;
  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi];
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const body = { model, messages, temperature: opts.temperature === undefined ? 0.15 : opts.temperature, max_tokens: maxTokens, stream: false };
        if (cfg.disableThinking && !opts.thinking) body.chat_template_kwargs = { enable_thinking: false };
        const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          const errText = (await res.text().catch(() => '')).slice(0, 400);
          const fatalForModel = [400, 404, 410, 422].includes(res.status) && /degraded|end of life|not supported|unsupported|does not exist|invalid model|unknown model|model.*not.*found/i.test(errText);
          const e = new Error(`HTTP ${res.status} (${model}): ${errText}`);
          e.status = res.status; e.errText = errText; e.fatalForModel = fatalForModel;
          throw e;
        }
        const j = await res.json();
        const ch = j.choices && j.choices[0] ? j.choices[0] : null;
        const text = ch && ch.message ? String(ch.message.content || '') : '';
        if (!text.trim()) throw new Error('empty completion');
        return { text, model, usage: j.usage || null, finishReason: ch ? (ch.finish_reason || null) : null };
      } catch (e) {
        lastErr = e;
        const status = e.status || 0;
        const retryable = status === 0 || status === 429 || status >= 500 || status === 408;
        if (e.fatalForModel) break; // next model
        if (!retryable || attempt === retries) break; // next model after retries exhausted
        await sleep(600 * Math.pow(2, attempt) + Math.floor(Math.random() * 250));
      }
    }
  }
  throw new Error(`all models failed (${models.join(' → ')}): ${lastErr ? lastErr.message : 'unknown'}`);
}

module.exports = { detectConfig, chat, splitList, PRESETS };
