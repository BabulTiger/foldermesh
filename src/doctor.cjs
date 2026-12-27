'use strict';
/** foldermesh/doctor.cjs (v2.0) — side-effect-free environment diagnosis (shared by server + CLI). */
const path = require('path');
const fs = require('fs');
const os = require('os');
const U = require('./util.cjs');
const llm = require('./llm.cjs');
const PL = require('./planner.cjs');
const RL = require('./ratelimit.cjs');
const V = require('./validate.cjs');

const VERSION = '2.0.0';

function health(root) {
  const cfg = llm.detectConfig();
  const out = {
    ok: true, name: 'foldermesh', version: VERSION, node: process.version,
    provider: cfg ? { configured: !!(cfg.apiKey), provider: cfg.provider, model: cfg.model, fallbacks: cfg.fallbacks, keyPresent: !!cfg.apiKey, keyEnv: cfg.keyEnv || (process.env.FM_API_KEY ? 'FM_API_KEY' : null) } : { configured: false, hint: 'set NVIDIA_API_KEY or FM_API_KEY (or FM_API_BASE)' },
    workerScript: { path: path.join(__dirname, 'worker.cjs'), exists: fs.existsSync(path.join(__dirname, 'worker.cjs')) },
    scripts: { worker: fs.existsSync(path.join(__dirname, 'worker.cjs')), validate: fs.existsSync(path.join(__dirname, 'validate.cjs')), ratelimit: fs.existsSync(path.join(__dirname, 'ratelimit.cjs')) },
    checkers: V.checkers(),
    modelHealth: llm.healthSnapshot(),
    usage: 'fm_plan → fm_run → fm_wait → fm_verify (fm_fix on failure; fm_report / fm_recover / fm_doctor when needed)',
  };
  if (root) {
    const r = path.resolve(String(root));
    const plan = PL.loadPlan(r);
    const latest = U.readJson(path.join(r, '.foldermesh', 'latest-run.json'), null);
    out.root = r;
    out.planFolders = plan ? plan.folders.map((f) => f.folder) : null;
    out.latestRun = latest ? latest.runId : null;
    out.limiter = RL.snapshot(r);
    const lock = U.readJson(path.join(r, '.foldermesh', 'runtime', 'run.lock'), null);
    out.runLock = lock ? { held: U.isPidAlive(lock.pid), pid: lock.pid, at: lock.at } : null;
  } else out.limiter = null;
  return out;
}

function doctor(root) {
  const out = { ok: true, version: VERSION, node: process.version, platform: process.platform, arch: process.arch, checks: [] };
  const add = (name, ok, detail) => { out.checks.push({ name, ok: !!ok, detail: detail === undefined ? null : detail }); };
  const cfg = llm.detectConfig();
  add('provider configured', !!(cfg && cfg.apiKey), cfg ? { provider: cfg.provider, model: cfg.model, fallbacks: cfg.fallbacks, keyPresent: !!cfg.apiKey } : 'no provider env key found');
  add('worker script present', fs.existsSync(path.join(__dirname, 'worker.cjs')));
  add('validator module present', fs.existsSync(path.join(__dirname, 'validate.cjs')));
  const chk = V.checkers();
  add('checker: node', true, process.version);
  add('checker: python', !!chk.python, chk.python || 'not installed (python files skipped)');
  add('checker: rust', !!chk.rust, chk.rust || 'not installed (rust files skipped)');
  add('checker: bash', !!chk.bash, chk.bash || 'not installed (shell files skipped)');
  if (root) {
    const r = path.resolve(root);
    let writable = false;
    try { fs.mkdirSync(path.join(r, '.foldermesh'), { recursive: true }); const p = path.join(r, '.foldermesh', '.doctor-write-test'); fs.writeFileSync(p, 'ok'); fs.unlinkSync(p); writable = true; } catch {}
    add('root writable', writable, r);
    const plan = PL.loadPlan(r);
    add('plan present', !!plan, plan ? { count: plan.count, withDeps: plan.folders.filter((f) => (f.dependsOn || []).length).length, warnings: plan.warnings || [] } : 'run fm_plan first');
    const latest = U.readJson(path.join(r, '.foldermesh', 'latest-run.json'), null);
    let runState = null;
    if (latest) runState = U.readJson(path.join(r, '.foldermesh', 'runs', latest.runId, 'state.json'), null);
    add('latest run state', !!runState, runState ? { runId: runState.runId, status: runState.status, counts: (() => { const c = {}; for (const w of runState.workers) c[w.status] = (c[w.status] || 0) + 1; return c; })() } : null);
    const lockPath = path.join(r, '.foldermesh', 'runtime', 'run.lock');
    const lock = U.readJson(lockPath, null);
    if (lock) add('run lock', !U.isPidAlive(lock.pid), { pid: lock.pid, alive: U.isPidAlive(lock.pid), stale: !U.isPidAlive(lock.pid) });
    out.limiter = RL.snapshot(r);
    add('limiter configured', out.limiter.configured === true, out.limiter.configured ? { cap: out.limiter.cap, active: out.limiter.active, cooldownMs: out.limiter.cooldownMs, total429: out.limiter.total429 } : 'no limiter state yet');
  }
  const errLog = path.join(os.homedir(), '.foldermesh', 'server-error.log');
  out.recentServerErrors = U.readJsonl(errLog, 5);
  out.modelHealth = llm.healthSnapshot();
  out.ok = out.checks.filter((c) => !c.ok).every((c) => /python|rust|bash|plan present|latest run|limiter configured/.test(c.name));
  return out;
}

module.exports = { VERSION, health, doctor };
