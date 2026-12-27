'use strict';
/**
 * foldermesh/worker.cjs (v2.0) — ONE folder, ONE worker process.
 *
 * Lifecycle: heartbeat events → call model (shared rate limiter, streaming) → parse files
 * (multi-format) → validate content per language → backup overwritten files → atomic write →
 * progress file after every round → result file → natural exit (auto-close).
 *
 * Job: { runId, runDir, root, folder, brief, goal, spec?, contract?, feedback?, existingFiles?,
 *        mode: "api"|"mock", model?, maxFiles?, maxTokens?, maxTokensTotal?, timeoutMs?, delayMs?,
 *        role?: coder|tester|reviewer|docs|config, dependsOn?: string[], dependsInfo?: [{folder, summary}],
 *        limiter?: { root, maxConcurrent, minIntervalMs }, heartbeatMs?: number }
 */
const fs = require('fs');
const path = require('path');
const U = require('./util.cjs');
const llm = require('./llm.cjs');
const { parseFileBlocksDetailed } = require('./parse.cjs');
const V = require('./validate.cjs');

const jobFile = process.argv[2];
if (!jobFile) { console.error('usage: node worker.cjs <job.json>'); process.exit(2); }
let job;
try { job = JSON.parse(fs.readFileSync(jobFile, 'utf8')); }
catch (e) { console.error('bad job file: ' + e.message); process.exit(2); }

const root = path.resolve(job.root);
const folderRel = U.cleanFolderName(job.folder);
const folderAbs = path.join(root, folderRel);
const slug = folderRel.replace(/[\\/]+/g, '__');
const runDir = job.runDir || path.join(root, '.foldermesh', 'runs', job.runId);
const workersDir = path.join(runDir, 'workers');
const backupsDir = path.join(runDir, 'backups', slug);
U.ensureDir(workersDir);
const resultFile = path.join(workersDir, `${slug}.result.json`);
const progressFile = path.join(workersDir, `${slug}.progress.json`);
const startedAt = Date.now();
let finished = false;

function emit(type, extra) { try { process.stdout.write(JSON.stringify({ type, folder: folderRel, t: Date.now() - startedAt, ...extra }) + '\n'); } catch {} }

const heartbeatMs = U.clampInt(job.heartbeatMs, 500, 60000, 4000);
const heartbeatTimer = setInterval(() => { if (!finished) emit('heartbeat', { status: 'alive' }); }, heartbeatMs);
if (heartbeatTimer.unref) heartbeatTimer.unref();

function finish(result) {
  if (finished) return;
  finished = true;
  try { clearInterval(heartbeatTimer); } catch {}
  const out = { folder: folderRel, startedAt: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt, ...result };
  try { U.writeJsonAtomic(resultFile, out); } catch (e) { emit('error', { message: 'result write failed: ' + e.message }); }
  emit('result', { ok: !!out.ok, files: out.files ? out.files.length : 0, error: out.error || null });
  process.exitCode = out.ok ? 0 : 1; // natural exit (avoid process.exit while stdout flushes on Windows)
}

process.on('uncaughtException', (e) => finish({ ok: false, error: 'worker crash: ' + (e && e.stack ? e.stack.slice(0, 800) : String(e)), files: [] }));
process.on('unhandledRejection', (e) => finish({ ok: false, error: 'worker rejection: ' + (e && e.message ? e.message : String(e)), files: [] }));

/* ----------------------------------------------------------- file writer */
function backupExisting(target, rel) {
  try {
    if (!fs.existsSync(target)) return;
    const dst = path.join(backupsDir, rel);
    U.ensureDir(path.dirname(dst));
    if (!fs.existsSync(dst)) fs.copyFileSync(target, dst);
  } catch { /* backup is best-effort */ }
}

function writeFiles(entries) {
  const files = []; const violations = []; const skipped = [];
  for (const ent of entries) {
    let rel;
    try { rel = U.cleanRelPath(ent.path); } catch (e) { violations.push(`${ent.path}: ${e.message}`); continue; }
    if (!rel) { violations.push('empty path skipped'); continue; }
    const target = path.join(folderAbs, rel);
    if (!U.within(folderAbs, target)) { violations.push(`outside folder: ${ent.path}`); continue; }
    if (!U.within(root, target)) { violations.push(`outside root: ${ent.path}`); continue; }
    const chk = V.checkContent(rel, ent.content);
    if (!chk.ok) { violations.push(`${rel}: ${chk.err} — dropped (possible truncated/broken output)`); continue; }
    const existed = fs.existsSync(target);
    const prevHash = existed ? U.sha256File(target) : null;
    const newHash = U.sha256(ent.content);
    if (existed && prevHash === newHash) { skipped.push(rel); continue; }
    if (existed) backupExisting(target, rel);
    try { U.writeFileAtomic(target, ent.content); }
    catch (e) { violations.push(`${rel}: write failed (${String(e.message).slice(0, 100)})`); continue; }
    const bytes = Buffer.byteLength(ent.content, 'utf8');
    files.push({ path: path.relative(root, target).replace(/\\/g, '/'), bytes, sha256: newHash, action: existed ? 'updated' : 'created' });
  }
  return { files, violations, skipped };
}

/* -------------------------------------------------------------- mock mode */
async function runMock() {
  const delay = Math.max(0, Number(job.delayMs || 0));
  if (delay) await U.sleep(delay);
  const title = folderRel.split('/').pop().replace(/[-_]/g, ' ');
  const js = `'use strict';\n/** foldermesh mock worker output for folder: ${folderRel} */\nfunction build() {\n  return { folder: ${JSON.stringify(folderRel)}, title: ${JSON.stringify(title)}, ready: true };\n}\nmodule.exports = { build };\n`;
  const readme = `# ${folderRel}\n\nThis folder was generated by a foldermesh worker (mock mode) for the goal:\n${job.goal || '(no goal)'}\n\nFiles:\n- \`index.js\` — module stub\n`;
  const extra = `{\n  "folder": ${JSON.stringify(folderRel)},\n  "generatedBy": "foldermesh-mock-worker",\n  "runId": ${JSON.stringify(job.runId || null)},\n  "ok": true\n}\n`;
  const { files, violations, skipped } = writeFiles([
    { path: 'index.js', content: js },
    { path: 'README.md', content: readme },
    { path: 'meta.json', content: extra },
  ]);
  finish({ ok: true, mode: 'mock', files, violations, skipped, model: null, tokens: null, usage: null, costUsd: 0 });
}

/* --------------------------------------------------------------- api mode */
const ROLE_RULES = {
  coder: 'Write complete, working, production-quality implementation files. No stubs, no TODOs, handle edge cases, validate inputs, fail loudly with actionable errors.',
  tester: 'Write real automated tests that exercise the implementation end-to-end (not smoke-only). Cover edge cases (empty, zero, large, invalid). Never weaken or skip assertions.',
  reviewer: 'Write a review report + any fix files requested. Findings must cite file:line evidence; only report verified issues.',
  docs: 'Write accurate documentation and usage examples that match the contract exactly. No invented APIs.',
  config: 'Write safe, minimal configuration (CI, build, env examples without real secrets). Validate syntax of every generated config file.',
};

function readOwnFolderContext(maxFiles = 10, maxCharsPerFile = 1400) {
  const out = {};
  const walk = (dir, rel) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (Object.keys(out).length >= maxFiles) return;
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__') continue;
      const p = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(p, r);
      else {
        const size = U.fileSizeSafe(p);
        if (size > 60000) { out[r] = `(file exists, ${size} bytes — too large to inline)`; continue; }
        try { out[r] = U.truncate(fs.readFileSync(p, 'utf8'), maxCharsPerFile); } catch {}
      }
    }
  };
  walk(folderAbs, '');
  return out;
}

function buildPrompt() {
  const role = job.role || 'coder';
  const rules = [
    `You are a foldermesh folder worker. You own EXACTLY ONE folder: "${folderRel}".`,
    ROLE_RULES[role] || ROLE_RULES.coder,
    'All paths you output MUST be relative to your folder (do not prefix with the folder name, never use "..").',
    'Prefer a small, coherent set of files (2-5 files) that fits together. Include README.md describing the folder.',
    'Be compact so nothing gets truncated. Every file MUST end with ===END===.',
    'Output format: for EACH file, write exactly:',
    '===FILE: relative/path/inside/folder===',
    '<full file content>',
    '===END===',
    'No commentary outside the file blocks. Do not use markdown code fences around the file blocks.',
  ].join('\n');

  const own = readOwnFolderContext();
  const ownEntries = Object.entries(own);
  const user = [
    `Project goal: ${job.goal || '(not given)'}`,
    job.spec ? `Project spec:\n${U.truncate(job.spec, 6000)}` : '',
    job.contract ? `SHARED CONTRACT — every folder must follow these exact interfaces (exports, signatures, paths, formats). Do not invent different names:\n${U.truncate(job.contract, 4000)}` : '',
    job.dependsInfo && job.dependsInfo.length ? `Upstream folders already built (import them with correct relative paths):\n${job.dependsInfo.map((d) => `- ${d.folder}: ${U.truncate(d.summary, 900)}`).join('\n')}` : '',
    job.existingFiles && job.existingFiles.length ? `Existing files already in the project (import them with correct relative paths; do NOT rewrite them):\n${job.existingFiles.slice(0, 150).join('\n')}` : '',
    ownEntries.length ? `Files ALREADY in your folder (read and extend/update them — keep their API unless the brief says otherwise):\n${ownEntries.map(([p, c]) => `--- ${p} ---\n${c}`).join('\n')}` : '',
    job.feedback ? `VERIFICATION FEEDBACK from the previous attempt — fix these issues and rewrite the affected files completely and correctly:\n${U.truncate(job.feedback, 1800)}` : '',
    `Your folder: ${folderRel}`,
    `Role: ${role}`,
    `Folder brief: ${job.brief}`,
    'Produce the files now using the ===FILE: ...=== / ===END=== format.',
  ].filter(Boolean).join('\n\n');

  return [
    { role: 'system', content: rules },
    { role: 'user', content: user },
  ];
}

async function runApi() {
  const maxFiles = U.clampInt(job.maxFiles, 1, 24, 8);
  const maxTokensPerCall = U.clampInt(job.maxTokens, 500, 16000, 6000);
  const totalBudget = U.clampInt(job.maxTokensTotal, 1000, 400000, 60000);
  const written = []; const allViolations = []; const allSkipped = []; const seenPaths = new Set();
  let lastErr = null, lastModel = null, tokens = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, costUsd = 0;
  let replyCount = 0, lastReplyText = '', rateLimited = false, waitedMs = 0;
  const messages = buildPrompt();
  const MAX_ROUNDS = 6;

  const saveProgress = (extra = {}) => {
    try { U.writeJsonAtomic(progressFile, { folder: folderRel, at: U.nowIso(), round: replyCount, files: written.map((f) => f.path), tokens, costUsd, ...extra }); } catch {}
  };

  for (let round = 0; round < MAX_ROUNDS; round++) {
    try {
      if (round > 0) {
        messages.push({ role: 'assistant', content: lastReplyText });
        messages.push({ role: 'user', content: `Continue with the NEXT file(s) only — do NOT repeat already-written paths: ${[...seenPaths].join(', ') || '(none yet)'}. Same ===FILE: path=== ... ===END=== format; at most 1-2 files this round, each complete and syntactically valid. If nothing is left, reply exactly: DONE` });
      }
      emit('log', { message: `calling model (round ${round + 1}/${MAX_ROUNDS}, role=${job.role || 'coder'})` });
      let streamChars = 0, lastStreamEmit = 0;
      const reply = await llm.chat(messages, {
        model: job.model, maxTokens: maxTokensPerCall, timeoutMs: Number(job.timeoutMs || 120000), retries: 1,
        stream: true, limiter: job.limiter || null,
        onDelta: (delta, len) => {
          streamChars = len;
          const now = Date.now();
          if (now - lastStreamEmit > 1500) { lastStreamEmit = now; emit('stream', { chars: streamChars }); }
        },
      });
      replyCount++;
      lastModel = reply.model; lastReplyText = reply.text;
      if (reply.tokens) { tokens.promptTokens += reply.tokens.promptTokens; tokens.completionTokens += reply.tokens.completionTokens; tokens.totalTokens += reply.tokens.totalTokens; }
      costUsd += Number(reply.costUsd || 0);
      if (reply.rateLimited) rateLimited = true;
      waitedMs += Number(reply.waitedMs || 0);
      const truncated = reply.finishReason === 'length';
      if (truncated) emit('log', { message: 'finish_reason=length — reply will be continued in the next round if needed' });
      if (/^\s*DONE\s*$/i.test(String(reply.text || '').trim())) { saveProgress({ done: true }); break; }

      const parsed = parseFileBlocksDetailed(reply.text);
      let entries = parsed.entries;
      if (!entries.length && round === 0) {
        entries = parseFileBlocksDetailed('===FILE: README.md===\n' + String(reply.text || '').replace(/```[a-zA-Z0-9]*\n?/g, '').trim() + '\n===END===').entries;
      }
      for (const d of parsed.dropped) allViolations.push('dropped: ' + d);
      entries = entries.filter((e) => !seenPaths.has(String(e.path).trim()));
      const remaining = Math.max(0, maxFiles - written.length);
      if (entries.length > remaining) entries = entries.slice(0, remaining);
      for (const e of entries) seenPaths.add(String(e.path).trim());
      const { files, violations, skipped } = writeFiles(entries);
      written.push(...files); allViolations.push(...violations); allSkipped.push(...skipped);
      saveProgress();
      emit('round', { round: round + 1, files: files.length, violations: violations.length, tokens: tokens.totalTokens });
      if (!files.length && !violations.length && !skipped.length) lastErr = new Error('model returned no parsable file blocks');
      if (!truncated && (written.length || allSkipped.length)) break;
      if (written.length >= maxFiles) break;
      if (tokens.completionTokens >= totalBudget) { emit('log', { message: 'token budget reached' }); break; }
    } catch (e) {
      lastErr = e;
      if (e && e.rateLimited) rateLimited = true;
      emit('log', { message: 'round failed: ' + String(e.message || e).slice(0, 300) });
      if (e && e.rateLimited) await U.sleep(2000 + Math.floor(Math.random() * 1500));
    }
  }

  if (!written.length && !allSkipped.length) {
    finish({ ok: false, mode: 'api', files: [], violations: allViolations, error: lastErr ? String(lastErr.message || lastErr).slice(0, 600) : 'no files produced', tokens, costUsd: Number(costUsd.toFixed(6)), model: lastModel, replies: replyCount, rateLimited });
    return;
  }
  finish({
    ok: true, mode: 'api', model: lastModel, files: written, skipped: allSkipped, violations: allViolations,
    tokens, usage: tokens, costUsd: Number(costUsd.toFixed(6)), replies: replyCount, rateLimited, waitedMs,
  });
}

(async () => {
  try {
    if (job.mode === 'mock') await runMock();
    else await runApi();
  } catch (e) {
    finish({ ok: false, files: [], error: 'worker error: ' + String(e && e.message ? e.message : e).slice(0, 600) });
  }
})();
