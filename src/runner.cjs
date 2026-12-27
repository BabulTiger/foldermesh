'use strict';
/**
 * foldermesh/runner.cjs — parallel folder runner.
 * Starts ONE worker process per folder, all at the same time (bounded by `parallel`, default = all folders),
 * each worker writes its own folder and exits (auto-close). State is persisted after every transition.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const U = require('./util.cjs');
const PL = require('./planner.cjs');

const WORKER_SCRIPT = path.join(__dirname, 'worker.cjs');
const active = new Map(); // runId -> run object

function fmDir(root) { return path.join(root, '.foldermesh'); }
function runsDir(root) { return path.join(fmDir(root), 'runs'); }
function latestPointer(root) { return path.join(fmDir(root), 'latest-run.json'); }
function slugOf(folder) { return folder.replace(/[\\/]+/g, '__'); }

/** Existing project files (relative paths) shared with every worker so its imports line up with reality. */
function listExistingFiles(root, max = 300) {
  const out = [];
  const skip = new Set(['.foldermesh', 'node_modules', '.git', 'dist', 'build', '__pycache__', '.pytest_cache', 'sdk', 'research', 'data']);
  (function walk(dir, rel) {
    if (out.length >= max) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= max) return;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { if (!skip.has(e.name)) walk(path.join(dir, e.name), r); }
      else out.push(r);
    }
  })(root, '');
  return out;
}

function snapshot(run) {
  const s = run.state;
  const terminal = ['done', 'failed', 'timeout', 'cancelled'];
  return {
    runId: s.runId, root: s.root, status: s.status, ok: s.ok === undefined ? null : s.ok, workerMode: s.workerMode, model: s.model || null,
    parallel: s.parallel, total: s.workers.length,
    counts: {
      done: s.workers.filter((w) => w.status === 'done').length,
      failed: s.workers.filter((w) => w.status === 'failed').length,
      timeout: s.workers.filter((w) => w.status === 'timeout').length,
      cancelled: s.workers.filter((w) => w.status === 'cancelled').length,
      running: s.workers.filter((w) => !terminal.includes(w.status)).length,
      queued: s.workers.filter((w) => w.status === 'queued').length,
    },
    startedAt: s.startedAt, finishedAt: s.finishedAt || null,
    wallMs: (s.finishedAt ? Date.parse(s.finishedAt) : Date.now()) - Date.parse(s.startedAt),
    workers: s.workers.map((w) => ({
      folder: w.folder, status: w.status, pid: w.pid || null, elapsedMs: w.endedAt ? Date.parse(w.endedAt) - Date.parse(w.startedAt) : (w.startedAt ? Date.now() - Date.parse(w.startedAt) : 0),
      files: w.files ? w.files.length : 0, bytes: w.files ? w.files.reduce((a, f) => a + (f.bytes || 0), 0) : 0,
      model: w.model || null, exitCode: w.exitCode === undefined ? null : w.exitCode, error: w.error || null,
    })),
  };
}

function persist(run) {
  try { U.writeJsonAtomic(path.join(run.dir, 'state.json'), run.state); } catch {}
}

function schedule(run) {
  const { state } = run;
  const running = state.workers.filter((w) => w.status === 'running').length;
  const slots = Math.max(0, state.parallel - running);
  const queued = state.workers.filter((w) => w.status === 'queued');
  for (let i = 0; i < Math.min(slots, queued.length); i++) spawnWorker(run, queued[i]);
}

function spawnWorker(run, w) {
  w.status = 'running';
  w.startedAt = U.nowIso();
  const jobFile = path.join(run.dir, 'jobs', `${w.slug}.job.json`);
  const job = {
    runId: run.state.runId, runDir: run.dir, root: run.state.root, folder: w.folder, brief: w.brief,
    goal: run.state.goal, spec: run.state.spec || null, contract: run.state.contract || '', feedback: run.state.feedback || '',
    existingFiles: run.state.existingFiles || [], mode: run.state.workerMode, model: run.state.model || undefined,
    maxFiles: run.state.maxFiles, timeoutMs: run.state.timeoutMs, delayMs: w.delayMs,
  };
  U.writeJsonAtomic(jobFile, job);
  const outLog = fs.createWriteStream(w.logPath, { flags: 'a' });
  let child;
  try {
    child = spawn(process.execPath, [WORKER_SCRIPT, jobFile], { cwd: run.state.root, env: { ...process.env, FM_WORKER_FOLDER: w.folder }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    w.status = 'failed'; w.error = 'spawn failed: ' + e.message; w.endedAt = U.nowIso(); outLog.end(); persist(run); schedule(run); maybeFinish(run); return;
  }
  w.pid = child.pid;
  run.children.set(w.folder, child);
  child.stdout.on('data', (d) => outLog.write(d));
  child.stderr.on('data', (d) => outLog.write(d));
  const timer = setTimeout(() => {
    if (['running'].includes(w.status)) { w.timedOut = true; try { child.kill(); } catch {} }
  }, stateTimeout(run, w));
  let settled = false;
  const onEnd = (code, signal) => {
    if (settled) return; settled = true;
    clearTimeout(timer);
    run.children.delete(w.folder);
    w.endedAt = U.nowIso();
    w.exitCode = code;
    try { outLog.end(); } catch {}
    const resultFile = path.join(run.dir, 'workers', `${w.slug}.result.json`);
    const result = U.readJson(resultFile, null);
    if (w.cancelled) { w.status = 'cancelled'; }
    else if (w.timedOut) { w.status = 'timeout'; w.error = `worker exceeded ${stateTimeout(run, w)}ms`; }
    else if (code === 0 && result && result.ok) {
      w.status = 'done'; w.files = result.files || []; w.violations = result.violations || []; w.model = result.model || null; w.usage = result.usage || null; w.bytes = (w.files || []).reduce((a, f) => a + (f.bytes || 0), 0);
    } else {
      w.status = 'failed';
      w.files = result && result.files ? result.files : [];
      w.error = (result && result.error) || `worker exited with code ${code}${signal ? ' signal ' + signal : ''}`;
    }
    persist(run);
    schedule(run);
    maybeFinish(run);
  };
  child.on('exit', (code, signal) => onEnd(code, signal));
  child.on('error', (e) => { w.error = 'worker spawn error: ' + e.message; onEnd(1, null); });
  persist(run);
}

function stateTimeout(run) { return U.clampInt(run.state.timeoutMs, 1000, 3600000, 180000); }

function maybeFinish(run) {
  const terminal = ['done', 'failed', 'timeout', 'cancelled'];
  if (run.state.finishedAt) return;
  if (run.state.workers.every((w) => terminal.includes(w.status))) {
    run.state.finishedAt = U.nowIso();
    run.state.status = run.state.workers.every((w) => ['done', 'failed', 'timeout', 'cancelled'].includes(w.status)) ? 'finished' : 'finished';
    const counts = snapshot(run).counts;
    run.state.ok = counts.failed === 0 && counts.timeout === 0 && counts.cancelled === 0 && counts.done === run.state.workers.length;
    persist(run);
    // update plan folder statuses
    try {
      const planFile = path.join(fmDir(run.state.root), 'plan.json');
      const plan = U.readJson(planFile, null);
      if (plan && Array.isArray(plan.folders)) {
        for (const w of run.state.workers) {
          const pf = plan.folders.find((f) => f.folder === w.folder);
          if (pf) { pf.status = w.status; pf.lastRunId = run.state.runId; pf.files = w.files ? w.files.length : 0; }
        }
        plan.lastRun = run.state.runId;
        U.writeJsonAtomic(planFile, plan);
      }
    } catch {}
    for (const cb of (run.waiters || [])) { try { cb(snapshot(run)); } catch {} }
    run.waiters = [];
  }
}

/** startRun({root, parallel?, worker?: "mock"|"api", model?, timeoutMs?, only?, delayMs?, spec?, maxFiles?}) */
function startRun(opts = {}) {
  const root = path.resolve(String(opts.root || process.cwd()));
  const plan = PL.loadPlan(root);
  if (!plan || !Array.isArray(plan.folders) || !plan.folders.length) throw new Error(`no plan found at ${root}: run fm_plan first`);
  let folders = plan.folders;
  if (Array.isArray(opts.only) && opts.only.length) {
    const only = new Set(opts.only.map((x) => U.cleanFolderName(x)));
    folders = folders.filter((f) => only.has(f.folder));
    if (!folders.length) throw new Error('only[] did not match any planned folder');
  }
  const workerMode = opts.worker === 'mock' ? 'mock' : 'api';
  const runId = U.uid('run');
  const dir = path.join(runsDir(root), runId);
  U.ensureDir(path.join(dir, 'workers'));
  U.ensureDir(path.join(dir, 'jobs'));
  const parallel = U.clampInt(opts.parallel, 1, 64, Math.max(1, folders.length));
  const timeoutMs = U.clampInt(opts.timeoutMs, 1000, 3600000, workerMode === 'mock' ? 20000 : 180000);
  const state = {
    runId, root, goal: plan.goal || '', spec: opts.spec || '', contract: String(opts.contract || plan.contract || '').trim(),
    feedback: String(opts.feedback || '').trim(), existingFiles: listExistingFiles(root),
    workerMode, model: opts.model || null, parallel, timeoutMs,
    maxFiles: U.clampInt(opts.maxFiles, 1, 12, 8),
    startedAt: U.nowIso(), finishedAt: null, status: 'running', ok: null,
    workers: folders.map((f) => ({
      folder: f.folder, slug: slugOf(f.folder), brief: f.brief || '', status: 'queued', pid: null,
      startedAt: null, endedAt: null, exitCode: undefined, files: [], bytes: 0, error: null, violations: [],
      logPath: path.join(dir, 'workers', `${slugOf(f.folder)}.log`),
      delayMs: opts.delayMs,
    })),
  };
  const run = { id: runId, dir, state, children: new Map(), waiters: [] };
  active.set(runId, run);
  U.writeJsonAtomic(latestPointer(root), { runId, root, startedAt: state.startedAt });
  persist(run);
  schedule(run);
  maybeFinish(run);
  return snapshot(run);
}

function getActiveOrDisk(root, runId) {
  let run = null;
  if (runId) run = active.get(runId) || null;
  if (!run) { const l = U.readJson(latestPointer(root), null); if (l) run = active.get(l.runId) || null; }
  if (run) return { snapshot: snapshot(run), run };
  // disk fallback
  let id = runId;
  if (!id) { const l = U.readJson(latestPointer(root), null); id = l && l.runId; }
  if (!id) throw new Error(`no run found for ${root}`);
  const st = U.readJson(path.join(runsDir(root), id, 'state.json'), null);
  if (!st) throw new Error(`run ${id} not found`);
  return { snapshot: diskSnapshot(st), run: null };
}

function diskSnapshot(s) {
  const terminal = ['done', 'failed', 'timeout', 'cancelled'];
  return {
    runId: s.runId, root: s.root, status: s.status, workerMode: s.workerMode, model: s.model, parallel: s.parallel, total: s.workers.length,
    counts: {
      done: s.workers.filter((w) => w.status === 'done').length, failed: s.workers.filter((w) => w.status === 'failed').length,
      timeout: s.workers.filter((w) => w.status === 'timeout').length, cancelled: s.workers.filter((w) => w.status === 'cancelled').length,
      running: s.workers.filter((w) => w.status === 'running').length, queued: s.workers.filter((w) => w.status === 'queued').length,
    },
    startedAt: s.startedAt, finishedAt: s.finishedAt || null,
    wallMs: (s.finishedAt ? Date.parse(s.finishedAt) : Date.now()) - Date.parse(s.startedAt),
    workers: s.workers.map((w) => ({ folder: w.folder, status: w.status, pid: w.pid, elapsedMs: w.endedAt && w.startedAt ? Date.parse(w.endedAt) - Date.parse(w.startedAt) : 0, files: w.files ? w.files.length : 0, bytes: w.files ? w.files.reduce((a, f) => a + (f.bytes || 0), 0) : 0, model: w.model || null, exitCode: w.exitCode === undefined ? null : w.exitCode, error: w.error || null })),
    files: s.workers.flatMap((w) => w.files || []),
    ok: s.ok,
  };
}

function status(root, runId) {
  const { snapshot: snap } = getActiveOrDisk(path.resolve(root), runId);
  return snap;
}

/** waitRun(root, runId?, timeoutMs?) → resolves with final snapshot (+ timedOut flag on timeout). */
function waitRun(root, runId, timeoutMs = 600000) {
  const rootAbs = path.resolve(root);
  let found;
  try { found = getActiveOrDisk(rootAbs, runId); } catch (e) { return Promise.reject(e); }
  const run = found.run;
  if (!run) return Promise.resolve(found.snapshot); // already on disk (not active)
  if (run.state.finishedAt) return Promise.resolve(snapshot(run));
  return new Promise((resolve) => {
    let settled = false;
    const t = setTimeout(() => { if (!settled) { settled = true; resolve({ ...snapshot(run), timedOut: true }); } }, U.clampInt(timeoutMs, 100, 3600000 * 2, 600000));
    run.waiters.push((snap) => { if (!settled) { settled = true; clearTimeout(t); resolve({ ...snap, timedOut: false }); } });
  });
}

function cancelRun(root, runId) {
  const rootAbs = path.resolve(root);
  const { run } = getActiveOrDisk(rootAbs, runId);
  if (!run) throw new Error('no active run to cancel');
  for (const [, child] of run.children) { try { child.kill(); } catch {} }
  for (const w of run.state.workers) {
    if (w.status === 'queued') { w.status = 'cancelled'; w.endedAt = U.nowIso(); }
    if (w.status === 'running') w.cancelled = true;
  }
  persist(run);
  // after killing, exit handlers mark cancelled; if nothing was running, finish now
  setTimeout(() => { try { maybeFinish(run); } catch {} }, 50);
  return snapshot(run);
}

/** collectRun → final snapshot + flattened files + per-folder summary + totals (also works after server restart from disk). */
function collectRun(root, runId) {
  const rootAbs = path.resolve(root);
  const { snapshot: snap, run } = getActiveOrDisk(rootAbs, runId);
  let files = run ? run.state.workers.flatMap((w) => (w.files || []).map((f) => ({ folder: w.folder, path: f.path, bytes: f.bytes }))) : (snap.files || []).map((f) => ({ folder: f.path.split('/')[0], path: f.path, bytes: f.bytes }));
  return {
    runId: snap.runId, ok: !!snap.ok, status: snap.status, workerMode: snap.workerMode,
    wallMs: snap.wallMs, counts: snap.counts,
    folders: snap.workers.map((w) => ({ folder: w.folder, status: w.status, files: w.files, bytes: w.bytes, elapsedMs: w.elapsedMs })),
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
    totalFiles: files.length, totalBytes: files.reduce((a, f) => a + (f.bytes || 0), 0),
  };
}

module.exports = { startRun, waitRun, status, cancelRun, collectRun, active, snapshot };
