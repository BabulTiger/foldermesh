'use strict';
/**
 * foldermesh/verify.cjs — verification gates for a finished run (v1.1: language-aware):
 *   1. coverage          — every planned folder has a done worker with >= 1 file on disk
 *   2. ownership         — files live inside planned folders; no cross-folder writes
 *   3. files             — files exist on disk and are non-empty
 *   4. syntax            — JS/CJS/MJS: `node --check`; JSON: JSON.parse; PY: `python -m py_compile`;
 *                          Rust: `rustc --emit=metadata`; shell: `bash -n` (when available)
 *   5. references        — relative imports/requires point to files that exist (JS require('./x'), Python from .x import)
 * Returns { passed, gates: {...}, issues: [...] }
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const U = require('./util.cjs');
const PL = require('./planner.cjs');
const runner = require('./runner.cjs');

let _cached = null;
function firstAvailable(cands, args) {
  for (const c of cands) { try { if (spawnSync(c, args, { encoding: 'utf8', timeout: 15000 }).status === 0) return c; } catch {} }
  return null;
}
function available() {
  if (_cached) return _cached;
  _cached = {
    python: firstAvailable(['python', 'python3'], ['--version']),
    rustc: firstAvailable(['rustc'], ['--version']),
    bash: firstAvailable(['bash'], ['-c', 'true']),
  };
  return _cached;
}

function nodeCheck(file) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 20000 });
  return { ok: r.status === 0, err: r.status === 0 ? '' : String(r.stderr || r.stdout || '').split('\n').filter((l) => /Error/.test(l)).slice(0, 1).join(' ').slice(0, 200) };
}
function pyCheck(file) {
  const cmd = available().python || 'python';
  const r = spawnSync(cmd, ['-m', 'py_compile', file], { encoding: 'utf8', timeout: 20000 });
  if (r.status === 0) return { ok: true };
  const lines = String(r.stderr || r.stdout || '').split('\n').filter((l) => /Error|error/.test(l));
  return { ok: false, err: (lines[lines.length - 1] || '').trim().slice(0, 200) };
}
function rustCheck(file, tmpDir, idx) {
  const out = path.join(tmpDir, `chk-${idx}.rmeta`);
  const r = spawnSync('rustc', ['--edition', '2021', '--emit=metadata', '-o', out, file], { encoding: 'utf8', timeout: 60000 });
  if (r.status === 0) return { ok: true };
  const lines = String(r.stderr || r.stdout || '').split('\n').filter((l) => /^error(\[|:)/.test(l.trim()));
  return { ok: false, err: (lines[0] || 'rustc error').trim().slice(0, 200) };
}
function bashCheck(file) {
  const r = spawnSync('bash', ['-n', file], { encoding: 'utf8', timeout: 15000 });
  if (r.status === 0) return { ok: true };
  return { ok: false, err: String(r.stderr || r.stdout || '').split('\n')[0].trim().slice(0, 200) };
}

/** Relative reference resolution (JS require('./x') / Python from .x import). */
function missingRefs(relPath, absFile, root) {
  const out = [];
  const text = fs.readFileSync(absFile, 'utf8');
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
    const re = /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const ref = m[1];
      const base = path.resolve(path.dirname(absFile), ref);
      const cands = [base, base + '.js', base + '.cjs', base + '.json', path.join(base, 'index.js')];
      if (!cands.some((c) => fs.existsSync(c) && fs.statSync(c).isFile())) {
        if (U.within(root, base)) out.push(`${relPath}: require('${ref}') → target missing`);
      }
    }
  }
  if (ext === '.py') {
    const re = /^\s*from\s+(\.+)([A-Za-z_][\w]*)?\s+import\s+/gm;
    let m;
    while ((m = re.exec(text)) !== null) {
      const dots = m[1].length;
      const mod = m[2];
      if (!mod) continue;
      let dir = path.dirname(absFile);
      for (let k = 1; k < dots; k++) dir = path.dirname(dir);
      const cands = [path.join(dir, mod + '.py'), path.join(dir, mod, '__init__.py')];
      if (!cands.some((c) => fs.existsSync(c))) out.push(`${relPath}: from ${m[1]}${mod} import → module missing`);
    }
  }
  return out;
}

function verifyRun(opts = {}) {
  const root = path.resolve(String(opts.root || process.cwd()));
  const plan = PL.loadPlan(root);
  const collected = runner.collectRun(root, opts.runId);
  const issues = [];
  const usedRunDir = path.join(root, '.foldermesh', 'runs', collected.runId);
  const state = U.readJson(path.join(usedRunDir, 'state.json'), null);
  const planned = plan ? plan.folders.map((f) => f.folder) : [];

  // 1. coverage — whole-project: every planned folder must have >= 1 non-empty file on disk,
  //    and (if the current run touched it) its worker must have finished 'done'.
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
      else issues.push(`coverage: folder "${pf}" — ${f ? f.status + ' (files: ' + f.files + ')' : 'not in this run, onDisk=' + onDisk}`);
    }
  }
  const coverageOk = !!plan && covered === planned.length && collected.counts.failed === 0 && collected.counts.timeout === 0 && collected.counts.cancelled === 0;

  // 2. ownership + 4a. files on disk / non-empty
  let ownershipOk = true, diskOk = true, checkedFiles = 0;
  const stateWorkers = state && Array.isArray(state.workers) ? state.workers : [];
  const plannedFolders = (plan ? planned : Array.from(new Set(collected.files.map((f) => f.path.split('/').slice(0, 1).join('/'))))).map((p) => String(p).replace(/\\/g, '/').replace(/\/+$/, ''));
  for (const f of collected.files) {
    const rel = String(f.path).replace(/\\/g, '/');
    const owners = plannedFolders.filter((pf) => rel === pf || rel.startsWith(pf + '/')).sort((a, b) => b.length - a.length);
    const abs = path.join(root, rel);
    if (!owners.length || !U.within(path.join(root, owners[0]), abs)) { ownershipOk = false; issues.push(`ownership: ${rel} not inside any planned folder`); }
    if (!fs.existsSync(abs)) { diskOk = false; issues.push(`disk: missing ${rel}`); continue; }
    if (U.fileSizeSafe(abs) <= 0) { diskOk = false; issues.push(`empty file: ${rel}`); }
    checkedFiles++;
  }
  for (const w of stateWorkers) for (const v of w.violations || []) { ownershipOk = false; issues.push(`ownership: worker ${w.folder} reported "${v}"`); }

  // Whole-project disk scan: every file inside planned folders is verified (not only the last run's record).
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
    if (U.fileSizeSafe(df.abs) <= 0) { diskOk = false; issues.push(`empty file: ${df.path}`); }
  }
  const filesTotal = diskFiles.length;
  const filesBytes = diskFiles.reduce((a, f) => a + U.fileSizeSafe(f.abs), 0);

  // 4b. language-aware syntax
  const avail = available();
  let syntaxOk = true, syntaxChecked = 0;
  const skipExt = new Set(['.md', '.txt', '.html', '.htm', '.css', '.svg', '.yml', '.yaml', '.toml', '.env', '.ini', '.lock']);
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fm-verify-'));
  let rustIdx = 0;
  for (const f of diskFiles) {
    const abs = f.abs;
    if (!fs.existsSync(abs)) continue;
    const ext = path.extname(f.path).toLowerCase();
    try {
      if (ext === '.json') {
        syntaxChecked++;
        try { JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (e) { syntaxOk = false; issues.push(`syntax: ${f.path} — ${e.message.slice(0, 120)}`); }
      } else if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
        syntaxChecked++;
        const r = nodeCheck(abs);
        if (!r.ok) { syntaxOk = false; issues.push(`syntax: ${f.path} — ${r.err}`); }
      } else if (ext === '.py' && avail.python) {
        syntaxChecked++;
        const r = pyCheck(abs);
        if (!r.ok) { syntaxOk = false; issues.push(`syntax(python): ${f.path} — ${r.err}`); }
      } else if (ext === '.rs' && avail.rustc) {
        syntaxChecked++;
        const r = rustCheck(abs, tmpDir, rustIdx++);
        if (!r.ok) { syntaxOk = false; issues.push(`syntax(rust): ${f.path} — ${r.err}`); }
      } else if (ext === '.sh' && avail.bash) {
        syntaxChecked++;
        const r = bashCheck(abs);
        if (!r.ok) { syntaxOk = false; issues.push(`syntax(shell): ${f.path} — ${r.err}`); }
      } else if (!skipExt.has(ext) && ext !== '') {
        // no checker for this type on this machine — counted as skipped, not checked
      }
    } catch (e) {
      syntaxOk = false; issues.push(`syntax: ${f.path} — checker crashed: ${String(e.message).slice(0, 120)}`);
    }
  }

  // 5. relative reference completeness (whole project on disk)
  let refsOk = true; let refsChecked = 0;
  for (const f of diskFiles) {
    const abs = f.abs;
    if (!fs.existsSync(abs)) continue;
    const ext = path.extname(f.path).toLowerCase();
    if (ext !== '.js' && ext !== '.cjs' && ext !== '.mjs' && ext !== '.py') continue;
    refsChecked++;
    for (const miss of missingRefs(f.path, abs, root)) { refsOk = false; issues.push(`missing-reference: ${miss}`); }
  }

  const passed = coverageOk && ownershipOk && diskOk && syntaxOk && refsOk && filesTotal > 0;
  return {
    passed, runId: collected.runId, root, workerMode: collected.workerMode, wallMs: collected.wallMs,
    gates: {
      coverage: { passed: coverageOk, foldersDone: covered, foldersPlanned: planned.length, counts: collected.counts },
      ownership: { passed: ownershipOk },
      files: { passed: diskOk && filesTotal > 0, totalFiles: filesTotal, totalBytes: filesBytes, checkedOnDisk: diskFiles.length },
      syntax: { passed: syntaxOk, checked: syntaxChecked, checkers: { node: true, python: avail.python, rust: avail.rustc, bash: avail.bash } },
      references: { passed: refsOk, checked: refsChecked },
    },
    issues,
  };
}

module.exports = { verifyRun };
