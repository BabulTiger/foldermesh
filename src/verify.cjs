'use strict';
/**
 * foldermesh/verify.cjs — verification gates for a run:
 *   1. folder coverage  — every planned folder has a done worker with >= 1 file on disk
 *   2. ownership        — files exist only inside their own folder; no worker reported outside-folder writes
 *   3. syntax           — .js/.cjs/.mjs pass `node --check`, .json parses
 *   4. non-empty        — generated files are non-empty and on disk
 * Returns { passed, gates: {...}, issues: [...] }
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const U = require('./util.cjs');
const PL = require('./planner.cjs');
const runner = require('./runner.cjs');

function nodeCheck(file) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 20000 });
  return { ok: r.status === 0, err: r.status === 0 ? '' : String(r.stderr || r.stdout || '').split('\n').slice(0, 3).join(' ').slice(0, 200) };
}

function verifyRun(opts = {}) {
  const root = path.resolve(String(opts.root || process.cwd()));
  const plan = PL.loadPlan(root);
  const collected = runner.collectRun(root, opts.runId);
  const issues = [];
  const usedRunDir = path.join(root, '.foldermesh', 'runs', collected.runId);
  const state = U.readJson(path.join(usedRunDir, 'state.json'), null);
  const planned = plan ? plan.folders.map((f) => f.folder) : [];

  // 1. folder coverage
  const byFolder = new Map();
  for (const f of collected.folders) byFolder.set(f.folder, f);
  let covered = 0;
  if (plan) {
    for (const pf of planned) {
      const f = byFolder.get(pf);
      if (f && f.status === 'done' && f.files >= 1) covered++;
      else issues.push(`coverage: folder "${pf}" — ${f ? f.status + ' (files: ' + f.files + ')' : 'not in run'}`);
    }
  }
  const coverageOk = !!plan && covered === planned.length && collected.counts.failed === 0 && collected.counts.timeout === 0 && collected.counts.cancelled === 0;

  // 2. ownership + 4. non-empty + on-disk existence
  let ownershipOk = true; let diskOk = true; let checkedFiles = 0;
  const stateWorkers = state && Array.isArray(state.workers) ? state.workers : [];
  const plannedFolders = (plan ? planned : Array.from(new Set(collected.files.map((f) => f.path.split('/').slice(0, 1).join('/'))))).map((p) => String(p).replace(/\\/g, '/').replace(/\/+$/, ''));
  for (const f of collected.files) {
    const rel = String(f.path).replace(/\\/g, '/');
    // the file must live inside at least one planned folder (longest prefix match = its owner)
    const owners = plannedFolders.filter((pf) => rel === pf || rel.startsWith(pf + '/')).sort((a, b) => b.length - a.length);
    const abs = path.join(root, rel);
    if (!owners.length || !U.within(path.join(root, owners[0]), abs)) {
      ownershipOk = false; issues.push(`ownership: ${rel} not inside any planned folder`);
    }
    if (!fs.existsSync(abs)) { diskOk = false; issues.push(`disk: missing ${rel}`); continue; }
    const size = U.fileSizeSafe(abs);
    if (size <= 0) { diskOk = false; issues.push(`empty file: ${rel}`); }
    checkedFiles++;
  }
  for (const w of stateWorkers) {
    for (const v of w.violations || []) { ownershipOk = false; issues.push(`ownership: worker ${w.folder} reported "${v}"`); }
  }

  // 3. syntax
  let syntaxOk = true; let syntaxChecked = 0;
  const skipExt = new Set(['.md', '.txt', '.html', '.htm', '.css', '.svg', '.yml', '.yaml', '.toml', '.env', '.ini', '.lock']);
  for (const f of collected.files) {
    const abs = path.join(root, f.path);
    if (!fs.existsSync(abs)) continue;
    const ext = path.extname(f.path).toLowerCase();
    if (ext === '.json') {
      syntaxChecked++;
      try { JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (e) { syntaxOk = false; issues.push(`syntax: ${f.path} — ${e.message.slice(0, 120)}`); }
    } else if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
      syntaxChecked++;
      const r = nodeCheck(abs);
      if (!r.ok) { syntaxOk = false; issues.push(`syntax: ${f.path} — ${r.err}`); }
    } else if (!skipExt.has(ext) && ext !== '') {
      // unknown source type: no automatic check (not counted)
    }
  }

  const passed = coverageOk && ownershipOk && diskOk && syntaxOk && collected.totalFiles > 0;
  return {
    passed, runId: collected.runId, root, workerMode: collected.workerMode, wallMs: collected.wallMs,
    gates: {
      coverage: { passed: coverageOk, foldersDone: covered, foldersPlanned: planned.length, counts: collected.counts },
      ownership: { passed: ownershipOk },
      files: { passed: diskOk && collected.totalFiles > 0, totalFiles: collected.totalFiles, totalBytes: collected.totalBytes, checkedOnDisk: checkedFiles },
      syntax: { passed: syntaxOk, checked: syntaxChecked },
    },
    issues,
  };
}

module.exports = { verifyRun };
