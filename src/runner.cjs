'use strict';
/**
 * foldermesh/runner.cjs (v2.0) — task-graph parallel folder runner.
 *
 *   - dependency-aware scheduling (folder.dependsOn; dependents wait for upstream 'done',
 *     upstream failure marks them 'blocked')
 *   - priority ordering inside the queue
 *   - per-worker retries with exponential backoff (attempts recorded, backoff timer)
 *   - stall detection (worker heartbeats / stdout activity; optional stallMs)
 *   - one active run per project root (file lock; stale locks auto-broken)
 *   - crash recovery: recoverRun() re-queues workers left 'running'/'queued' on disk
 *   - structured events log (events.jsonl), aggregated metrics (tokens / cost / speedup)
 *   - tree kill on cancel (Windows: taskkill /T /F; POSIX: SIGTERM → SIGKILL)
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const U = require('./util.cjs');
const PL = require('./planner.cjs');

const WORKER_SCRIPT = path.join(__dirname, 'worker.cjs');
const TERMINAL = ['done', 'failed', 'timeout', 'cancelled', 'blocked'];
const active = new Map(); // runId -> run object

function fmDir(root) { return path.join(root, '.foldermesh'); }
function runsDir(root) { return path.join(fmDir(root), 'runs'); }
function latestPointer(root) { return path.join(fmDir(root), 'latest-run.json'); }
function runLockPath(root) { return path.join(fmDir(root), 'runtime', 'run.lock'); }
function slugOf(folder) { return folder.replace(/[\\/]+/g, '__'); }

/** Existing project files (relative paths) shared with every worker so its imports line up with reality. */
function listExistingFiles(root, max = 400) {
  const out = [];
  const skip = new Set(['.foldermesh', 'node_modules', '.git', 'dist', 'build', '__pycache__', '.pytest_cache', 'research']);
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

function workerTokens(w) { return (w && w.tokens) || { promptTokens: 0, completionTokens: 0, totalTokens: 0 }; }

function computeMetrics(state) {
  const workers = state.workers || [];
  const sumWorkerMs = workers.reduce((a, w) => a + (w.elapsedMs || (w.endedAt && w.startedAt ? Date.parse(w.endedAt) - Date.parse(w.startedAt) : 0)), 0);
  const tokens = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let costUsd = 0, retries = 0, rateLimited = 0;
  for (const w of workers) {
    const t = workerTokens(w);
    tokens.promptTokens += t.promptTokens || 0; tokens.completionTokens += t.completionTokens || 0; tokens.totalTokens += t.totalTokens || 0;
    costUsd += Number(w.costUsd || 0);
    retries += Math.max(0, (w.attempts || 1) - 1);
    if (w.rateLimited) rateLimited++;
  }
  const endAt = state.finishedAt ? Date.parse(state.finishedAt) : Date.now();
  const wallMs = Math.max(0, endAt - Date.parse(state.startedAt));
  return {
    wallMs, sumWorkerMs, speedup: wallMs > 0 ? Number((sumWorkerMs / wallMs).toFixed(2)) : null,
    tokens, costUsd: Number(costUsd.toFixed(6)), retries, rateLimitedWorkers: rateLimited,
  };
}

function snapshot(run) {
  const s = run.state;
  const counts = {
    done: s.workers.filter((w) => w.status === 'done').length,
    failed: s.workers.filter((w) => w.status === 'failed').length,
    timeout: s.workers.filter((w) => w.status === 'timeout').length,
    cancelled: s.workers.filter((w) => w.status === 'cancelled').length,
    blocked: s.workers.filter((w) => w.status === 'blocked').length,
    running: s.workers.filter((w) => w.status === 'running').length,
    queued: s.workers.filter((w) => w.status === 'queued').length,
  };
  const metrics = computeMetrics(s);
  return {
    runId: s.runId, root: s.root, status: s.status, ok: s.ok === undefined ? null : s.ok,
    workerMode: s.workerMode, model: s.model || null, parallel: s.parallel, total: s.workers.length, counts,
    startedAt: s.startedAt, finishedAt: s.finishedAt || null, wallMs: metrics.wallMs,
    metrics,
    workers: s.workers.map((w) => ({
      folder: w.folder, role: w.role || 'coder', status: w.status, dependsOn: w.dependsOn || [],
      pid: w.pid || null,
      elapsedMs: w.endedAt ? Date.parse(w.endedAt) - Date.parse(w.startedAt) : (w.startedAt ? Date.now() - Date.parse(w.startedAt) : 0),
      files: w.files ? w.files.length : 0, bytes: w.files ? w.files.reduce((a, f) => a + (f.bytes || 0), 0) : 0,
      model: w.model || null, exitCode: w.exitCode === undefined ? null : w.exitCode, error: w.error || null,
      attempts: w.attempts || 0, maxAttempts: w.maxAttempts || 1, tokens: workerTokens(w), costUsd: w.costUsd || 0,
      rateLimited: !!w.rateLimited, violations: (w.violations || []).length, recovered: !!w.recovered,
    })),
  };
}

function persist(run) { try { U.writeJsonAtomic(path.join(run.dir, 'state.json'), run.state); } catch {} }
function emitEvent(run, type, data = {}) { U.appendJsonl(path.join(run.dir, 'events.jsonl'), { type, runId: run.state.runId, ...data }); }

function killTree(child, pid) {
  try {
    if (!pid) { try { child.kill(); } catch {} return; }
    if (process.platform === 'win32') {
      try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000, windowsHide: true }); } catch {}
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch {}
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500).unref?.();
    }
  } catch {}
}

function isTerminal(status) { return TERMINAL.includes(status); }

/** Mark dependents of a non-done upstream as blocked (recursively). */
function propagateBlocked(run) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const w of run.state.workers) {
      if (w.status !== 'queued') continue;
      const deps = (w.dependsOn || []).map((d) => run.state.workers.find((x) => x.folder === d)).filter(Boolean);
      const bad = deps.find((d) => ['failed', 'timeout', 'cancelled', 'blocked'].includes(d.status));
      if (bad) {
        w.status = 'blocked'; w.endedAt = U.nowIso();
        w.error = `blocked: dependency "${bad.folder}" ended ${bad.status}`;
        emitEvent(run, 'worker.blocked', { folder: w.folder, dep: bad.folder, depStatus: bad.status });
        changed = true;
      }
    }
  }
}

function depsDone(run, w) {
  if (!w.dependsOn || !w.dependsOn.length) return true;
  for (const d of w.dependsOn) {
    const dep = run.state.workers.find((x) => x.folder === d);
    if (!dep || dep.status !== 'done') return false;
  }
  return true;
}

function schedule(run) {
  if (run.state.finishedAt || run.state.cancelling) return;
  propagateBlocked(run);
  const running = run.state.workers.filter((w) => w.status === 'running').length;
  let slots = Math.max(0, run.state.parallel - running);
  const now = Date.now();
  const ready = run.state.workers
    .filter((w) => w.status === 'queued' && depsDone(run, w) && (!w.nextAttemptAt || w.nextAttemptAt <= now))
    .sort((a, b) => (b.priority || 0) - (a.priority || 0));
  for (const w of ready) {
    if (slots <= 0) break;
    spawnWorker(run, w);
    slots--;
  }
  maybeFinish(run);
}

function summarizeDep(run, depFolder) {
  const dep = run.state.workers.find((x) => x.folder === depFolder);
  if (!dep) return { folder: depFolder, summary: '(unknown)' };
  const files = (dep.files || []).map((f) => f.path).join(', ');
  return { folder: depFolder, summary: (files || '(no files recorded)') };
}

function spawnWorker(run, w) {
  w.status = 'running';
  w.startedAt = U.nowIso();
  w.endedAt = null;
  w.pid = null;
  w.attempts = (w.attempts || 0) + 1;
  w.lastEventAt = Date.now();
  emitEvent(run, 'worker.start', { folder: w.folder, attempt: w.attempts, role: w.role || 'coder' });
  const jobFile = path.join(run.dir, 'jobs', `${w.slug}.a${w.attempts}.job.json`);
  const job = {
    runId: run.state.runId, runDir: run.dir, root: run.state.root, folder: w.folder, brief: w.brief, role: w.role || 'coder',
    dependsOn: w.dependsOn || [], dependsInfo: (w.dependsOn || []).map((d) => summarizeDep(run, d)),
    goal: run.state.goal, spec: run.state.spec || null, contract: run.state.contract || '', feedback: w.feedback || run.state.feedback || '',
    existingFiles: run.state.existingFiles || [], mode: run.state.workerMode, model: run.state.model || undefined,
    maxFiles: w.maxFiles || run.state.maxFiles, maxTokens: run.state.maxTokens, maxTokensTotal: run.state.maxTokensTotal,
    timeoutMs: run.state.timeoutMs, delayMs: w.delayMs, heartbeatMs: run.state.heartbeatMs,
    limiter: run.state.workerMode === 'api' ? { root: run.state.root, maxConcurrent: run.state.rateMax, minIntervalMs: run.state.rateIntervalMs } : null,
  };
  U.writeJsonAtomic(jobFile, job);
  run.jobFiles.set(w.folder, jobFile);
  const outLog = fs.createWriteStream(w.logPath, { flags: 'a' });
  let child;
  try {
    child = spawn(process.execPath, [WORKER_SCRIPT, jobFile], { cwd: run.state.root, env: { ...process.env, FM_WORKER_FOLDER: w.folder }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    w.status = 'failed'; w.error = 'spawn failed: ' + e.message; w.endedAt = U.nowIso(); outLog.end();
    persist(run); return schedule(run);
  }
  w.pid = child.pid;
  run.children.set(w.folder, child);
  child.stdout.on('data', (d) => { outLog.write(d); w.lastEventAt = Date.now(); });
  child.stderr.on('data', (d) => { outLog.write(d); w.lastEventAt = Date.now(); });

  const timer = setTimeout(() => { if (w.status === 'running') { w.timedOut = true; emitEvent(run, 'worker.timeout', { folder: w.folder, timeoutMs: stateTimeout(run) }); killTree(child, child.pid); } }, stateTimeout(run));
  if (timer.unref) timer.unref();

  let stallTimer = null;
  if (run.state.stallMs > 0) {
    stallTimer = setInterval(() => {
      if (w.status !== 'running') return;
      const idle = Date.now() - (w.lastEventAt || Date.now());
      if (idle > run.state.stallMs) {
        w.stalled = true;
        clearInterval(stallTimer);
        emitEvent(run, 'worker.stalled', { folder: w.folder, idleMs: idle });
        killTree(child, child.pid);
      }
    }, Math.max(1000, Math.min(5000, Math.floor(run.state.stallMs / 3))));
    if (stallTimer.unref) stallTimer.unref();
  }

  let settled = false;
  const onEnd = (code, signal) => {
    if (settled) return; settled = true;
    clearTimeout(timer);
    if (stallTimer) clearInterval(stallTimer);
    run.children.delete(w.folder);
    w.endedAt = U.nowIso();
    w.exitCode = code;
    w.elapsedMs = w.startedAt ? Date.parse(w.endedAt) - Date.parse(w.startedAt) : 0;
    try { outLog.end(); } catch {}
    const result = U.readJson(path.join(run.dir, 'workers', `${w.slug}.result.json`), null);
    if (w.cancelled) { w.status = 'cancelled'; w.error = w.error || 'cancelled by user'; }
    else if (w.timedOut) { w.status = 'timeout'; w.error = `worker exceeded ${stateTimeout(run)}ms`; }
    else if (w.stalled) { w.status = 'timeout'; w.error = `worker stalled (no heartbeat for ${run.state.stallMs}ms)`; }
    else if (code === 0 && result && result.ok) {
      w.status = 'done'; w.files = result.files || []; w.skipped = result.skipped || []; w.violations = result.violations || [];
      w.model = result.model || null; w.tokens = result.tokens || result.usage || null; w.costUsd = result.costUsd || 0;
      w.rateLimited = !!result.rateLimited;
      w.bytes = (w.files || []).reduce((a, f) => a + (f.bytes || 0), 0);
      w.error = null;
    } else {
      w.status = 'failed';
      w.files = (result && result.files) || [];
      w.tokens = (result && result.tokens) || w.tokens || null;
      w.costUsd = (result && result.costUsd) || w.costUsd || 0;
      if (result && result.rateLimited) w.rateLimited = true;
      w.error = (result && result.error) || `worker exited with code ${code}${signal ? ' signal ' + signal : ''}`;
    }
    persist(run);

    const terminalNow = isTerminal(w.status);
    if (!terminalNow && w.status === 'failed' && w.attempts < (w.maxAttempts || 1) && !run.state.cancelling) {
      const delayMs = U.backoffDelay(w.attempts, 700, 15000);
      w.status = 'queued';
      w.nextAttemptAt = Date.now() + delayMs;
      w.error = (w.error || 'failed') + ` — retrying in ${delayMs}ms (attempt ${w.attempts + 1}/${w.maxAttempts})`;
      emitEvent(run, 'worker.retry', { folder: w.folder, attempt: w.attempts, nextAttemptAt: w.nextAttemptAt, error: w.error });
      const rt = setTimeout(() => { w.nextAttemptAt = 0; schedule(run); }, delayMs + 5);
      if (rt.unref) rt.unref();
      run.retryTimers.add(rt);
    } else if (w.status === 'timeout' && w.attempts < (w.maxAttempts || 1) && !run.state.cancelling) {
      const delayMs = U.backoffDelay(w.attempts, 700, 15000);
      w.status = 'queued'; w.timedOut = false; w.stalled = false;
      w.nextAttemptAt = Date.now() + delayMs;
      emitEvent(run, 'worker.retry', { folder: w.folder, attempt: w.attempts, nextAttemptAt: w.nextAttemptAt, reason: 'timeout' });
      const rt = setTimeout(() => { w.nextAttemptAt = 0; schedule(run); }, delayMs + 5);
      if (rt.unref) rt.unref();
      run.retryTimers.add(rt);
    } else if (isTerminal(w.status)) {
      emitEvent(run, 'worker.' + w.status, { folder: w.folder, attempts: w.attempts, files: (w.files || []).length, error: w.error || null });
    }
    schedule(run);
    maybeFinish(run);
  };
  child.on('exit', (code, signal) => onEnd(code, signal));
  child.on('error', (e) => { w.error = 'worker spawn error: ' + e.message; onEnd(1, null); });
  persist(run);
}

function stateTimeout(run) { return U.clampInt(run.state.timeoutMs, 1000, 7200000, 180000); }

function updatePlanStatuses(run) {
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
}

function releaseRunLock(run) {
  try { if (run.lockRelease) { run.lockRelease(); run.lockRelease = null; } } catch {}
  try { for (const t of run.retryTimers) clearTimeout(t); run.retryTimers.clear(); } catch {}
}

function maybeFinish(run) {
  if (run.state.finishedAt) return;
  propagateBlocked(run);
  if (run.state.workers.every((w) => isTerminal(w.status) && !w.nextAttemptAt)) {
    run.state.finishedAt = U.nowIso();
    run.state.status = 'finished';
    const counts = snapshot(run).counts;
    run.state.ok = counts.failed === 0 && counts.timeout === 0 && counts.cancelled === 0 && counts.blocked === 0 && counts.done === run.state.workers.length;
    run.state.metrics = computeMetrics(run.state);
    emitEvent(run, 'run.finish', { ok: run.state.ok, counts, metrics: run.state.metrics });
    persist(run);
    updatePlanStatuses(run);
    releaseRunLock(run);
    for (const cb of (run.waiters || [])) { try { cb(snapshot(run)); } catch {} }
    run.waiters = [];
  }
}

function newState(root, plan, opts, folders) {
  const runId = U.uid('run');
  const dir = path.join(runsDir(root), runId);
  U.ensureDir(path.join(dir, 'workers'));
  U.ensureDir(path.join(dir, 'jobs'));
  const workerMode = opts.worker === 'mock' ? 'mock' : 'api';
  const parallel = U.clampInt(opts.parallel, 1, 64, Math.max(1, folders.length));
  const timeoutMs = U.clampInt(opts.timeoutMs, 1000, 7200000, workerMode === 'mock' ? 20000 : 180000);
  const state = {
    version: 2, runId, root, goal: plan.goal || '', spec: opts.spec || '', contract: String(opts.contract || plan.contract || '').trim(),
    feedback: String(opts.feedback || '').trim(), existingFiles: listExistingFiles(root),
    workerMode, model: opts.model || null, parallel, timeoutMs,
    maxFiles: U.clampInt(opts.maxFiles, 1, 24, 8),
    maxTokens: U.clampInt(opts.maxTokens, 500, 16000, 6000),
    maxTokensTotal: U.clampInt(opts.maxTokensTotal, 1000, 400000, 60000),
    maxAttempts: U.clampInt(opts.maxAttempts, 1, 5, workerMode === 'mock' ? 1 : 2),
    stallMs: U.clampInt(opts.stallMs, 0, 3600000, 0),
    heartbeatMs: U.clampInt(opts.heartbeatMs, 500, 60000, 4000),
    rateMax: U.clampInt(opts.rateMax, 1, 64, 8),
    rateIntervalMs: U.clampInt(opts.rateIntervalMs, 0, 5000, 120),
    failFast: !!opts.failFast,
    startedAt: U.nowIso(), finishedAt: null, status: 'running', ok: null,
    workers: folders.map((f, idx) => ({
      folder: f.folder, slug: slugOf(f.folder), brief: f.brief || '', role: f.role || 'coder',
      dependsOn: f.dependsOn || [], priority: f.priority || 0, order: idx,
      maxFiles: f.maxFiles || null,
      status: 'queued', pid: null, startedAt: null, endedAt: null, exitCode: undefined,
      files: [], bytes: 0, error: null, violations: [], attempts: 0, maxAttempts: null,
      logPath: path.join(dir, 'workers', `${slugOf(f.folder)}.log`),
      delayMs: opts.delayMs,
    })),
  };
  for (const w of state.workers) w.maxAttempts = state.maxAttempts;
  return { runId, dir, state };
}

function acquireRunLock(root, runId) {
  const rel = U.acquireLock(runLockPath(root), { staleMs: 2 * 3600 * 1000, timeoutMs: 300 });
  if (!rel) {
    const holder = U.readJson(runLockPath(root), null);
    throw new Error(`another foldermesh run is active on ${root} (lock pid=${holder && holder.pid}); wait for it or cancel it first`);
  }
  return rel;
}

/** startRun(opts) — opts: { root, parallel?, worker?, model?, timeoutMs?, only?, delayMs?, spec?, contract?, maxFiles?, maxAttempts?, stallMs?, failFast?, maxTokensTotal?, rateMax?, rateIntervalMs? } */
function startRun(opts = {}) {
  const root = path.resolve(String(opts.root || process.cwd()));
  const plan = PL.loadPlan(root);
  if (!plan || !Array.isArray(plan.folders) || !plan.folders.length) throw new Error(`no plan found at ${root}: run fm_plan first`);
  let folders = plan.folders;
  if (Array.isArray(opts.only) && opts.only.length) {
    const only = new Set(opts.only.map((x) => U.cleanFolderName(x)));
    folders = folders.filter((f) => only.has(f.folder));
    if (!folders.length) throw new Error('only[] did not match any planned folder');
    // keep dependency edges only to folders inside this subset; external deps are treated as already done
    folders = folders.map((f) => ({ ...f, dependsOn: (f.dependsOn || []).filter((d) => only.has(d)) }));
  }
  const { runId, dir, state } = newState(root, plan, opts, folders);
  const lockRelease = acquireRunLock(root, runId);
  const run = { id: runId, dir, state, children: new Map(), waiters: [], jobFiles: new Map(), retryTimers: new Set(), lockRelease };
  active.set(runId, run);
  U.writeJsonAtomic(latestPointer(root), { runId, root, startedAt: state.startedAt });
  emitEvent(run, 'run.start', { total: state.workers.length, parallel: state.parallel, workerMode: state.workerMode, maxAttempts: state.maxAttempts });
  persist(run);
  schedule(run);
  maybeFinish(run);
  return snapshot(run);
}

/** recoverRun(root, runId?) — resume a crashed/interrupted run: re-queue workers left running/queued. */
function recoverRun(root, runId) {
  const rootAbs = path.resolve(String(root));
  let id = runId;
  if (!id) { const l = U.readJson(latestPointer(rootAbs), null); id = l && l.runId; }
  if (!id) throw new Error('no run to recover for ' + rootAbs);
  const dir = path.join(runsDir(rootAbs), id);
  const st = U.readJson(path.join(dir, 'state.json'), null);
  if (!st || !Array.isArray(st.workers)) throw new Error('run state not found: ' + id);
  if (st.finishedAt) {
    return { recovered: false, reason: 'run already finished', runId: id, ...diskSnapshot(st) };
  }
  const lockRelease = acquireRunLock(rootAbs, id);
  st.finishedAt = null; st.status = 'running'; st.cancelling = false;
  let requeued = 0;
  for (const w of st.workers) {
    if (w.status === 'running' || w.status === 'queued') {
      w.status = 'queued'; w.pid = null; w.startedAt = null; w.endedAt = null; w.nextAttemptAt = 0; w.timedOut = false; w.stalled = false; w.recovered = true;
      requeued++;
    }
  }
  const run = { id, dir, state: st, children: new Map(), waiters: [], jobFiles: new Map(), retryTimers: new Set(), lockRelease };
  active.set(id, run);
  emitEvent(run, 'run.recovered', { requeued });
  persist(run);
  schedule(run);
  maybeFinish(run);
  return { recovered: true, runId: id, requeued, ...snapshot(run) };
}

function getActiveOrDisk(root, runId) {
  let run = null;
  if (runId) run = active.get(runId) || null;
  if (!run) { const l = U.readJson(latestPointer(root), null); if (l) run = active.get(l.runId) || null; }
  if (run) return { snapshot: snapshot(run), run, state: run.state };
  let id = runId;
  if (!id) { const l = U.readJson(latestPointer(root), null); id = l && l.runId; }
  if (!id) throw new Error(`no run found for ${root}`);
  const st = U.readJson(path.join(runsDir(root), id, 'state.json'), null);
  if (!st) throw new Error(`run ${id} not found`);
  return { snapshot: diskSnapshot(st), run: null, state: st };
}

function diskSnapshot(s) {
  const counts = {
    done: s.workers.filter((w) => w.status === 'done').length, failed: s.workers.filter((w) => w.status === 'failed').length,
    timeout: s.workers.filter((w) => w.status === 'timeout').length, cancelled: s.workers.filter((w) => w.status === 'cancelled').length,
    blocked: s.workers.filter((w) => w.status === 'blocked').length,
    running: s.workers.filter((w) => w.status === 'running').length, queued: s.workers.filter((w) => w.status === 'queued').length,
  };
  const metrics = s.metrics || computeMetrics(s);
  return {
    runId: s.runId, root: s.root, status: s.status, workerMode: s.workerMode, model: s.model || null, parallel: s.parallel, total: s.workers.length,
    counts, startedAt: s.startedAt, finishedAt: s.finishedAt || null, wallMs: metrics.wallMs, metrics,
    workers: s.workers.map((w) => ({
      folder: w.folder, role: w.role || 'coder', status: w.status, dependsOn: w.dependsOn || [], pid: w.pid || null,
      elapsedMs: w.elapsedMs || (w.endedAt && w.startedAt ? Date.parse(w.endedAt) - Date.parse(w.startedAt) : 0),
      files: w.files ? w.files.length : 0, bytes: w.files ? w.files.reduce((a, f) => a + (f.bytes || 0), 0) : 0,
      model: w.model || null, exitCode: w.exitCode === undefined ? null : w.exitCode, error: w.error || null,
      attempts: w.attempts || 0, maxAttempts: w.maxAttempts || 1, tokens: workerTokens(w), costUsd: w.costUsd || 0, rateLimited: !!w.rateLimited,
      violations: (w.violations || []).length, recovered: !!w.recovered, fileList: w.files || [],
    })),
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
  if (!run) return Promise.resolve({ ...found.snapshot, timedOut: false });
  if (run.state.finishedAt) return Promise.resolve(snapshot(run));
  return new Promise((resolve) => {
    let settled = false;
    const t = setTimeout(() => { if (!settled) { settled = true; resolve({ ...snapshot(run), timedOut: true }); } }, U.clampInt(timeoutMs, 100, 3600000 * 4, 600000));
    run.waiters.push((snap) => { if (!settled) { settled = true; clearTimeout(t); resolve({ ...snap, timedOut: false }); } });
  });
}

function cancelRun(root, runId) {
  const rootAbs = path.resolve(root);
  const { run } = getActiveOrDisk(rootAbs, runId);
  if (!run) throw new Error('no active run to cancel');
  run.state.cancelling = true;
  emitEvent(run, 'run.cancel', {});
  for (const [, child] of run.children) killTree(child, child.pid);
  for (const w of run.state.workers) {
    if (w.status === 'queued') { w.status = 'cancelled'; w.endedAt = U.nowIso(); w.error = 'cancelled before start'; }
    if (w.status === 'running') { w.cancelled = true; }
  }
  for (const t of run.retryTimers) clearTimeout(t);
  run.retryTimers.clear();
  persist(run);
  setTimeout(() => { try { maybeFinish(run); } catch {} }, 120);
  return snapshot(run);
}

/** collectRun → final snapshot + flattened files + per-folder summary + totals (also works after server restart from disk). */
function collectRun(root, runId) {
  const rootAbs = path.resolve(root);
  const { snapshot: snap, run, state } = getActiveOrDisk(rootAbs, runId);
  let files;
  if (run) files = run.state.workers.flatMap((w) => (w.files || []).map((f) => ({ folder: w.folder, path: f.path, bytes: f.bytes })));
  else if (state) files = state.workers.flatMap((w) => (w.files || []).map((f) => ({ folder: w.folder, path: f.path, bytes: f.bytes })));
  else files = (snap.files || []).map((f) => ({ folder: f.folder || String(f.path).split('/').slice(0, -1).join('/'), path: f.path, bytes: f.bytes }));
  const st = run ? run.state : state;
  return {
    runId: snap.runId, ok: !!snap.ok, status: snap.status, workerMode: snap.workerMode,
    wallMs: snap.wallMs, counts: snap.counts, metrics: snap.metrics,
    folders: snap.workers.map((w) => ({
      folder: w.folder, role: w.role, status: w.status, files: w.files, bytes: w.bytes, elapsedMs: w.elapsedMs,
      error: w.error, attempts: w.attempts, tokens: w.tokens, costUsd: w.costUsd,
      violations: (st ? (st.workers.find((x) => x.folder === w.folder) || {}).violations : null) || [],
    })),
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
    totalFiles: files.length, totalBytes: files.reduce((a, f) => a + (f.bytes || 0), 0),
  };
}

function listRuns(root, limit = 20) {
  const dir = runsDir(path.resolve(String(root)));
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names.slice(-limit * 2)) {
    const st = U.readJson(path.join(dir, n, 'state.json'), null);
    if (!st) continue;
    const m = st.metrics || computeMetrics(st);
    out.push({ runId: st.runId, status: st.status, ok: st.ok, startedAt: st.startedAt, finishedAt: st.finishedAt || null, wallMs: m.wallMs, speedup: m.speedup, tokens: m.tokens.totalTokens, costUsd: m.costUsd, total: st.workers.length });
  }
  return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, limit);
}

function report(root, runId) {
  const rootAbs = path.resolve(String(root));
  const { snapshot: snap, state } = getActiveOrDisk(rootAbs, runId);
  const st = state || null;
  const events = st ? U.readJsonl(path.join(runsDir(rootAbs), snap.runId, 'events.jsonl'), 5000) : [];
  return {
    runId: snap.runId, ok: snap.ok, status: snap.status, workerMode: snap.workerMode, parallel: snap.parallel,
    startedAt: snap.startedAt, finishedAt: snap.finishedAt, wallMs: snap.wallMs, counts: snap.counts, metrics: snap.metrics,
    workers: snap.workers.map((w) => ({
      folder: w.folder, role: w.role, status: w.status, attempts: w.attempts, elapsedMs: w.elapsedMs,
      files: w.files, bytes: w.bytes, model: w.model, tokens: w.tokens, costUsd: w.costUsd, error: w.error, dependsOn: w.dependsOn,
    })),
    events: events.map((e) => ({ t: e.t, type: e.type, folder: e.folder || null, attempt: e.attempt || null, error: e.error || null })),
    eventCount: events.length,
  };
}

module.exports = { startRun, recoverRun, waitRun, status, cancelRun, collectRun, report, listRuns, active, snapshot, listExistingFiles };
