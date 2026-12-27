'use strict';
/**
 * foldermesh/worker.cjs — ONE folder, ONE worker process. Builds its folder, writes result, exits (auto-close).
 * Usage: node src/worker.cjs <job.json>
 * Job: { runId, runDir, root, folder, brief, goal, spec?, mode: "api"|"mock", model?, maxFiles?, timeoutMs?, delayMs? }
 * Modes:
 *   api  — real LLM worker: asks the model for the folder's files in `===FILE: <relpath>===` blocks, validates
 *          every path stays inside the assigned folder, writes them, exits 0.
 *   mock — deterministic generator (used by self-tests / offline proof): writes 2 small files into the folder.
 * Output: stdout JSON lines + <runDir>/workers/<slug>.result.json
 */
const fs = require('fs');
const path = require('path');
const U = require('./util.cjs');
const llm = require('./llm.cjs');
const { parseFileBlocks } = require('./parse.cjs');

const jobFile = process.argv[2];
if (!jobFile) { console.error('usage: node worker.cjs <job.json>'); process.exit(2); }
const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
const root = path.resolve(job.root);
const folderRel = U.cleanFolderName(job.folder);
const folderAbs = path.join(root, folderRel);
const slug = folderRel.replace(/[\\/]+/g, '__');
const runDir = job.runDir || path.join(root, '.foldermesh', 'runs', job.runId);
const workersDir = path.join(runDir, 'workers');
U.ensureDir(workersDir);
const resultFile = path.join(workersDir, `${slug}.result.json`);
const startedAt = Date.now();

function emit(type, extra) { process.stdout.write(JSON.stringify({ type, folder: folderRel, t: Date.now() - startedAt, ...extra }) + '\n'); }
function finish(result) {
  const out = { folder: folderRel, startedAt: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt, ...result };
  try { U.writeJsonAtomic(resultFile, out); } catch (e) { emit('error', { message: 'result write failed: ' + e.message }); }
  emit('result', { ok: !!out.ok, files: out.files ? out.files.length : 0, error: out.error || null });
  // exit naturally (never process.exit() while stdout pipe is flushing on Windows → libuv crash UV_HANDLE_CLOSING)
  process.exitCode = out.ok ? 0 : 1;
}

process.on('uncaughtException', (e) => finish({ ok: false, error: 'worker crash: ' + (e && e.stack ? e.stack.slice(0, 800) : String(e)), files: [] }));
process.on('unhandledRejection', (e) => finish({ ok: false, error: 'worker rejection: ' + (e && e.message ? e.message : String(e)), files: [] }));

/* ---------- shared: worker-side pre-write validation (drops truncated / broken files before they hit disk) ---------- */
const os = require('os');
const { spawnSync } = require('child_process');
function validateContent(rel, content) {
  const ext = path.extname(rel).toLowerCase();
  if (ext === '.json') {
    try { JSON.parse(content); return { ok: true }; } catch (e) { return { ok: false, err: 'JSON parse: ' + String(e.message).slice(0, 120) }; }
  }
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
    const tmpFile = path.join(os.tmpdir(), `fm-chk-${process.pid}-${Math.random().toString(36).slice(2)}${ext}`);
    try {
      fs.writeFileSync(tmpFile, content, 'utf8');
      const r = spawnSync(process.execPath, ['--check', tmpFile], { encoding: 'utf8', timeout: 15000 });
      if (r.status === 0) return { ok: true };
      const err = String(r.stderr || r.stdout || '').split('\n').find((l) => /SyntaxError|Error:/.test(l)) || String(r.stderr || '').split('\n')[0] || 'syntax error';
      return { ok: false, err: String(err).slice(0, 160) };
    } catch (e) { return { ok: true }; }
    finally { try { fs.unlinkSync(tmpFile); } catch {} }
  }
  return { ok: true };
}

/* ---------- shared: write validated files into the folder ---------- */
function writeFiles(entries) {
  const files = []; const violations = [];
  for (const ent of entries) {
    let rel;
    try { rel = U.cleanRelPath(ent.path); } catch (e) { violations.push(`${ent.path}: ${e.message}`); continue; }
    if (!rel) { violations.push('empty path skipped'); continue; }
    const target = path.join(folderAbs, rel);
    if (!U.within(folderAbs, target)) { violations.push(`outside folder: ${ent.path}`); continue; }
    if (!U.within(root, target)) { violations.push(`outside root: ${ent.path}`); continue; }
    const chk = validateContent(rel, ent.content);
    if (!chk.ok) { violations.push(`${rel}: ${chk.err} — dropped (possible truncated/broken output)`); continue; }
    U.ensureDir(path.dirname(target));
    fs.writeFileSync(target, ent.content, 'utf8');
    const bytes = Buffer.byteLength(ent.content, 'utf8');
    files.push({ path: path.relative(root, target).replace(/\\/g, '/'), bytes });
  }
  return { files, violations };
}

/* ---------- mock mode (deterministic, offline) ---------- */
async function runMock() {
  const delay = Math.max(0, Number(job.delayMs || 0));
  if (delay) await U.sleep(delay);
  const title = folderRel.split('/').pop().replace(/[-_]/g, ' ');
  const js = `'use strict';\n/** foldermesh mock worker output for folder: ${folderRel} */\nfunction build() {\n  return { folder: ${JSON.stringify(folderRel)}, title: ${JSON.stringify(title)}, ready: true };\n}\nmodule.exports = { build };\n`;
  const readme = `# ${folderRel}\n\nThis folder was generated by a foldermesh worker (mock mode) for the goal:\n${job.goal || '(no goal)'}\n\nFiles:\n- \`index.js\` — module stub\nexport default build;\n`.replace('export default build;\n', '');
  const extra = `{\n  "folder": ${JSON.stringify(folderRel)},\n  "generatedBy": "foldermesh-mock-worker",\n  "runId": ${JSON.stringify(job.runId || null)},\n  "ok": true\n}\n`;
  const { files, violations } = writeFiles([
    { path: 'index.js', content: js },
    { path: 'README.md', content: readme },
    { path: 'meta.json', content: extra },
  ]);
  finish({ ok: true, mode: 'mock', files, violations, model: null, tokens: null });
}

/* ---------- api mode (real LLM) ---------- */
function buildPrompt() {
  const rules = [
    `You are a foldermesh folder worker. You own EXACTLY ONE folder: "${folderRel}".`,
    'Write complete, working, production-quality files for this folder only. No stubs, no TODOs.',
    'All paths you output MUST be relative to your folder (do not prefix with the folder name, never use "..").',
    'Prefer a small, coherent set of files (2-4 files, each under ~120 lines) that fits together. Include README.md describing the folder.',
    'Be compact: total reply should stay under ~5000 tokens so nothing gets truncated. Every file MUST end with ===END===.',
    'Output format: for EACH file, write exactly:',
    '===FILE: relative/path/inside/folder===',
    '<full file content>',
    '===END===',
    'Example of TWO files:',
    '===FILE: index.js===',
    "console.log('hi');",
    '===END===',
    '===FILE: README.md===',
    '# Title',
    '===END===',
    'No commentary outside the file blocks. Do not use markdown code fences around the file blocks.',
  ].join('\n');
  const user = [
    `Project goal: ${job.goal || '(not given)'}`,
    job.spec ? `Project spec:\n${String(job.spec).slice(0, 6000)}` : '',
    job.contract ? `SHARED CONTRACT — every folder must follow these exact interfaces (exports, signatures, paths, formats). Do not invent different names:\n${String(job.contract).slice(0, 4000)}` : '',
    job.existingFiles && job.existingFiles.length ? `Existing files already in the project (import them with correct relative paths; do NOT rewrite them):\n${job.existingFiles.slice(0, 150).join('\n')}` : '',
    job.feedback ? `VERIFICATION FEEDBACK from the previous attempt — fix these issues and rewrite the affected files completely and correctly:\n${String(job.feedback).slice(0, 1500)}` : '',
    `Your folder: ${folderRel}`,
    `Folder brief: ${job.brief}`,
    'Produce the files now using the ===FILE: ...=== / ===END=== format.',
  ].filter(Boolean).join('\n\n');
  return [
    { role: 'system', content: rules },
    { role: 'user', content: user },
  ];
}

async function runApi() {
  const maxFiles = U.clampInt(job.maxFiles, 1, 12, 8);
  const written = [];
  const allViolations = [];
  const seenPaths = new Set();
  let lastErr = null, lastModel = null, lastUsage = null, lastReplyText = '';
  const messages = buildPrompt();
  const MAX_ROUNDS = 4;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    try {
      emit('log', { message: `calling model (round ${round + 1}/${MAX_ROUNDS})` });
      if (round > 0) {
        messages.push({ role: 'assistant', content: lastReplyText });
        messages.push({ role: 'user', content: `Continue with the NEXT file(s) only — do NOT repeat already-written paths: ${[...seenPaths].join(', ') || '(none yet)'}. Same ===FILE: path=== ... ===END=== format; at most 1-2 files this round, each complete and syntactically valid. If nothing is left, reply exactly: DONE` });
      }
      const reply = await llm.chat(messages, { model: job.model, maxTokens: U.clampInt(job.maxTokens, 500, 16000, 6000), timeoutMs: Number(job.timeoutMs || 120000), retries: 1 });
      lastModel = reply.model; lastUsage = reply.usage || lastUsage; lastReplyText = reply.text;
      const truncated = reply.finishReason === 'length';
      if (truncated) emit('log', { message: 'finish_reason=length — reply will be continued in the next round if needed' });
      if (/^\s*DONE\s*$/i.test(String(reply.text || '').trim())) break;
      let entries = parseFileBlocks(reply.text);
      if (!entries.length && round === 0) {
        // tolerate fenced output: treat the whole reply as a single README-style block
        entries = parseFileBlocks('===FILE: README.md===\n' + reply.text.replace(/```[a-zA-Z0-9]*\n?/g, '').trim() + '\n===END===');
      }
      entries = entries.filter((e) => !seenPaths.has(String(e.path).trim()));
      const remaining = Math.max(0, maxFiles - written.length);
      if (entries.length > remaining) entries = entries.slice(0, remaining);
      for (const e of entries) seenPaths.add(String(e.path).trim());
      const { files, violations } = writeFiles(entries);
      written.push(...files); allViolations.push(...violations);
      if (!files.length && !violations.length) lastErr = new Error('model returned no parsable ===FILE:...=== blocks');
      if (!truncated && written.length) break;   // complete reply → done
      if (written.length >= maxFiles) break;      // enough files
      // truncated (or nothing usable yet) → loop continues for the next chunk
    } catch (e) {
      lastErr = e;
      emit('log', { message: 'round failed: ' + String(e.message || e).slice(0, 300) });
    }
  }

  if (!written.length) {
    finish({ ok: false, mode: 'api', files: [], error: lastErr ? String(lastErr.message || lastErr).slice(0, 600) : 'no files produced' });
    return;
  }
  finish({ ok: true, mode: 'api', model: lastModel, usage: lastUsage, files: written, violations: allViolations });
}

(async () => {
  try {
    if (job.mode === 'mock') await runMock();
    else await runApi();
  } catch (e) {
    finish({ ok: false, files: [], error: 'worker error: ' + String(e && e.message ? e.message : e).slice(0, 600) });
  }
})();
