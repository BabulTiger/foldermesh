'use strict';
/**
 * foldermesh/server.cjs — MCP (stdio) server exposing the parallel folder-worker engine.
 * Tools: fm_plan, fm_run, fm_wait, fm_status, fm_verify, fm_cancel, fm_health, fm_guide
 * Protocol: JSON-RPC 2.0 over stdin/stdout, one JSON object per line (MCP stdio transport).
 */
const path = require('path');
const fs = require('fs');
const U = require('./util.cjs');
const llm = require('./llm.cjs');
const PL = require('./planner.cjs');
const runner = require('./runner.cjs');
const { verifyRun } = require('./verify.cjs');
const { generateBulk, ALL_LANGS } = require('./bulk.cjs');
const os = require('os');

// Crash-safety: never die silently; log and keep serving.
function logErr(kind, err) {
  try {
    const line = `[${new Date().toISOString()}] ${kind}: ${err && err.stack ? err.stack : String(err)}\n`;
    fs.mkdirSync(path.join(os.homedir(), '.foldermesh'), { recursive: true });
    fs.appendFileSync(path.join(os.homedir(), '.foldermesh', 'server-error.log'), line);
  } catch {}
}
process.on('uncaughtException', (e) => logErr('uncaughtException', e));
process.on('unhandledRejection', (e) => logErr('unhandledRejection', e));

const VERSION = '1.1.0';
const GUIDE = [
  'foldermesh — parallel folder workers, ALWAYS-ON for multi-folder coding.',
  '',
  'WHEN TO USE (mandatory): any project/task that touches 2 or more folders, or any new project scaffold, or any folder with several files to generate. Do NOT write multiple folders one-by-one yourself and do NOT launch chat subagents for it — foldermesh gives every folder its own worker in parallel, inside this same session, and each worker closes itself (process exits) as soon as its folder is done.',
  '',
  'CALL ORDER (one pass):',
  '1) fm_plan   { root, goal, folders? }         — folders: ["src/api","src/ui","tests"] or omitted (auto-discover / LLM suggests). Creates .foldermesh/plan.json with one brief per folder.',
  '2) fm_run    { root, worker?, parallel? }     — spawns ONE worker per folder, all at once (default: all folders in parallel). worker="api" for real LLM writers (default), "mock" for offline tests.',
  '3) fm_wait   { root, timeoutMs? }             — blocks until every worker has exited (auto-close) and returns per-folder results + file list.',
  '4) fm_verify { root }                         — gates: whole-project folder coverage, ownership, files on disk, language-aware syntax (JS node --check, JSON parse, Python py_compile, Rust rustc --emit=metadata, shell bash -n) and relative references (missing require/import). PASS = safe to continue.',
  '5) fm_fix    { root, maxRounds? }             — AUTO-HEAL: re-verify, find failed folders from the issues, re-run ONLY those workers with the verification feedback injected into their prompt, then re-verify. Loops up to maxRounds (default 2).',
  '6) fm_bulk   { outDir, languages?, limit? }   — SCALE: deterministic spec-driven codegen (770 resources x 12 ops x 12 languages ≈ 1.2M lines) with ONE child process per language, all in parallel. Runs in seconds; prints {wallMs, lines, linesPerSecond, perLanguage}. Use this whenever the task asks for 100k+ lines of real code.',
  'WORKERS (v1.1): replies that hit the token limit are CONTINUED in follow-up rounds (no more truncated files); every worker sees the list of existing project files + the shared contract; broken JS/JSON/Python/Rust files are rejected before writing.',
  '',
  'NOTES:',
  '- root = absolute project directory. Everything is stored under <root>/.foldermesh/ (plan.json, runs/<runId>/state.json, workers/*.log, *.result.json).',
  '- Each worker owns exactly ONE folder: cross-folder writes are rejected and reported as violations.',
  '- Workers exit automatically when their folder is written (auto-close) — no manual cleanup, no lingering processes.',
  '- Failure handling: failed folders keep their error in the fm_wait/fm_status output. Re-run only them: fm_run { root, only: ["folder"] } (uses the same plan).',
  '- fm_health shows provider/model status (uses NVIDIA_API_KEY / OPENROUTER_API_KEY / OPENAI_API_KEY / FM_API_KEY, or FM_API_BASE custom).',
  '- fm_cancel stops a running job.',
  '- After fm_verify passes, continue normal work (tests, wiring, git). If the task later reveals a new folder, plan-run-wait it the same way.',
].join('\n');

const TOOLS = [
  {
    name: 'fm_plan',
    description: 'foldermesh step 1/4 — turn a project goal + folder list into a per-folder plan (one worker brief per folder). Use FIRST for any multi-folder project. folders can be explicit strings/objects; omit to auto-discover existing folders or let the LLM suggest them.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'absolute path of the project root directory' },
        goal: { type: 'string', description: 'what the project is (1-3 lines) — used for folder briefs' },
        folders: { type: 'array', description: 'folder paths relative to root (e.g. ["src/api","docs"]) or objects {folder, brief}. Omit to auto-detect.', items: {} },
        contract: { type: 'string', description: 'optional shared interface contract every folder must follow (exports, signatures, CLI commands, paths). Pass this whenever folders must interoperate.' },
        mode: { type: 'string', enum: ['auto', 'llm', 'heuristic'], description: 'auto (default): LLM briefs when a provider is configured, else heuristic; llm: require LLM; heuristic: no LLM calls' },
        model: { type: 'string', description: 'optional model override for brief generation' },
        maxFolders: { type: 'integer', description: 'cap on number of folders (default 24)' },
      },
      required: ['root'],
    },
  },
  {
    name: 'fm_run',
    description: 'foldermesh step 2/4 — launch ALL planned folders IN PARALLEL immediately: one worker process per folder, each writes only its own folder and exits the moment it is done (auto-close). No chat subagents needed. Call fm_wait next.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'project root (must have a plan from fm_plan)' },
        worker: { type: 'string', enum: ['api', 'mock'], description: 'worker engine: api = real LLM folder writer (default); mock = deterministic offline worker' },
        parallel: { type: 'integer', description: 'max workers running at once (default = all planned folders)' },
        model: { type: 'string', description: 'optional model override for api workers' },
        timeoutMs: { type: 'integer', description: 'per-worker timeout in ms (default 180000)' },
        only: { type: 'array', items: { type: 'string' }, description: 'optional subset of folders to (re)run, e.g. failed ones' },
        delayMs: { type: 'integer', description: 'mock worker artificial delay (tests only)' },
        spec: { type: 'string', description: 'optional extra project spec text passed into every worker prompt' },
        contract: { type: 'string', description: 'optional shared interface contract (overrides the plan contract) passed into every worker prompt' },
        maxFiles: { type: 'integer', description: 'max files a worker may write (default 8)' },
      },
      required: ['root'],
    },
  },
  {
    name: 'fm_wait',
    description: 'foldermesh step 3/4 — wait until every worker of the run has exited (or timeout) and collect the result: per-folder status, files, bytes, wall time, counts. Use right after fm_run.',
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
    description: 'foldermesh — live snapshot of the current/latest run: workers running/done/failed, pids, elapsed ms, files count per folder.',
    inputSchema: { type: 'object', properties: { root: { type: 'string' }, runId: { type: 'string' } }, required: ['root'] },
  },
  {
    name: 'fm_verify',
    description: 'foldermesh step 4/4 — verification gates on a finished run: (1) folder coverage (every planned folder done with ≥1 file), (2) ownership (no cross-folder writes), (3) files on disk non-empty, (4) syntax check (node --check for JS, JSON.parse for JSON). Returns passed + gates + issues.',
    inputSchema: { type: 'object', properties: { root: { type: 'string' }, runId: { type: 'string' } }, required: ['root'] },
  },
  {
    name: 'fm_cancel',
    description: 'foldermesh — cancel/kill an active run (workers are terminated and marked cancelled).',
    inputSchema: { type: 'object', properties: { root: { type: 'string' }, runId: { type: 'string' } }, required: ['root'] },
  },
  {
    name: 'fm_health',
    description: 'foldermesh — health: AI provider detected (name/model/key present, never prints the key), worker script exists, node version, version, plus the current plan/last run for the optional root.',
    inputSchema: { type: 'object', properties: { root: { type: 'string' } } },
  },
  {
    name: 'fm_fix',
    description: 'foldermesh AUTO-HEAL — after fm_verify fails: re-verify, attribute every issue to its folder, re-run ONLY those folders with the verification feedback injected into the worker prompt (api workers), wait, re-verify. Repeat up to maxRounds. Call this instead of manually re-running folders.',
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
    name: 'fm_bulk',
    description: 'foldermesh SCALE-CODEGEN — write hundreds of thousands / millions of lines of REAL spec-driven code in one call: generates 12 client SDKs (JS, TS, Python, Go, Java, C#, PHP, Ruby, Rust, Kotlin, Swift, Dart) for 770 resources x 12 operations (9,240 endpoints) with one child process per language in parallel. Use whenever the task asks for large-scale code generation (100k+ lines), multi-language SDKs, or "1M lines fast".',
    inputSchema: {
      type: 'object',
      properties: {
        outDir: { type: 'string', description: 'output project directory (sdk/<lang>/** and spec/openapi.json are written here)' },
        languages: { type: 'array', items: { type: 'string' }, description: 'subset of languages (default: all 12)' },
        limit: { type: 'integer', description: 'limit number of resources (default 0 = all 770; use e.g. 5 for a quick test)' },
      },
      required: ['outDir'],
    },
  },
  {
    name: 'fm_guide',
    description: 'foldermesh — the always-on usage contract (when and how to use the parallel folder workers). Read this once if unsure.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function health(root) {
  const cfg = llm.detectConfig();
  const out = {
    ok: true, name: 'foldermesh', version: VERSION, node: process.version,
    provider: cfg ? { configured: !!(cfg.apiKey || cfg.provider === 'custom'), provider: cfg.provider, model: cfg.model, fallbacks: cfg.fallbacks, keyPresent: !!cfg.apiKey, keyEnv: cfg.keyEnv || (process.env.FM_API_KEY ? 'FM_API_KEY' : null) } : { configured: false, hint: 'set NVIDIA_API_KEY or FM_API_KEY (or FM_API_BASE)' },
    workerScript: { path: path.join(__dirname, 'worker.cjs'), exists: fs.existsSync(path.join(__dirname, 'worker.cjs')) },
    usage: 'fm_plan → fm_run → fm_wait → fm_verify',
  };
  if (root) {
    const r = path.resolve(String(root));
    const plan = PL.loadPlan(r);
    const latest = U.readJson(path.join(r, '.foldermesh', 'latest-run.json'), null);
    out.root = r;
    out.planFolders = plan ? plan.folders.map((f) => f.folder) : null;
    out.latestRun = latest ? latest.runId : null;
  }
  return out;
}

/** fm_fix — auto-heal loop: verify → attribute issues to folders → re-run only those with feedback → verify again. */
async function fixRun(args = {}) {
  const root = path.resolve(String(args.root || process.cwd()));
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
    for (const issue of v.issues) {
      const cov = /^coverage: folder "([^"]+)"/.exec(issue);
      if (cov) { failed.add(cov[1]); continue; }
      const m = /^[a-z-]+(?:\([a-z]+\))?:\s*([^\s:]+)/.exec(issue);
      if (m) {
        const p = m[1].replace(/\\/g, '/');
        const fol = planned.find((pf) => p === pf || p.startsWith(pf + '/'));
        if (fol) failed.add(fol);
      }
    }
    const st = U.readJson(path.join(root, '.foldermesh', 'runs', v.runId, 'state.json'), null);
    if (st && Array.isArray(st.workers)) for (const w of st.workers) if (['failed', 'timeout', 'cancelled'].includes(w.status)) failed.add(w.folder);
    if (!failed.size) return json({ passed: false, rounds, runId: v.runId, verify: v, log, note: 'could not attribute issues to a folder' });
    const folders = [...failed];
    log.push({ round: rounds + 1, redo: folders, issues: v.issues.slice(0, 10) });
    const snap = runner.startRun({
      root, worker, parallel: Math.min(folders.length, 8),
      timeoutMs: U.clampInt(args.timeoutMs, 5000, 600000, 150000),
      only: folders,
      feedback: 'Fix these verification issues from the previous attempt:\n' + v.issues.join('\n'),
    });
    const res = await runner.waitRun(root, snap.runId, U.clampInt(args.waitMs || 300000, 1000, 900000));
    runId = snap.runId;
    rounds++;
    if (!res || res.status !== 'finished') { log.push({ round: rounds, note: 'heal run not finished (timeout) — re-verifying what exists' }); }
  }
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'fm_guide': return { text: GUIDE, isError: false };
    case 'fm_health': return json(health(args.root));
    case 'fm_plan': {
      const plan = await PL.buildPlan({ root: args.root, goal: args.goal, folders: args.folders, mode: args.mode, model: args.model, maxFolders: args.maxFolders, contract: args.contract });
      return json({ ...plan, next: 'call fm_run { root, worker? } to start one parallel worker per folder' });
    }
    case 'fm_run': {
      const snap = runner.startRun({ root: args.root, parallel: args.parallel, worker: args.worker, model: args.model, timeoutMs: args.timeoutMs, only: args.only, delayMs: args.delayMs, spec: args.spec, contract: args.contract, maxFiles: args.maxFiles });
      return json({ ...snap, note: `started ${snap.total} workers; call fm_wait { root, runId: "${snap.runId}" } next` });
    }
    case 'fm_wait': {
      const res = await runner.waitRun(args.root, args.runId, args.timeoutMs || 600000);
      const collected = runner.collectRun(args.root, res.runId);
      return json({ ...collected, timedOut: !!res.timedOut, next: res.timedOut ? 'still running — call fm_wait again' : 'call fm_verify { root }' });
    }
    case 'fm_status': return json(runner.status(args.root, args.runId));
    case 'fm_verify': {
      const v = verifyRun({ root: args.root, runId: args.runId });
      return json({ ...v, next: v.passed ? 'PASS — run complete; continue project wiring/tests' : 'FAIL — fix issues then fm_run { root, only: [failed folders] }' });
    }
    case 'fm_cancel': return json(runner.cancelRun(args.root, args.runId));
    case 'fm_bulk': {
      const out = await generateBulk({ outDir: args.outDir, languages: args.languages, limit: args.limit });
      return json(out);
    }
    case 'fm_fix': return await fixRun(args);
    default: return { text: JSON.stringify({ error: `unknown tool: ${name}` }), isError: true };
  }
}

function json(obj) { return { text: JSON.stringify(obj, null, 2), isError: false }; }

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
  if (method.startsWith('notifications/')) return; // initialized, cancelled, etc.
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
// keep process alive while any run is active
setInterval(() => { if (runner.active.size === 0) { /* idle heartbeat */ } }, 30000).unref();
