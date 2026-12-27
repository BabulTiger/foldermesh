'use strict';
/**
 * foldermesh/verify.cjs (v2.0) — verification gates for a finished run:
 *   1. coverage    — every planned folder has a done worker + >= 1 non-empty file on disk
 *   2. ownership   — files live inside planned folders; no cross-folder writes
 *   3. files       — files exist on disk and are non-empty
 *   4. syntax      — language-aware via src/validate.cjs (JS/JSON/Python/Rust/Shell)
 *   5. references  — relative imports resolve: CJS require(), ESM import/export-from, dynamic import(),
 *                    Python `from .x import`; resolves .js/.jsx/.ts/.tsx/.mjs/.cjs/.json/.vue/.svelte/index.*
 *   6. secrets     — hardcoded credentials (API keys, private keys) are reported (redacted) and FAIL the gate
 *   +  quality    — TODO/FIXME/"not implemented" stubs are reported as warnings (does not fail unless strict)
 *   +  tests      — optional `testCommand` run inside the project root
 * Returns { passed, runId, root, workerMode, wallMs, gates, issues, warnings, issueDetails, timings }
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const U = require('./util.cjs');
const PL = require('./planner.cjs');
const runner = require('./runner.cjs');
const V = require('./validate.cjs');

const TEXT_EXT = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.py', '.rs', '.sh', '.bash', '.json', '.md', '.txt', '.yml', '.yaml', '.toml', '.html', '.htm', '.css', '.env', '.ini', '.vue', '.svelte', '.go', '.java', '.cs', '.rb', '.php']);
const RESOLVE_EXTS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.json', '.vue', '.svelte', '.py', '.rs'];
const INDEX_FILES = ['index.js', 'index.jsx', 'index.ts', 'index.tsx', 'index.mjs', 'index.cjs', 'index.py', 'mod.rs'];

const SECRET_PATTERNS = [
  { name: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'openai-like-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
];
const PLACEHOLDER_RE = /example|placeholder|your[_-]?|xxx+|dummy|sample|redacted|changeme|fake|test[_-]?key/i;

function redact(s) { return s.length <= 10 ? s.slice(0, 2) + '…' : s.slice(0, 6) + '…' + s.slice(-3); }

/** Resolve a relative reference from `fromFile`; returns true when a candidate exists. */
function resolves(baseAbs) {
  if (fs.existsSync(baseAbs) && fs.statSync(baseAbs).isFile()) return true;
  for (const ext of RESOLVE_EXTS) { const c = baseAbs + ext; if (fs.existsSync(c) && fs.statSync(c).isFile()) return true; }
  if (fs.existsSync(baseAbs) && fs.statSync(baseAbs).isDirectory()) {
    for (const idx of INDEX_FILES) { const c = path.join(baseAbs, idx); if (fs.existsSync(c)) return true; }
  }
  // TS/ESM style: './x.js' written in TS source that really is './x.ts'
  if (/\.(js|mjs|cjs)$/.test(baseAbs)) {
    const stem = baseAbs.replace(/\.(js|mjs|cjs)$/, '');
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) if (fs.existsSync(stem + ext)) return true;
  }
  return false;
}

/** Relative reference audit for JS/TS/Vue/Svelte (require, import/export from, dynamic import) and Python. */
function missingRefs(relPath, absFile, root) {
  const out = [];
  let text = '';
  try { text = fs.readFileSync(absFile, 'utf8'); } catch { return out; }
  const ext = path.extname(relPath).toLowerCase();
  const isJs = ['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte'].includes(ext);
  if (isJs) {
    const specs = new Set();
    const patterns = [
      /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
      /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/g,
      /import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
    ];
    for (const re of patterns) { let m; while ((m = re.exec(text)) !== null) specs.add(m[1]); }
    for (const ref of specs) {
      const base = path.resolve(path.dirname(absFile), ref);
      if (!U.within(root, base)) continue;
      if (!resolves(base)) out.push(`${relPath}: import '${ref}' → target missing`);
    }
  } else if (ext === '.py') {
    const re = /^\s*from\s+(\.+)([A-Za-z_][\w]*)?\s+import\s+/gm;
    let m;
    while ((m = re.exec(text)) !== null) {
      const dots = m[1].length; const mod = m[2];
      if (!mod) continue;
      let dir = path.dirname(absFile);
      for (let k = 1; k < dots; k++) dir = path.dirname(dir);
      const cands = [path.join(dir, mod + '.py'), path.join(dir, mod, '__init__.py')];
      if (!cands.some((c) => fs.existsSync(c))) out.push(`${relPath}: from ${m[1]}${mod} import → module missing`);
    }
  }
  return out;
}

function scanSecrets(relPath, absFile) {
  const ext = path.extname(relPath).toLowerCase();
  const baseName = path.basename(relPath).toLowerCase();
  if (!TEXT_EXT.has(ext) && !baseName.startsWith('.env') && baseName !== 'dockerfile') return [];
  let text = '';
  try { const st = fs.statSync(absFile); if (st.size > 2_000_000) return []; text = fs.readFileSync(absFile, 'utf8'); } catch { return []; }
  const hits = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 600) continue;
    for (const p of SECRET_PATTERNS) {
      const m = p.re.exec(line);
      if (!m) continue;
      if (PLACEHOLDER_RE.test(line)) continue;
      hits.push(`${relPath}:${i + 1} hardcoded ${p.name} (${redact(m[0])})`);
    }
  }
  return hits;
}

function stubHits(relPath, absFile) {
  const ext = path.extname(relPath).toLowerCase();
  if (!['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs', '.java', '.rb', '.php', '.cs'].includes(ext)) return [];
  let text = '';
  try { const st = fs.statSync(absFile); if (st.size > 1_000_000) return []; text = fs.readFileSync(absFile, 'utf8'); } catch { return []; }
  const out = []; const seen = new Set();
  const re = /(TODO|FIXME|XXX|HACK|not implemented|NotImplementedError|throw new Error\(['"]not implemented)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const before = text.slice(0, m.index);
    const line = before.split('\n').length;
    const key = line + ':' + m[0].toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`${relPath}:${line} ${m[0].slice(0, 40)}`);
    if (out.length >= 10) break;
  }
  return out;
}

function verifyRun(opts = {}) {
  const t0 = Date.now();
  const timings = {};
  const root = path.resolve(String(opts.root || process.cwd()));
  const plan = PL.loadPlan(root);
  const issues = []; const warnings = []; const issueDetails = [];
  const addIssue = (gate, message, extra = {}) => { issues.push(message); issueDetails.push({ gate, message, ...extra }); };

  let collected = null;
  try { collected = runner.collectRun(root, opts.runId); }
  catch (e) {
    return {
      passed: false, runId: opts.runId || null, root, workerMode: null, wallMs: 0,
      gates: { coverage: { passed: false }, ownership: { passed: false }, files: { passed: false }, syntax: { passed: false }, references: { passed: false }, secrets: { passed: false } },
      issues: ['run: ' + String(e.message || e)], issueDetails: [{ gate: 'run', message: String(e.message || e) }], warnings: [], timings: { totalMs: Date.now() - t0 },
    };
  }

  let usedRunDir = null;
  try { usedRunDir = path.join(root, '.foldermesh', 'runs', collected.runId); } catch {}
  const state = U.readJson(path.join(usedRunDir || '', 'state.json'), null);
  const planned = plan ? plan.folders.map((f) => f.folder) : [];

  /* 1. coverage */
  let tGate = Date.now();
  const byFolder = new Map();
  for (const f of collected.folders) byFolder.set(f.folder, f);
  const countFiles = (dir) => {
    let n = 0;
    (function w(d) {
      let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__') continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) w(p); else if (U.fileSizeSafe(p) > 0) n++;
      }
    })(dir);
    return n;
  };
  let covered = 0;
  if (plan) {
    for (const pf of planned) {
      const f = byFolder.get(pf);
      const onDisk = countFiles(path.join(root, pf));
      if (onDisk >= 1 && (!f || f.status === 'done')) covered++;
      else addIssue('coverage', `coverage: folder "${pf}" — ${f ? f.status + ' (files: ' + f.files + ')' : 'not in this run, onDisk=' + onDisk}`);
    }
  }
  const coverageOk = !!plan && covered === planned.length && collected.counts.failed === 0 && collected.counts.timeout === 0 && collected.counts.cancelled === 0 && (collected.counts.blocked || 0) === 0;
  timings.coverageMs = Date.now() - tGate;

  /* 2. ownership + 3. files */
  tGate = Date.now();
  let ownershipOk = true, diskOk = true, checkedFiles = 0;
  const stateWorkers = state && Array.isArray(state.workers) ? state.workers : [];
  const plannedFolders = (plan ? planned : Array.from(new Set(collected.files.map((f) => f.path.split('/').slice(0, -1).join('/'))))).map((p) => String(p).replace(/\\/g, '/').replace(/\/+$/, ''));
  for (const f of collected.files) {
    const rel = String(f.path).replace(/\\/g, '/');
    const owners = plannedFolders.filter((pf) => rel === pf || rel.startsWith(pf + '/')).sort((a, b) => b.length - a.length);
    const abs = path.join(root, rel);
    if (!owners.length || !U.within(path.join(root, owners[0]), abs)) { ownershipOk = false; addIssue('ownership', `ownership: ${rel} not inside any planned folder`); }
    if (!fs.existsSync(abs)) { diskOk = false; addIssue('files', `disk: missing ${rel}`); continue; }
    if (U.fileSizeSafe(abs) <= 0) { diskOk = false; addIssue('files', `empty file: ${rel}`); }
    checkedFiles++;
  }
  for (const w of stateWorkers) for (const v of w.violations || []) { ownershipOk = false; addIssue('ownership', `ownership: worker ${w.folder} reported "${v}"`); }

  // whole-project disk scan inside planned folders
  const diskFiles = [];
  for (const pf of plannedFolders) {
    (function walk(d) {
      let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__') continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else diskFiles.push({ path: path.relative(root, p).replace(/\\/g, '/'), abs: p });
      }
    })(path.join(root, pf));
  }
  for (const df of diskFiles) {
    if (U.fileSizeSafe(df.abs) <= 0) { diskOk = false; addIssue('files', `empty file: ${df.path}`); }
  }
  const filesTotal = diskFiles.length;
  const filesBytes = diskFiles.reduce((a, f) => a + U.fileSizeSafe(f.abs), 0);
  timings.filesMs = Date.now() - tGate;

  /* 4. syntax (shared validator) */
  tGate = Date.now();
  let syntaxOk = true, syntaxChecked = 0, syntaxSkipped = 0;
  const checkersUsed = { node: 0, json: 0, python: 0, rust: 0, bash: 0 };
  for (const f of diskFiles) {
    const ext = path.extname(f.path).toLowerCase();
    if (!['.json', '.js', '.cjs', '.mjs', '.py', '.rs', '.sh', '.bash'].includes(ext)) { syntaxSkipped++; continue; }
    const r = V.checkFile(f.abs, ext);
    if (r.skipped) { syntaxSkipped++; continue; }
    syntaxChecked++;
    if (r.checker && checkersUsed[r.checker] !== undefined) checkersUsed[r.checker]++;
    if (!r.ok) { syntaxOk = false; addIssue('syntax', `syntax: ${f.path} — ${r.err}`, { path: f.path }); }
  }
  timings.syntaxMs = Date.now() - tGate;

  /* 5. references */
  tGate = Date.now();
  let refsOk = true, refsChecked = 0;
  for (const f of diskFiles) {
    const ext = path.extname(f.path).toLowerCase();
    if (!['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte', '.py'].includes(ext)) continue;
    refsChecked++;
    for (const miss of missingRefs(f.path, f.abs, root)) { refsOk = false; addIssue('references', `missing-reference: ${miss}`, { path: f.path }); }
  }
  timings.referencesMs = Date.now() - tGate;

  /* 6. secrets */
  tGate = Date.now();
  let secretsOk = true, secretHits = 0;
  for (const f of diskFiles) {
    for (const hit of scanSecrets(f.path, f.abs)) { secretsOk = false; secretHits++; addIssue('secrets', 'secret: ' + hit, { path: f.path }); }
  }
  timings.secretsMs = Date.now() - tGate;

  /* + quality warnings */
  const qualityWarnings = [];
  for (const f of diskFiles) for (const s of stubHits(f.path, f.abs)) qualityWarnings.push(s);
  for (const w of qualityWarnings) warnings.push('quality: ' + w);

  /* + optional test command */
  let testsGate = { ran: false };
  if (opts.testCommand) {
    const tTest = Date.now();
    const r = spawnSync(opts.testCommand, { cwd: root, shell: true, encoding: 'utf8', timeout: U.clampInt(opts.testTimeoutMs, 1000, 900000, 180000) });
    testsGate = { ran: true, passed: r.status === 0, exitCode: r.status, command: opts.testCommand, durationMs: Date.now() - tTest, output: String((r.stdout || '') + '\n' + (r.stderr || '')).slice(-1200) };
    if (r.status !== 0) addIssue('tests', `tests: "${opts.testCommand}" exited with ${r.status}`);
  }

  const passed = coverageOk && ownershipOk && diskOk && syntaxOk && refsOk && secretsOk && (!testsGate.ran || testsGate.passed) && filesTotal > 0;
  timings.totalMs = Date.now() - t0;
  return {
    passed, runId: collected.runId, root, workerMode: collected.workerMode, wallMs: collected.wallMs,
    gates: {
      coverage: { passed: coverageOk, foldersDone: covered, foldersPlanned: planned.length, counts: collected.counts },
      ownership: { passed: ownershipOk },
      files: { passed: diskOk && filesTotal > 0, totalFiles: filesTotal, totalBytes: filesBytes, checkedOnDisk: diskFiles.length },
      syntax: { passed: syntaxOk, checked: syntaxChecked, skipped: syntaxSkipped, checkers: V.checkers(), used: checkersUsed },
      references: { passed: refsOk, checked: refsChecked },
      secrets: { passed: secretsOk, hits: secretHits },
      quality: { passed: true, stubWarnings: qualityWarnings.length },
      tests: testsGate,
    },
    issues, issueDetails, warnings, timings,
  };
}

module.exports = { verifyRun, missingRefs, scanSecrets, resolves };
