'use strict';
/**
 * demo-real.cjs [root] — REAL parallel LLM proof: plans N folders, runs ONE API worker per folder
 * at the same time, waits for auto-close, verifies, and prints a compact JSON proof.
 * Usage: node scripts/demo-real.cjs [root] [--folders "a,b,c"] [--goal "..."] [--spec "..."] [--parallel N]
 */
const fs = require('fs');
const path = require('path');
const PL = require('../src/planner.cjs');
const runner = require('../src/runner.cjs');
const { verifyRun } = require('../src/verify.cjs');
const llm = require('../src/llm.cjs');

function arg(flag, d) { const i = process.argv.indexOf(flag); return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : d; }

(async () => {
  const root = path.resolve(arg('--root', process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(__dirname, '..', 'examples', 'real-run')));
  const folders = String(arg('--folders', 'src/core,src/cli,tests,docs')).split(',').map((s) => s.trim()).filter(Boolean);
  const goal = arg('--goal', 'Zero-dependency Node.js key-value notes CLI (foldermesh real proof project)');
  const spec = arg('--spec', 'Node >=20, CommonJS. src/core: createStore(filePath) with put/get/list/del, JSON file persistence, clear errors. src/cli: CLI note.js with commands put <k> <v>, get <k>, list, del <k> requiring ../core/store. tests: node:test tests for the store. docs: README with usage. Keep each folder small (2-4 files).');
  const parallel = Number(arg('--parallel', folders.length));
  const contract = arg('--contract', [
    'Node >=20, CommonJS, zero dependencies.',
    'src/core/store.js exports: { createStore(filePath), StoreError }. createStore(filePath) returns an object with: put(key, value) -> void (validates non-empty string key/value, throws StoreError otherwise), get(key) -> value or null, del(key) -> boolean (true if removed), list() -> Array<[key, value]> sorted by key, clear() -> void. State persists as JSON at filePath.',
    'src/cli/note.js is a CLI (#!/usr/bin/env node) that requires("../core/store"), stores data at path.join(__dirname, "..", "..", "notes.json"), and supports: put <key> <value> (prints OK: key = value), get <key> (prints the value, or NOT FOUND), del <key> (prints DELETED or NOT FOUND), list (prints one "key = value" per line, or EMPTY). Prints Usage on unknown command and exits 1.',
    'tests/store.test.js imports ../src/core/store and tests the exact API above with node:test and node:assert/strict.',
    'docs/README.md and docs/USAGE.md document these exact commands.',
  ].join('\n'));
  const cfg = llm.detectConfig();
  if (!cfg || !cfg.apiKey) { console.error(JSON.stringify({ error: 'no AI provider configured' })); process.exit(2); }

  // optional: reuse existing plan when --keep-plan
  let plan;
  if (process.argv.includes('--keep-plan') && PL.loadPlan(root)) plan = PL.loadPlan(root);
  else plan = await PL.buildPlan({ root, goal, folders, mode: 'heuristic', contract });

  const snap = runner.startRun({ root, worker: 'api', parallel, timeoutMs: 240000, maxFiles: 4, spec, contract });
  const res = await runner.waitRun(root, snap.runId, 420000);
  const col = runner.collectRun(root, res.runId);
  const ver = verifyRun({ root, runId: res.runId });
  const sumWorkerMs = res.workers.reduce((a, w) => a + w.elapsedMs, 0);
  const proof = {
    root, provider: cfg.provider, model: res.workers.map((w) => w.model).filter(Boolean)[0] || cfg.model,
    folders: res.total, parallel: res.parallel, workerMode: res.workerMode,
    wallMs: res.wallMs, sumWorkerMs, parallelSpeedup: +(sumWorkerMs / Math.max(1, res.wallMs)).toFixed(2),
    counts: res.counts,
    allWorkersExited: res.workers.every((w) => w.exitCode === 0),
    files: col.files.map((f) => ({ path: f.path, bytes: f.bytes })),
    totalFiles: col.totalFiles, totalBytes: col.totalBytes,
    verify: { passed: ver.passed, gates: ver.gates, issues: ver.issues.slice(0, 8) },
    perFolder: col.folders.map((f) => ({ folder: f.folder, status: f.status, files: f.files, bytes: f.bytes, elapsedMs: f.elapsedMs })),
  };
  console.log(JSON.stringify(proof, null, 2));
  process.exit(ver.passed ? 0 : 1);
})().catch((e) => { console.error(JSON.stringify({ error: String(e && e.stack ? e.stack : e) })); process.exit(1); });
