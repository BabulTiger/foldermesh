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
  check('verify v1.1: FAILS on broken Python (py_compile gate)', vPy.passed === false && vPy.issues.some((i) => i.startsWith('syntax(python): docs/broken.py')));
  fs.unlinkSync(path.join(rootC, 'docs', 'broken.py'));
  const hasRustc = spawnSync('rustc', ['--version'], { encoding: 'utf8', timeout: 15000 }).status === 0;
  if (hasRustc) {
    fs.writeFileSync(path.join(rootC, 'docs', 'broken.rs'), 'fn main() { let x = ; }\n', 'utf8');
    const vRs = verifyRun({ root: rootC });
    check('verify v1.1: FAILS on broken Rust (rustc gate)', vRs.gates.syntax.passed === false && vRs.issues.some((i) => i.startsWith('syntax(rust): docs/broken.rs')));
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

  /* K. bulk codegen (scale) */
  console.log('\n[K] bulk codegen (scale: spec -> multi-language SDK)');
  {
    const { generateBulk } = require('../src/bulk.cjs');
    const bulkT = path.join(os.tmpdir(), 'fm-bulk-selftest-' + Date.now());
    const bulkRes = await generateBulk({ outDir: bulkT, languages: ['python', 'javascript'], limit: 3 });
    check('bulk: ok, 2 languages in parallel', bulkRes.ok === true && bulkRes.languages.length === 2 && bulkRes.parallel === 2 && bulkRes.lines > 2000, `lines=${bulkRes.lines} wall=${bulkRes.wallMs}ms`);
    check('bulk: files on disk', fs.existsSync(path.join(bulkT, 'sdk', 'python', 'omnistack', 'client.py')) && fs.existsSync(path.join(bulkT, 'sdk', 'javascript', 'client.js')) && fs.existsSync(path.join(bulkT, 'spec', 'openapi.json')));
    const pyc = spawnSync('python', ['-m', 'py_compile', path.join(bulkT, 'sdk', 'python', 'omnistack', 'client.py')], { encoding: 'utf8' });
    check('bulk: generated Python client compiles', pyc.status === 0);
    const jsc = spawnSync(process.execPath, ['--check', path.join(bulkT, 'sdk', 'javascript', 'client.js')], { encoding: 'utf8' });
    check('bulk: generated JavaScript client syntax OK', jsc.status === 0);
  }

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
