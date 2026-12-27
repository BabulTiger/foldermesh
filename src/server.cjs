'use strict';
/**
 * foldermesh/server.cjs (v2.0) — MCP (stdio) server exposing the parallel folder-worker engine.
 * Tools (12): fm_plan, fm_run, fm_wait, fm_status, fm_verify, fm_fix, fm_cancel, fm_health, fm_guide,
 *             fm_report, fm_recover, fm_doctor
 * Protocol: JSON-RPC 2.0 over stdin/stdout, one JSON object per line (MCP stdio transport).
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const U = require('./util.cjs');
const llm = require('./llm.cjs');
const PL = require('./planner.cjs');
const runner = require('./runner.cjs');
const RL = require('./ratelimit.cjs');
const V = require('./validate.cjs');
const DIAG = require('./doctor.cjs');
const { verifyRun } = require('./verify.cjs');

function logErr(kind, err) {
  try {
    const line = `[${new Date().toISOString()}] ${kind}: ${err && err.stack ? err.stack : String(err)}\n`;
    fs.mkdirSync(path.join(os.homedir(), '.foldermesh'), { recursive: true });
    fs.appendFileSync(path.join(os.homedir(), '.foldermesh', 'server-error.log'), line);
  } catch {}
}
process.on('uncaughtException', (e) => logErr('uncaughtException', e));
process.on('unhandledRejection', (e) => logErr('unhandledRejection', e));

const VERSION = DIAG.VERSION;
const GUIDE = [
  'foldermesh 2.0 — parallel folder workers, ALWAYS-ON for multi-folder coding.',
  '',
  'WHEN TO USE (mandatory): any project/task that touches 2 or more folders, or any new project scaffold, or any folder with several files to generate. Do NOT write multiple folders one-by-one yourself and do NOT launch chat subagents for it — foldermesh gives every folder its own worker in parallel, inside this same session, and each worker closes itself (process exits) as soon as its folder is done.',
  '',
  'CALL ORDER (one pass):',
  '1) fm_plan   { root, goal, folders? }         — folders: ["src/api","src/ui","tests"] or objects {folder, brief, dependsOn, role, priority, maxFiles}. Creates .foldermesh/plan.json (task graph; cycles rejected).',
  '2) fm_run    { root, worker?, parallel? }     — spawns ONE worker per folder respecting dependsOn + priority; worker="api" (real LLM) or "mock" (offline). Retries (maxAttempts, default 2 for api), stall detection (stallMs), shared rate limiter (rateMax, default 8).',
  '3) fm_wait   { root, timeoutMs? }             — blocks until every worker exited (auto-close) and returns per-folder results, metrics (tokens/cost/speedup) + file list.',
  '4) fm_verify { root, testCommand? }           — gates: coverage, ownership, files on disk, language-aware syntax (JS/JSON/Python/Rust/Shell via shared validator), relative references (require + ESM import/export + dynamic import + Python), secrets scan, quality warnings, optional tests.',
  '5) fm_fix    { root, maxRounds? }             — AUTO-HEAL: re-verify, attribute issues to folders, re-run ONLY those workers with the verification feedback injected, re-verify (default 2 rounds).',
  'EXTRA:',
  '- fm_report  { root, runId?, list? }          — run metrics, tokens, cost, event timeline, per-worker attempts.',
  '- fm_recover { root, runId? }                 — resume a crashed/interrupted run (re-queues workers left running).',
  '- fm_doctor  { root? }                        — environment + provider + checker + limiter + lock diagnosis.',
  '- fm_status / fm_cancel / fm_health / fm_guide as before.',
  '',
  'WORKERS (v2.0): streaming progress + heartbeat events, crash-safe progress files, atomic writes with backups of overwritten files, pre-write validation for JS/JSON/Python/Rust/Shell, existing folder content inlined into the prompt, role-specific instructions (coder/tester/reviewer/docs/config), continuation rounds on token-limit, shared cross-process LLM rate limiter with 429 cooldown + adaptive cap.',
  '',
  'NOTES:',
  '- root = absolute project directory. Everything is stored under <root>/.foldermesh/ (plan.json, runs/<runId>/state.json, events.jsonl, workers/*.log, *.result.json, backups/).',
  '- One active run per root (lock in .foldermesh/runtime/run.lock).',
  '- Each worker owns exactly ONE folder: cross-folder writes are rejected and reported as violations.',
  '- Workers exit automatically when their folder is written (auto-close) — no manual cleanup, no lingering processes.',
  '- Failure handling: failed folders keep their error; retried up to maxAttempts; dependents of a failed folder become "blocked". Re-run only them: fm_run { root, only: ["folder"] }.',
  '- fm_health shows provider/model status, limiter state and model cooldowns (secrets are never printed).',
].join('\n');

const TOOLS = [
  {
    name: 'fm_plan',
    description: 'foldermesh step 1/4 — turn a project goal + folder list into a per-folder plan (task graph with role, dependsOn, priority). Use FIRST for any multi-folder project. folders can be strings or objects; omit to auto-discover existing folders or let the LLM suggest them. Cycles are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'absolute path of the project root directory' },
        goal: { type: 'string', description: 'what the project is (1-3 lines) — used for folder briefs' },
        folders: { type: 'array', description: 'folder paths relative to root (e.g. ["src/api","docs"]) or objects {folder, brief, dependsOn, role, priority, maxFiles}. Omit to auto-detect.', items: {} },
        dependsOn: { type: 'object', description: 'optional map { "tests": ["src/api"], "src/ui": ["src/api"] } of folder dependencies', additionalProperties: true },
        contract: { type: 'string', description: 'optional shared interface contract every folder must follow (exports, signatures, CLI commands, paths).' },
        mode: { type: 'string', enum: ['auto', 'llm', 'heuristic'], description: 'auto (default): LLM briefs when a provider is configured, else heuristic; llm: require LLM; heuristic: no LLM calls' },
        model: { type: 'string', description: 'optional model override for brief generation' },
        maxFolders: { type: 'integer', description: 'cap on number of folders (default 24, max 64)' },
      },
      required: ['root'],
    },
  },
  {
    name: 'fm_run',
    description: 'foldermesh step 2/4 — launch planned folders IN PARALLEL respecting the dependency graph: one worker process per folder, each writes only its own folder and exits when done (auto-close). Retries failed workers with backoff, enforces a shared LLM rate limiter, detects stalls. Call fm_wait next.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'project root (must have a plan from fm_plan)' },
        worker: { type: 'string', enum: ['api', 'mock'], description: 'worker engine: api = real LLM folder writer (default); mock = deterministic offline worker' },
        parallel: { type: 'integer', description: 'max workers running at once (default = all planned folders, max 64)' },
        model: { type: 'string', description: 'optional model override for api workers' },
        timeoutMs: { type: 'integer', description: 'per-worker attempt timeout in ms (default 180000)' },
        only: { type: 'array', items: { type: 'string' }, description: 'optional subset of folders to (re)run, e.g. failed ones' },
        delayMs: { type: 'integer', description: 'mock worker artificial delay (tests only)' },
        spec: { type: 'string', description: 'optional extra project spec text passed into every worker prompt' },
        contract: { type: 'string', description: 'optional shared interface contract (overrides the plan contract)' },
        feedback: { type: 'string', description: 'optional review/verification feedback injected into every worker prompt' },
        maxFiles: { type: 'integer', description: 'max files a worker may write (default 8, max 24)' },
        maxAttempts: { type: 'integer', description: 'attempts per worker before it is marked failed (default 2 for api, 1 for mock, max 5)' },
        stallMs: { type: 'integer', description: 'kill a worker that emits no heartbeat/stdout for this many ms (0 = off, default 0)' },
        maxTokensTotal: { type: 'integer', description: 'completion-token budget per worker across continuation rounds (default 60000)' },
        failFast: { type: 'boolean', description: 'reserved: stop scheduling new work after a failure (default false — dependents are blocked)' },
        rateMax: { type: 'integer', description: 'shared max concurrent LLM calls across all workers (default 8)' },
        rateIntervalMs: { type: 'integer', description: 'minimum gap between LLM request starts (default 120ms)' },
      },
      required: ['root'],
    },
  },
  {
    name: 'fm_wait',
    description: 'foldermesh step 3/4 — wait until every worker of the run has exited (or timeout) and collect per-folder status, files, bytes, wall time, counts and metrics (tokens, cost, speedup). Use right after fm_run.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'project root' },
        runId: { type: 'string', description: 'optional run id (default: latest run)' },
        timeoutMs: { type: 'integer', description: 'max wait in ms (default 600000)' },
      },
      required: ['root'],
    },
  },
  {
    name: 'fm_status',
    description: 'foldermesh — live snapshot of the current/latest run: workers running/done/failed/blocked, attempts, pids, elapsed ms, files per folder, metrics.',
    inputSchema: { type: 'object', properties: { root: { type: 'string' }, runId: { type: 'string' } }, required: ['root'] },
  },
  {
    name: 'fm_verify',
    description: 'foldermesh step 4/4 — verification gates: (1) coverage, (2) ownership, (3) files on disk, (4) language-aware syntax (JS/JSON/Python/Rust/Shell), (5) relative references (require + ESM import/export + dynamic import + Python), (6) secrets scan, (7) quality warnings, (8) optional testCommand. Returns passed + gates + issues.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        runId: { type: 'string' },
        testCommand: { type: 'string', description: 'optional shell command to run inside root as a tests gate (e.g. "npm test")' },
        testTimeoutMs: { type: 'integer', description: 'timeout for testCommand (default 180000)' },
      },
      required: ['root'],
    },
  },
  {
    name: 'fm_fix',
    description: 'foldermesh AUTO-HEAL — after fm_verify fails: re-verify, attribute every issue to its folder, re-run ONLY those folders with the verification feedback injected into the worker prompt, wait, re-verify. Repeat up to maxRounds. Call this instead of manually re-running folders.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        runId: { type: 'string', description: 'run to fix (default: latest)' },
        maxRounds: { type: 'integer', description: 'heal rounds (default 2, max 5)' },
        worker: { type: 'string', enum: ['api', 'mock'] },
        timeoutMs: { type: 'integer', description: 'per-worker timeout per heal round (default 150000)' },
        waitMs: { type: 'integer', description: 'max wait per heal round (default 300000)' },
      },
      required: ['root'],
    },
  },
  {
    name: 'fm_cancel',
    description: 'foldermesh — cancel/kill an active run (worker process trees are terminated and marked cancelled; the run lock is released).',
    inputSchema: { type: 'object', properties: { root: { type: 'string' }, runId: { type: 'string' } }, required: ['root'] },
  },
  {
    name: 'fm_health',
    description: 'foldermesh — health: AI provider detected (never prints the key), worker/validator scripts, node version, limiter state, model cooldowns, plus plan/last run for the optional root.',
    inputSchema: { type: 'object', properties: { root: { type: 'string' } } },
  },
  {
    name: 'fm_report',
    description: 'foldermesh — run report: metrics (wallMs, speedup, tokens, cost, retries), per-worker attempts/status/errors, event timeline. Pass list:true to list recent runs.',
    inputSchema: { type: 'object', properties: { root: { type: 'string' }, runId: { type: 'string' }, list: { type: 'boolean' } }, required: ['root'] },
  },
  {
    name: 'fm_recover',
    description: 'foldermesh — resume a crashed or interrupted run: re-queue workers left running/queued and continue the run from disk state. Call when a run never finished (server restart, killed process).',
    inputSchema: { type: 'object', properties: { root: { type: 'string' }, runId: { type: 'string' } }, required: ['root'] },
  },
  {
    name: 'fm_doctor',
    description: 'foldermesh — diagnose the environment for a root: node version, provider/model config, language checkers, plan/run/lock/limiter state, recent server errors, writability. Use when something fails.',
    inputSchema: { type: 'object', properties: { root: { type: 'string' } } },
  },
  {
    name: 'fm_guide',
    description: 'foldermesh — the always-on usage contract (when and how to use the parallel folder workers). Read this once if unsure.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function json(obj) { return { text: JSON.stringify(obj, null, 2), isError: false }; }
function requireRoot(args, name) {
  if (!args || typeof args.root !== 'string' || !args.root.trim()) throw new Error(`${name}: "root" (absolute project directory) is required`);
  return path.resolve(args.root);
}

function health(root) { return DIAG.health(root); }
function doctor(root) { return DIAG.doctor(root); }

/** fm_fix — auto-heal loop: verify → attribute issues to folders → re-run only those with feedback → verify again. */
async function fixRun(args = {}) {
  const root = requireRoot(args, 'fm_fix');
  const maxRounds = U.clampInt(args.maxRounds, 1, 5, 2);
  const worker = args.worker === 'mock' ? 'mock' : 'api';
  const log = [];
  let runId = args.runId;
  let rounds = 0;
  let v = null;
  for (;;) {
    v = verifyRun({ root, runId });
    if (v.passed) return json({ passed: true, rounds, runId: v.runId, verify: v, log });
    if (rounds >= maxRounds) return json({ passed: false, rounds, runId: v.runId, verify: v, log, note: 'maxRounds reached; issues remain' });
    const plan = PL.loadPlan(root);
    const planned = plan ? plan.folders.map((f) => f.folder).sort((a, b) => b.length - a.length) : [];
    const failed = new Set();
    for (const d of (v.issueDetails || [])) {
      const cov = /^coverage: folder "([^"]+)"/.exec(d.message);
      if (cov) { failed.add(cov[1]); continue; }
      if (d.path) { const p = String(d.path).replace(/\\/g, '/'); const fol = planned.find((pf) => p === pf || p.startsWith(pf + '/')); if (fol) failed.add(fol); continue; }
      const m = /^[a-z-]+(?:\([a-z]+\))?:\s*([^\s:]+)/.exec(d.message);
      if (m) { const p = m[1].replace(/\\/g, '/'); const fol = planned.find((pf) => p === pf || p.startsWith(pf + '/')); if (fol) failed.add(fol); }
    }
    const st = U.readJson(path.join(root, '.foldermesh', 'runs', v.runId, 'state.json'), null);
    if (st && Array.isArray(st.workers)) for (const w of st.workers) if (['failed', 'timeout', 'cancelled', 'blocked'].includes(w.status)) failed.add(w.folder);
    if (!failed.size) return json({ passed: false, rounds, runId: v.runId, verify: v, log, note: 'could not attribute issues to a folder' });
    const folders = [...failed];
    log.push({ round: rounds + 1, redo: folders, issues: v.issues.slice(0, 10) });
    const snap = runner.startRun({
      root, worker, parallel: Math.min(folders.length, 8),
      timeoutMs: U.clampInt(args.timeoutMs, 5000, 1800000, 150000),
      only: folders,
      feedback: 'Fix these verification issues from the previous attempt:\n' + v.issues.join('\n'),
    });
    const res = await runner.waitRun(root, snap.runId, U.clampInt(args.waitMs || 300000, 1000, 1800000));
    runId = snap.runId;
    rounds++;
    if (!res || res.status !== 'finished') { log.push({ round: rounds, note: 'heal run not finished (timeout) — re-verifying what exists' }); }
  }
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'fm_guide': return { text: GUIDE, isError: false };
    case 'fm_health': return json(health(args.root));
    case 'fm_doctor': return json(doctor(args.root));
    case 'fm_plan': {
      const root = requireRoot(args, 'fm_plan');
      const plan = await PL.buildPlan({ root, goal: args.goal, folders: args.folders, mode: args.mode, model: args.model, maxFolders: args.maxFolders, contract: args.contract, dependsOn: args.dependsOn });
      return json({ ...plan, next: 'call fm_run { root, worker? } to start one parallel worker per folder' });
    }
    case 'fm_run': {
      const root = requireRoot(args, 'fm_run');
      const snap = runner.startRun({
        root, parallel: args.parallel, worker: args.worker, model: args.model, timeoutMs: args.timeoutMs, only: args.only,
        delayMs: args.delayMs, spec: args.spec, contract: args.contract, feedback: args.feedback, maxFiles: args.maxFiles,
        maxAttempts: args.maxAttempts, stallMs: args.stallMs, maxTokensTotal: args.maxTokensTotal, failFast: args.failFast,
        rateMax: args.rateMax, rateIntervalMs: args.rateIntervalMs,
      });
      return json({ ...snap, note: `started ${snap.total} workers; call fm_wait { root, runId: "${snap.runId}" } next` });
    }
    case 'fm_wait': {
      const root = requireRoot(args, 'fm_wait');
      const res = await runner.waitRun(root, args.runId, args.timeoutMs || 600000);
      const collected = runner.collectRun(root, res.runId);
      return json({ ...collected, timedOut: !!res.timedOut, next: res.timedOut ? 'still running — call fm_wait again' : 'call fm_verify { root }' });
    }
    case 'fm_status': return json(runner.status(requireRoot(args, 'fm_status'), args.runId));
    case 'fm_verify': {
      const v = verifyRun({ root: requireRoot(args, 'fm_verify'), runId: args.runId, testCommand: args.testCommand, testTimeoutMs: args.testTimeoutMs });
      return json({ ...v, next: v.passed ? 'PASS — run complete; continue project wiring/tests' : 'FAIL — fix issues then fm_run { root, only: [failed folders] }' });
    }
    case 'fm_cancel': return json(runner.cancelRun(requireRoot(args, 'fm_cancel'), args.runId));
    case 'fm_fix': return await fixRun(args);
    case 'fm_report': {
      const root = requireRoot(args, 'fm_report');
      if (args.list) return json({ root, runs: runner.listRuns(root, U.clampInt(args.limit, 1, 100, 20)) });
      return json(runner.report(root, args.runId));
    }
    case 'fm_recover': return json(runner.recoverRun(requireRoot(args, 'fm_recover'), args.runId));
    default: return { text: JSON.stringify({ error: `unknown tool: ${name}` }), isError: true };
  }
}

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

function handle(msg) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  const reply = (result) => { if (!isNotification) send({ jsonrpc: '2.0', id, result }); };
  const fail = (code, message) => { if (!isNotification) send({ jsonrpc: '2.0', id, error: { code, message } }); };
  if (!method) { if (!isNotification) fail(-32600, 'invalid request'); return; }
  if (method === 'initialize') {
    const pv = (params && params.protocolVersion) || '2024-11-05';
    reply({ protocolVersion: pv, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'foldermesh', version: VERSION }, instructions: GUIDE });
    return;
  }
  if (method.startsWith('notifications/')) return;
  if (method === 'ping') { reply({}); return; }
  if (method === 'tools/list') { reply({ tools: TOOLS }); return; }
  if (method === 'resources/list') { reply({ resources: [] }); return; }
  if (method === 'prompts/list') { reply({ prompts: [] }); return; }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    Promise.resolve()
      .then(() => callTool(name, args))
      .then((r) => reply({ content: [{ type: 'text', text: r.text }], isError: !!r.isError }))
      .catch((e) => reply({ content: [{ type: 'text', text: JSON.stringify({ error: String(e && e.message ? e.message : e) }) }], isError: true }))
      .catch(() => {});
    return;
  }
  fail(-32601, `method not found: ${method}`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    try { handle(msg); } catch (e) { if (msg && msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e.message || e) } }); }
  }
});
process.stdin.on('end', () => { /* keep alive briefly for pending waiters */ });
setInterval(() => { if (runner.active.size === 0) { /* idle heartbeat */ } }, 30000).unref();

module.exports = { VERSION, TOOLS, callTool, health, doctor };
