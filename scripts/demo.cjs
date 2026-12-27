'use strict';
/** demo.cjs — offline parallel demo: 6 folders, mock workers with 400ms artificial work each.
 *  Proves the whole point: wall time ≈ one worker, NOT the sum; every worker auto-closes; verify PASS. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const PL = require('../src/planner.cjs');
const runner = require('../src/runner.cjs');
const { verifyRun } = require('../src/verify.cjs');

(async () => {
  const dir = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'foldermesh-demo-'));
  const folders = ['src/api', 'src/ui', 'src/core', 'tests', 'docs', 'config'];
  const plan = await PL.buildPlan({ root: dir, goal: 'demo project with 6 folders', folders, mode: 'heuristic' });
  const snap = runner.startRun({ root: dir, worker: 'mock', delayMs: 400 });
  const res = await runner.waitRun(dir, snap.runId, 60000);
  const v = verifyRun({ root: dir, runId: res.runId });
  const col = runner.collectRun(dir, res.runId);
  const sum = res.workers.reduce((a, w) => a + w.elapsedMs, 0);
  console.log(JSON.stringify({
    root: dir, folders: plan.count, workerMode: 'mock', delayPerWorkerMs: 400,
    wallMs: res.wallMs, sumWorkerMs: sum, parallelSpeedup: +(sum / Math.max(1, res.wallMs)).toFixed(2),
    allWorkersExitedZero: res.workers.every((w) => w.exitCode === 0 && w.status === 'done'),
    files: col.totalFiles, verifyPassed: v.passed,
  }, null, 2));
  process.exit(v.passed ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
