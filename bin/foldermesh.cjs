#!/usr/bin/env node
'use strict';
/** foldermesh CLI — same engine as the MCP tools, handy for terminals and scripts. */
const path = require('path');
const PL = require('../src/planner.cjs');
const runner = require('../src/runner.cjs');
const { verifyRun } = require('../src/verify.cjs');
const llm = require('../src/llm.cjs');

function arg(flag, dflt) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : dflt;
}
function has(flag) { return process.argv.includes(flag); }

async function main() {
  const cmd = process.argv[2] || 'help';
  if (cmd === 'serve' || cmd === 'mcp') { require('../src/server.cjs'); return; }
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(`foldermesh — parallel folder workers (MCP server + CLI)

  foldermesh serve                         start the MCP stdio server (same as "node src/server.cjs")
  foldermesh plan <root> --goal "..." [--folders "src,docs,tests"] [--mode auto|llm|heuristic]
  foldermesh run <root> [--worker api|mock] [--parallel N] [--timeout 180000] [--only "a,b"]
  foldermesh wait <root> [--run <runId>] [--timeout 600000]
  foldermesh status <root> [--run <runId>]
  foldermesh verify <root> [--run <runId>] [--test "<cmd>"]
  foldermesh report <root> [--run <runId>] [--list]
  foldermesh recover <root> [--run <runId>] [--wait]
  foldermesh doctor [root]
  foldermesh health
  foldermesh demo [dir]                    offline mock demo (6 folders, proves parallel + auto-close)

Env: FM_MODEL, FM_FALLBACK_MODELS, FM_API_BASE, FM_API_KEY, FM_TIMEOUT_MS, FM_MAX_TOKENS
Provider keys auto-detected: NVIDIA_API_KEY, OPENROUTER_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY`);
    return;
  }
  if (cmd === 'health') {
    const cfg = llm.detectConfig();
    console.log(JSON.stringify({ ok: true, node: process.version, provider: cfg ? { provider: cfg.provider, model: cfg.model, fallbacks: cfg.fallbacks, keyPresent: !!cfg.apiKey, keyEnv: cfg.keyEnv || null } : null }, null, 2));
    return;
  }
  const root = process.argv[3] && !process.argv[3].startsWith('--') ? path.resolve(process.argv[3]) : process.cwd();
  if (cmd === 'plan') {
    const folders = arg('--folders') ? String(arg('--folders')).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const plan = await PL.buildPlan({ root, goal: arg('--goal', ''), folders, mode: arg('--mode', 'auto'), model: arg('--model'), contract: arg('--contract', undefined) });
    console.log(JSON.stringify({ planId: plan.planId, root: plan.root, source: plan.source, count: plan.count, folders: plan.folders }, null, 2));
    return;
  }
  if (cmd === 'run') {
    const only = arg('--only') ? String(arg('--only')).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const snap = runner.startRun({ root, worker: arg('--worker', 'api'), parallel: arg('--parallel') ? Number(arg('--parallel')) : undefined, timeoutMs: arg('--timeout') ? Number(arg('--timeout')) : undefined, only, model: arg('--model'), delayMs: arg('--delay') ? Number(arg('--delay')) : undefined, spec: arg('--spec'), contract: arg('--contract', undefined) });
    console.log(JSON.stringify({ runId: snap.runId, total: snap.total, parallel: snap.parallel, workerMode: snap.workerMode }, null, 2));
    if (has('--wait')) {
      const res = await runner.waitRun(root, snap.runId, arg('--wait-timeout') ? Number(arg('--wait-timeout')) : 900000);
      console.log(JSON.stringify(runner.collectRun(root, res.runId), null, 2));
      process.exitCode = res.ok ? 0 : 1;
    } else {
      process.exitCode = 0;
    }
    return;
  }
  if (cmd === 'wait') {
    const res = await runner.waitRun(root, arg('--run'), arg('--timeout') ? Number(arg('--timeout')) : 600000);
    console.log(JSON.stringify({ ...runner.collectRun(root, res.runId), timedOut: !!res.timedOut }, null, 2));
    process.exitCode = res.ok ? 0 : 1;
    return;
  }
  if (cmd === 'status') { console.log(JSON.stringify(runner.status(root, arg('--run')), null, 2)); return; }
  if (cmd === 'verify') {
    const v = verifyRun({ root, runId: arg('--run'), testCommand: arg('--test') });
    console.log(JSON.stringify(v, null, 2));
    process.exitCode = v.passed ? 0 : 1;
    return;
  }
  if (cmd === 'report') {
    if (has('--list')) { console.log(JSON.stringify(runner.listRuns(root, 20), null, 2)); return; }
    console.log(JSON.stringify(runner.report(root, arg('--run')), null, 2));
    return;
  }
  if (cmd === 'recover') {
    const r = runner.recoverRun(root, arg('--run'));
    if (has('--wait')) { const res = await runner.waitRun(root, r.runId, 900000); console.log(JSON.stringify({ recovered: r.recovered, requeued: r.requeued, ...runner.collectRun(root, res.runId) }, null, 2)); process.exitCode = res.ok ? 0 : 1; }
    else console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (cmd === 'doctor') {
    // doctor without requiring the server module side-effects: reuse server's doctor via lazy require
    const { doctor } = require('../src/doctor.cjs');
    console.log(JSON.stringify(doctor(process.argv[3] && !process.argv[3].startsWith('--') ? path.resolve(process.argv[3]) : undefined), null, 2));
    return;
  }
  if (cmd === 'demo') {
    const os = require('os'); const fs = require('fs');
    const dir = process.argv[3] && !process.argv[3].startsWith('--') ? path.resolve(process.argv[3]) : fs.mkdtempSync(path.join(os.tmpdir(), 'foldermesh-demo-'));
    const plan = await PL.buildPlan({ root: dir, goal: 'demo project with 6 folders', folders: ['src/api', 'src/ui', 'src/core', 'tests', 'docs', 'config'], mode: 'heuristic' });
    const snap = runner.startRun({ root: dir, worker: 'mock', delayMs: 400 });
    const res = await runner.waitRun(dir, snap.runId, 60000);
    const v = verifyRun({ root: dir, runId: res.runId });
    console.log(JSON.stringify({ root: dir, folders: plan.count, wallMs: res.wallMs, sumWorkerMs: res.workers.reduce((a, w) => a + w.elapsedMs, 0), parallelSpeedup: +(res.workers.reduce((a, w) => a + w.elapsedMs, 0) / Math.max(1, res.wallMs)).toFixed(2), allClosed: res.workers.every((w) => w.status === 'done' && w.exitCode === 0), verifyPassed: v.passed, files: runner.collectRun(dir, res.runId).totalFiles }, null, 2));
    process.exitCode = v.passed ? 0 : 1;
    return;
  }
  console.error('unknown command:', cmd);
  process.exitCode = 2;
}

main().catch((e) => { console.error(JSON.stringify({ error: String(e && e.message ? e.message : e) })); process.exitCode = 1; });
