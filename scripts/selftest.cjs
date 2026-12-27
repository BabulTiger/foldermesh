'use strict';
/**
 * foldermesh selftest — real proofs, not toy asserts:
 *   A. util guards (traversal rejection)
 *   B. planner (explicit + auto-discover + plan persistence)
 *   C. parallel run proof: 8 folders × mock worker (350ms each) → wall time ≈ one worker, NOT sum (speedup ≥ 3x)
 *   D. auto-close proof: every worker exited by itself (exitCode 0, state finished, no active children)
 *   E. verify gates PASS on good run; negative test: deleted file → verify FAILS
 *   F. partial re-run: only[] single folder
 *   G. timeout: worker killed at timeout → status "timeout"
 *   H. cancel: queued/running workers marked cancelled
 *   I. MCP stdio roundtrip (scripts/mcp-smoke.cjs: initialize → tools/list → fm_plan → fm_run → fm_wait → fm_verify)
 *   J. optional --full: real LLM worker smoke on 2 folders (needs configured provider)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const U = require('../src/util.cjs');
const PL = require('../src/planner.cjs');
const runner = require('../src/runner.cjs');
const { verifyRun } = require('../src/verify.cjs');
const llm = require('../src/llm.cjs');

let passed = 0, failed = 0; const failures = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { failed++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log(`  FAIL  ${name}${detail ? '  — ' + detail : ''}`); }
}
function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `foldermesh-${tag}-`)); }

(async () => {
  const t0 = Date.now();
  console.log('foldermesh selftest — node', process.version);

  /* A. util guards */
  console.log('\n[A] util guards');
  check('within: inside ok', U.within('C:/proj/src', 'C:/proj/src/a/b.js') === true);
  check('within: outside rejected', U.within('C:/proj/src', 'C:/proj/src2/a.js') === false);
  check('within: traversal rejected', U.within('C:/proj/src', 'C:/proj/src/../evil.js') === false);
  let threw = false; try { U.cleanFolderName('../etc'); } catch { threw = true; }
  check('cleanFolderName rejects ..', threw);
  threw = false; try { U.cleanRelPath('/abs/path.js'); } catch { threw = true; }
  check('cleanRelPath rejects absolute', threw);
  check('cleanFolderName normalizes ./ and trailing slash', U.cleanFolderName('./src/api/') === 'src/api');

  /* A2. output parser (tolerant to models omitting ===END===) */
  console.log('\n[A2] output parser');
  const { parseFileBlocks } = require('../src/parse.cjs');
  const p1 = parseFileBlocks('===FILE: a.js===\nconsole.log(1);\n===END===\n===FILE: README.md===\n# hi\n===END===');
  check('parser: 2 files with END markers', p1.length === 2 && p1[0].path === 'a.js' && p1[0].content.trim() === 'console.log(1);' && p1[1].path === 'README.md');
  const p2 = parseFileBlocks('===FILE: a.js===\nconsole.log(1);\n===FILE: README.md===\n# hi\n===END===');
  check('parser: tolerant — missing END between files', p2.length === 2 && p2[0].path === 'a.js' && p2[1].path === 'README.md' && !p2[0].content.includes('===FILE:') && p2[1].content.trim() === '# hi');
  const p3 = parseFileBlocks('===FILE: x.js===\n```js\nlet x = 1;\n```\n===END===');
  check('parser: strips wrapping code fence', p3.length === 1 && !p3[0].content.includes('```') && p3[0].content.includes('let x = 1;'));
  const p4 = parseFileBlocks('### FILE: docs.md\nhello');
  check('parser: heading fallback', p4.length === 1 && p4[0].path === 'docs.md');
  const p5 = parseFileBlocks('no markers at all');
  check('parser: no markers → empty', Array.isArray(p5) && p5.length === 0);

  /* B. planner */
  console.log('\n[B] planner');
  const rootB = tmp('plan');
  const planB = await PL.buildPlan({ root: rootB, goal: 'demo expenses app', folders: ['src/api', 'src/ui', { folder: 'tests', brief: 'vitest tests' }], mode: 'heuristic' });
  check('plan: 3 folders', planB.count === 3 && planB.folders.length === 3);
  check('plan: custom brief preserved', planB.folders.find((f) => f.folder === 'tests').brief === 'vitest tests');
  check('plan: heuristic brief generated', planB.folders[0].brief.includes('src/api') && planB.folders[0].brief.includes('demo expenses app'));
  check('plan: saved to .foldermesh/plan.json', !!PL.loadPlan(rootB) && PL.loadPlan(rootB).planId === planB.planId);
  // auto-discover
  fs.mkdirSync(path.join(rootB, 'services'), { recursive: true });
  const planDisc = await PL.buildPlan({ root: rootB, goal: 'x', mode: 'heuristic' });
  check('plan: auto-discovers existing dirs', planDisc.folders.some((f) => f.folder === 'services') && planDisc.source === 'discovered');

  /* C+D. parallel run proof + auto-close */
  console.log('\n[C+D] parallel run proof (8 folders × 350ms mock workers)');
  const rootC = tmp('parallel');
  const folders8 = ['src/api', 'src/ui', 'src/core', 'src/db', 'tests', 'docs', 'config', 'scripts'];
  await PL.buildPlan({ root: rootC, goal: 'parallel proof', folders: folders8, mode: 'heuristic' });
  const snapC = runner.startRun({ root: rootC, worker: 'mock', delayMs: 350 });
  check('run: 8 workers launched at once (parallel=8)', snapC.total === 8 && snapC.parallel === 8);
  const resC = await runner.waitRun(rootC, snapC.runId, 30000);
  const sumMs = resC.workers.reduce((a, w) => a + w.elapsedMs, 0);
  const speedup = sumMs / Math.max(1, resC.wallMs);
  check('parallel: all 8 done', resC.counts.done === 8 && resC.counts.failed === 0, `done=${resC.counts.done}/${resC.total}`);
  check('parallel: wall time close to one worker (speedup ≥ 3x)', speedup >= 3, `wall=${resC.wallMs}ms sum=${sumMs}ms speedup=${speedup.toFixed(2)}x`);
  check('auto-close: every worker exited 0 and state finished', resC.workers.every((w) => w.exitCode === 0) && resC.status === 'finished', `finishedAt=${resC.finishedAt}`);
  check('auto-close: no active children left in runner', !runner.active.get(snapC.runId) || runner.active.get(snapC.runId).children.size === 0);
  const colC = runner.collectRun(rootC, snapC.runId);
  check('collect: 8 folders × 3 files = 24 files', colC.totalFiles === 24, `files=${colC.totalFiles} bytes=${colC.totalBytes}`);
  check('collect: files exist on disk inside own folders', folders8.every((f) => fs.existsSync(path.join(rootC, f, 'index.js')) && fs.existsSync(path.join(rootC, f, 'README.md'))));
  check('on-disk state.json written', fs.existsSync(path.join(rootC, '.foldermesh', 'runs', snapC.runId, 'state.json')));
  check('plan folder statuses updated', PL.loadPlan(rootC).folders.every((f) => f.status === 'done'));

  /* E. verify gates */
  console.log('\n[E] verify gates');
  const vC = verifyRun({ root: rootC });
  check('verify: PASS on good run', vC.passed === true, JSON.stringify(vC.gates.syntax));
  check('verify: syntax checked mock JS files', vC.gates.syntax.checked >= 8, `checked=${vC.gates.syntax.checked}`);
  // negative test: break a file
  fs.writeFileSync(path.join(rootC, 'src/api/index.js'), 'function broken( { return ;', 'utf8');
  const vNeg = verifyRun({ root: rootC });
  check('verify: FAILS on broken JS (syntax gate)', vNeg.passed === false && vNeg.gates.syntax.passed === false && vNeg.issues.some((i) => i.startsWith('syntax:')));
  fs.writeFileSync(path.join(rootC, 'src/api/index.js'), "'use strict'; module.exports = { ok: true };\n", 'utf8');
  const vFixed = verifyRun({ root: rootC });
  check('verify: PASS again after fix', vFixed.passed === true);

  // v1.1 new gates: python syntax, rust syntax, missing relative reference
  fs.writeFileSync(path.join(rootC, 'docs', 'broken.py'), 'def broken(:\n    pass\n', 'utf8');
  const vPy = verifyRun({ root: rootC });
  check('verify v1.1: FAILS on broken Python (py_compile gate)', vPy.passed === false && vPy.issues.some((i) => i.startsWith('syntax: docs/broken.py')));
  fs.unlinkSync(path.join(rootC, 'docs', 'broken.py'));
  const hasRustc = spawnSync('rustc', ['--version'], { encoding: 'utf8', timeout: 15000 }).status === 0;
  if (hasRustc) {
    fs.writeFileSync(path.join(rootC, 'docs', 'broken.rs'), 'fn main() { let x = ; }\n', 'utf8');
    const vRs = verifyRun({ root: rootC });
    check('verify v1.1: FAILS on broken Rust (rustc gate)', vRs.gates.syntax.passed === false && vRs.issues.some((i) => i.startsWith('syntax: docs/broken.rs')));
    fs.unlinkSync(path.join(rootC, 'docs', 'broken.rs'));
  } else {
    console.log('  SKIP  verify v1.1: rust gate (rustc not installed on this machine)');
  }
  fs.writeFileSync(path.join(rootC, 'docs', 'refs.js'), "const x = require('./does-not-exist.js');\nmodule.exports = x;\n", 'utf8');
  const vRef = verifyRun({ root: rootC });
  check('verify v1.1: FAILS on missing relative require (reference gate)', vRef.passed === false && vRef.gates.references.passed === false && vRef.issues.some((i) => i.startsWith('missing-reference: docs/refs.js')));
  fs.unlinkSync(path.join(rootC, 'docs', 'refs.js'));
  const vClean = verifyRun({ root: rootC });
  check('verify v1.1: PASS again after removing bad files', vClean.passed === true);

  /* F. partial re-run */
  console.log('\n[F] partial re-run (only[])');
  const snapF = runner.startRun({ root: rootC, worker: 'mock', delayMs: 50, only: ['docs'] });
  const resF = await runner.waitRun(rootC, snapF.runId, 15000);
  check('only[]: single worker re-ran only "docs"', resF.total === 1 && resF.workers[0].folder === 'docs' && resF.counts.done === 1);

  /* G. timeout */
  console.log('\n[G] timeout kill');
  const rootG = tmp('timeout');
  await PL.buildPlan({ root: rootG, goal: 'timeout', folders: ['src/a'], mode: 'heuristic' });
  const snapG = runner.startRun({ root: rootG, worker: 'mock', delayMs: 5000, timeoutMs: 900 });
  const resG = await runner.waitRun(rootG, snapG.runId, 10000);
  check('timeout: slow worker killed at timeout → status timeout', resG.counts.timeout === 1 && resG.counts.done === 0, `wall=${resG.wallMs}ms`);
  const vG = verifyRun({ root: rootG });
  check('timeout: verify FAILS', vG.passed === false);

  /* H. cancel */
  console.log('\n[H] cancel');
  const rootH = tmp('cancel');
  await PL.buildPlan({ root: rootH, goal: 'cancel', folders: ['src/a', 'src/b', 'src/c', 'src/d'], mode: 'heuristic' });
  const snapH = runner.startRun({ root: rootH, worker: 'mock', delayMs: 5000, parallel: 2 });
  await U.sleep(250);
  runner.cancelRun(rootH, snapH.runId);
  const resH = await runner.waitRun(rootH, snapH.runId, 8000);
  check('cancel: all workers end cancelled', resH.counts.cancelled === 4 && resH.counts.done === 0, JSON.stringify(resH.counts));

  /* K. v2.0 parser (multiple formats) */
  console.log('\n[K] v2 parser (===FILE===, <file>, fenced path, dedupe, size guard)');
  const { parseFileBlocksDetailed } = require('../src/parse.cjs');
  const px = parseFileBlocksDetailed('===FILE: a.js===\nlet a=1;\n===END===\n<file path="sub/b.py">x = 1\n</file>');
  check('parser v2: ===FILE=== + <file> in one reply', px.entries.length === 2 && px.entries.some((e) => e.path === 'a.js' && e.content.includes('let a=1')) && px.entries.some((e) => e.path === 'sub/b.py' && e.content.includes('x = 1')));
  const pf = parseFileBlocksDetailed('```js path=src/c.js\nlet c=3;\n```\n```py title="d.py"\ny=2\n```');
  check('parser v2: fenced blocks with path= / title=', pf.entries.length === 2 && pf.entries.some((e) => e.path === 'src/c.js') && pf.entries.some((e) => e.path === 'd.py'));
  const pd = parseFileBlocksDetailed('===FILE: a.js===\nold\n===END===\n===FILE: a.js===\nnew\n===END===');
  check('parser v2: duplicate path keeps LAST version', pd.entries.length === 1 && pd.entries[0].content.includes('new') && pd.duplicates === 1);
  const pBig = parseFileBlocksDetailed('===FILE: big.js===\n' + 'x'.repeat(500) + '\n===END===', { maxBytes: 100 });
  check('parser v2: oversized file dropped with reason', pBig.entries.length === 0 && pBig.dropped.length === 1);

  /* L. dependency graph */
  console.log('\n[L] dependency graph (plan → run order → blocked → cycle)');
  const rootL = tmp('deps');
  const planL = await PL.buildPlan({ root: rootL, goal: 'dep proof', folders: ['src/core', 'src/api', 'tests'], mode: 'heuristic', dependsOn: { 'src/api': ['src/core'], tests: ['src/api'] } });
  check('deps: plan stores dependsOn + roles', planL.folders.find((f) => f.folder === 'src/api').dependsOn.includes('src/core') && planL.folders.find((f) => f.folder === 'tests').role === 'tester');
  const snapL = runner.startRun({ root: rootL, worker: 'mock', parallel: 3, delayMs: 200 });
  const resL = await runner.waitRun(rootL, snapL.runId, 30000);
  const wCore = resL.workers.find((w) => w.folder === 'src/core'), wApi = resL.workers.find((w) => w.folder === 'src/api'), wTests = resL.workers.find((w) => w.folder === 'tests');
  const stL = runner.active.get(snapL.runId) ? null : null;
  const stLDoc = JSON.parse(fs.readFileSync(path.join(rootL, '.foldermesh', 'runs', snapL.runId, 'state.json'), 'utf8'));
  const order = Object.fromEntries(stLDoc.workers.map((w) => [w.folder, { s: Date.parse(w.startedAt), e: Date.parse(w.endedAt) }]));
  check('deps: all 3 done in dependency order (core → api → tests)', resL.counts.done === 3 && order['src/api'].s >= order['src/core'].e && order['tests'].s >= order['src/api'].e, JSON.stringify(order));
  // blocked: upstream times out → dependent becomes blocked
  const rootLb = tmp('blocked');
  await PL.buildPlan({ root: rootLb, goal: 'blocked proof', folders: ['base', 'dependent'], mode: 'heuristic', dependsOn: { dependent: ['base'] } });
  const snapLb = runner.startRun({ root: rootLb, worker: 'mock', parallel: 2, delayMs: 4000, timeoutMs: 900, maxAttempts: 1 });
  const resLb = await runner.waitRun(rootLb, snapLb.runId, 20000);
  check('deps: failed upstream → dependent blocked', resLb.counts.timeout === 1 && resLb.counts.blocked === 1 && resLb.workers.find((w) => w.folder === 'dependent').status === 'blocked', JSON.stringify(resLb.counts));
  // cycle rejected
  let cycErr = '';
  try { await PL.buildPlan({ root: tmp('cycle'), goal: 'cycle', folders: ['a', 'b'], mode: 'heuristic', dependsOn: { a: ['b'], b: ['a'] } }); } catch (e) { cycErr = String(e.message || e); }
  check('deps: cycle rejected with clear error', /cycle/i.test(cycErr), cycErr.slice(0, 80));

  /* M. retries */
  console.log('\n[M] retries with backoff');
  const rootM = tmp('retry');
  await PL.buildPlan({ root: rootM, goal: 'retry', folders: ['slow'], mode: 'heuristic' });
  const snapM = runner.startRun({ root: rootM, worker: 'mock', delayMs: 3000, timeoutMs: 700, maxAttempts: 2 });
  const resM = await runner.waitRun(rootM, snapM.runId, 25000);
  check('retry: worker attempted maxAttempts times then timeout', resM.workers[0].attempts === 2 && resM.workers[0].status === 'timeout', `attempts=${resM.workers[0].attempts} status=${resM.workers[0].status}`);

  /* N. shared rate limiter */
  console.log('\n[N] shared cross-process rate limiter');
  const RL = require('../src/ratelimit.cjs');
  const rootN = tmp('limiter');
  const tN = Date.now();
  const slots = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => RL.acquire({ root: rootN, maxConcurrent: 2, minIntervalMs: 10, leaseMs: 5000, id: 's' + i })));
  const grantedNow = slots.filter((s) => s.ok && s.waitedMs < 120).length;
  check('limiter: 6 requests at once → only 2 granted immediately', grantedNow === 2, `immediate=${grantedNow} waitedTotal=${Date.now() - tN}ms`);
  // release one → a waiting slot proceeds
  const winner = slots.find((s) => s.waitedMs < 120);
  if (winner) winner.release();
  await U.sleep(350);
  const snapN = RL.snapshot(rootN);
  check('limiter: state persisted + cap visible', snapN.configured === true && snapN.configuredMax === 2 && snapN.totalRequests >= 2, JSON.stringify({ cap: snapN.cap, active: snapN.active, total: snapN.totalRequests }));
  for (const s of slots) { try { s.release(); } catch {} }
  const rl = RL.reportRateLimit(rootN, 200);
  const cooldown = RL.snapshot(rootN).cooldownMs;
  check('limiter: 429 → cap halves + cooldown set', rl && rl.cap === 1 && cooldown > 0 && cooldown <= 250, JSON.stringify(rl));
  const blocked = await RL.acquire({ root: rootN, maxConcurrent: 2, minIntervalMs: 0, leaseMs: 5000, timeoutMs: 260, id: 'wait' });
  check('limiter: acquire respects cooldown (times out inside window)', blocked.ok === false || blocked.waitedMs >= 150, `ok=${blocked.ok} waited=${blocked.waitedMs}ms`);
  for (let i = 0; i < 6; i++) RL.reportSuccess(rootN);
  check('limiter: success streak restores adaptive cap', RL.snapshot(rootN).cap >= 2, 'cap=' + RL.snapshot(rootN).cap);

  /* O. crash recovery */
  console.log('\n[O] crash recovery (recoverRun from disk state)');
  const rootO = tmp('recover');
  await PL.buildPlan({ root: rootO, goal: 'recover proof', folders: ['src/x', 'docs'], mode: 'heuristic' });
  const fakeRun = 'run-recover-fake';
  const fakeDir = path.join(rootO, '.foldermesh', 'runs', fakeRun);
  U.ensureDir(path.join(fakeDir, 'workers')); U.ensureDir(path.join(fakeDir, 'jobs'));
  U.writeJsonAtomic(path.join(fakeDir, 'state.json'), {
    version: 2, runId: fakeRun, root: rootO, goal: 'recover proof', spec: '', contract: '', feedback: '', existingFiles: [],
    workerMode: 'mock', model: null, parallel: 2, timeoutMs: 20000, maxFiles: 8, maxAttempts: 1, stallMs: 0, heartbeatMs: 4000,
    rateMax: 8, rateIntervalMs: 120, failFast: false, startedAt: U.nowIso(), finishedAt: null, status: 'running', ok: null,
    workers: [
      { folder: 'src/x', slug: 'src__x', brief: 'b', role: 'coder', dependsOn: [], priority: 0, status: 'running', pid: 999999, startedAt: U.nowIso(), attempts: 1, maxAttempts: 1, files: [], logPath: path.join(fakeDir, 'workers', 'src__x.log') },
      { folder: 'docs', slug: 'docs', brief: 'b', role: 'docs', dependsOn: [], priority: 0, status: 'queued', attempts: 0, maxAttempts: 1, files: [], logPath: path.join(fakeDir, 'workers', 'docs.log') },
    ],
  });
  U.writeJsonAtomic(path.join(rootO, '.foldermesh', 'latest-run.json'), { runId: fakeRun, root: rootO, startedAt: U.nowIso() });
  const recO = runner.recoverRun(rootO);
  check('recover: re-queues workers left running/queued', recO.recovered === true && recO.requeued === 2, `requeued=${recO.requeued}`);
  const resO = await runner.waitRun(rootO, fakeRun, 20000);
  check('recover: run completes after recovery', resO.counts.done === 2 && resO.ok === true, JSON.stringify(resO.counts));

  /* P. v2 verify gates: ESM references, secrets, quality, tests, no-run */
  console.log('\n[P] v2 verify gates (ESM refs, secrets, quality, no-run)');
  const rootP = tmp('gates2');
  await PL.buildPlan({ root: rootP, goal: 'gates', folders: ['src'], mode: 'heuristic' });
  const snapP = runner.startRun({ root: rootP, worker: 'mock' });
  await runner.waitRun(rootP, snapP.runId, 15000);
  check('gates2: baseline verify PASS', verifyRun({ root: rootP }).passed === true);
  fs.writeFileSync(path.join(rootP, 'src', 'esm.js'), "import { x } from './missing-module.js';\nexport const y = x;\n", 'utf8');
  const vEsm = verifyRun({ root: rootP });
  check('verify v2: FAILS on missing ESM import', vEsm.passed === false && vEsm.gates.references.passed === false && vEsm.issues.some((i) => i.includes("import './missing-module.js'")), vEsm.issues.slice(0, 2).join(' | '));
  fs.writeFileSync(path.join(rootP, 'src', 'missing-module.js'), 'export const x = 1;\n', 'utf8');
  check('verify v2: PASS after ESM target exists', verifyRun({ root: rootP }).passed === true);
  fs.unlinkSync(path.join(rootP, 'src', 'esm.js')); fs.unlinkSync(path.join(rootP, 'src', 'missing-module.js'));
  fs.writeFileSync(path.join(rootP, 'src', 'leak.js'), "const key = 'sk-abcdefghijklmnopqrstuvwxyz123456';\nmodule.exports = { key };\n", 'utf8');
  const vSec = verifyRun({ root: rootP });
  check('verify v2: FAILS on hardcoded secret, value redacted', vSec.passed === false && vSec.gates.secrets.passed === false && !vSec.issues.join(' ').includes('sk-abcdefghijklmnopqrstuvwxyz123456') && vSec.issues.some((i) => i.includes('sk-abc')), vSec.issues.find((i) => i.startsWith('secret:')) || '');
  fs.writeFileSync(path.join(rootP, 'src', 'leak.js'), "const key = 'sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';\nmodule.exports = { key };\n", 'utf8');
  check('verify v2: placeholder key is ignored', verifyRun({ root: rootP }).gates.secrets.passed === true);
  fs.unlinkSync(path.join(rootP, 'src', 'leak.js'));
  fs.writeFileSync(path.join(rootP, 'src', 'todo.js'), "// TODO: finish this\nmodule.exports = {};\n", 'utf8');
  const vQ = verifyRun({ root: rootP });
  check('verify v2: TODO reported as warning (not a failure)', vQ.passed === true && vQ.warnings.some((w) => w.includes('TODO')) && vQ.gates.quality.stubWarnings >= 1);
  fs.unlinkSync(path.join(rootP, 'src', 'todo.js'));
  const vNoRun = verifyRun({ root: tmp('empty') });
  check('verify v2: no-run root returns structured FAIL (no crash)', vNoRun.passed === false && Array.isArray(vNoRun.issues) && vNoRun.issues.length > 0);
  const vTestFail = verifyRun({ root: rootP, testCommand: 'node -e "process.exit(3)"', testTimeoutMs: 15000 });
  check('verify v2: testCommand gate fails on non-zero exit', vTestFail.passed === false && vTestFail.gates.tests.ran === true && vTestFail.gates.tests.exitCode === 3);
  const vTestPass = verifyRun({ root: rootP, testCommand: 'node -e "process.exit(0)"', testTimeoutMs: 15000 });
  check('verify v2: testCommand gate passes on exit 0', vTestPass.passed === true && vTestPass.gates.tests.passed === true);

  /* Q. locks + atomic write + run lock + report + doctor */
  console.log('\n[Q] locks, atomic write, run lock, report, doctor');
  const lockP = path.join(tmp('lock'), 'x.lock');
  const rel1 = U.acquireLock(lockP, { timeoutMs: 200 });
  const rel2 = U.acquireLock(lockP, { timeoutMs: 150 });
  check('lock: second acquire times out while first held', !!rel1 && rel2 === null);
  rel1();
  const rel3 = U.acquireLock(lockP, { timeoutMs: 500 });
  check('lock: re-acquire works after release', !!rel3); if (rel3) rel3();
  const awFile = path.join(tmp('atomic'), 'a.json');
  U.writeFileAtomic(awFile, '{"ok":true}');
  check('atomic write: file content + no tmp left', JSON.parse(fs.readFileSync(awFile, 'utf8')).ok === true && !fs.readdirSync(path.dirname(awFile)).some((f) => f.endsWith('.tmp')));
  const rootQ = tmp('runlock');
  await PL.buildPlan({ root: rootQ, goal: 'lock', folders: ['a', 'b'], mode: 'heuristic' });
  const snapQ = runner.startRun({ root: rootQ, worker: 'mock', delayMs: 400 });
  let lockErr = '';
  try { runner.startRun({ root: rootQ, worker: 'mock' }); } catch (e) { lockErr = String(e.message || e); }
  check('run lock: second concurrent run on same root rejected', /another foldermesh run is active|no plan/i.test(lockErr), lockErr.slice(0, 80));
  const resQ = await runner.waitRun(rootQ, snapQ.runId, 15000);
  check('run lock: released after finish (new run allowed)', resQ.counts.done === 2 && (() => { try { const s = runner.startRun({ root: rootQ, worker: 'mock' }); return !!s.runId; } catch { return false; } })());
  const repQ = runner.report(rootQ, snapQ.runId);
  check('report: metrics + events present', repQ.metrics && typeof repQ.metrics.wallMs === 'number' && Array.isArray(repQ.events) && repQ.events.length >= 3, `events=${repQ.eventCount}`);
  check('listRuns: returns recent runs', runner.listRuns(rootQ, 5).length >= 1);
  const DIAG = require('../src/doctor.cjs');
  const docQ = DIAG.doctor(rootQ);
  check('doctor: checks array + plan present + writable', Array.isArray(docQ.checks) && docQ.checks.some((c) => c.name === 'plan present' && c.ok) && docQ.checks.some((c) => c.name === 'root writable' && c.ok));
  const hlQ = DIAG.health(rootQ);
  check('health: version 2.0 + checkers + limiter section', hlQ.version === '2.0.0' && !!hlQ.checkers && hlQ.limiter !== undefined);

  /* I. MCP stdio roundtrip */
  console.log('\n[I] MCP stdio roundtrip (spawn server, JSON-RPC)');
  const rootI = tmp('mcp');
  const smoke = spawnSync(process.execPath, [path.join(__dirname, 'mcp-smoke.cjs'), rootI], { encoding: 'utf8', timeout: 120000 });
  const smokeOk = smoke.status === 0;
  check('mcp-smoke exit 0', smokeOk, (smoke.stdout || '').trim().split('\n').slice(-1)[0] || (smoke.stderr || '').slice(0, 200));
  if (!smokeOk) console.log((smoke.stdout || '').slice(-2000), (smoke.stderr || '').slice(-1000));

  /* J. optional real LLM smoke */
  if (process.argv.includes('--full') || process.argv.includes('--real')) {
    console.log('\n[J] real LLM worker smoke (2 folders)');
    const cfg = llm.detectConfig();
    if (!cfg || !cfg.apiKey) { check('real LLM: provider configured', false, 'no provider key in env'); }
    else {
      const rootJ = tmp('real');
      await PL.buildPlan({ root: rootJ, goal: 'tiny notes CLI demo', folders: ['src', 'docs'], mode: 'heuristic' });
      const snapJ = runner.startRun({ root: rootJ, worker: 'api', timeoutMs: 180000, maxFiles: 3 });
      const resJ = await runner.waitRun(rootJ, snapJ.runId, 240000);
      const colJ = runner.collectRun(rootJ, resJ.runId);
      check('real LLM: both folders done', resJ.counts.done === 2, `counts=${JSON.stringify(resJ.counts)} wall=${resJ.wallMs}ms files=${colJ.totalFiles}`);
      const vJ = verifyRun({ root: rootJ, runId: resJ.runId });
      check('real LLM: verify gates PASS', vJ.passed === true, JSON.stringify(vJ.gates));
      if (!vJ.passed) console.log('issues:', vJ.issues.slice(0, 6));
    }
  }

  console.log(`\nRESULT: ${passed} passed, ${failed} failed, ${((Date.now() - t0) / 1000).toFixed(2)}s`);
  if (failed) console.log('FAILURES:\n - ' + failures.join('\n - '));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('selftest crash:', e); process.exit(1); });
