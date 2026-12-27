'use strict';
/** mcp-smoke.cjs <root> — drives foldermesh MCP server over stdio like a real MCP client. */
const { spawn } = require('child_process');
const path = require('path');

const root = process.argv[2] || require('os').tmpdir() + '/foldermesh-smoke';
const server = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.cjs')], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = ''; const pending = new Map(); let nextId = 1; let stderr = '';
server.stderr.on('data', (d) => { stderr += d; });
server.stdout.on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout waiting for ' + method)), 180000);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
async function call(name, args) {
  const r = await rpc('tools/call', { name, arguments: args || {} });
  const text = r.result && r.result.content && r.result.content[0] ? r.result.content[0].text : '';
  let parsed = null; try { parsed = JSON.parse(text); } catch {}
  return { raw: r, text, parsed, isError: !!(r.result && r.result.isError) };
}
const assert = (cond, msg) => { if (!cond) { console.error('SMOKE FAIL:', msg); process.exit(1); } console.log('  ok:', msg); };

(async () => {
  const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'foldermesh-smoke', version: '1.0.0' } });
  assert(init.result && init.result.serverInfo && init.result.serverInfo.name === 'foldermesh', 'initialize → serverInfo foldermesh');
  assert(typeof init.result.instructions === 'string' && init.result.instructions.includes('fm_plan'), 'initialize → instructions include usage guide');
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const list = await rpc('tools/list', {});
  const names = (list.result.tools || []).map((t) => t.name);
  assert(names.length === 12 && ['fm_plan', 'fm_run', 'fm_wait', 'fm_verify', 'fm_status', 'fm_cancel', 'fm_health', 'fm_guide', 'fm_fix', 'fm_report', 'fm_recover', 'fm_doctor'].every((n) => names.includes(n)) && !names.includes('fm_bulk'), 'tools/list → 12 foldermesh tools (v2.0, no fm_bulk)');

  const g = await call('fm_guide', {});
  assert(g.text.includes('ALWAYS-ON') && g.text.includes('fm_verify'), 'fm_guide returns always-on contract');

  const h = await call('fm_health', { root });
  assert(h.parsed && h.parsed.ok === true && typeof h.parsed.provider === 'object', 'fm_health ok + provider section');

  const plan = await call('fm_plan', { root, goal: 'smoke test project', folders: ['src/api', 'src/ui', 'tests', 'docs'], mode: 'heuristic' });
  assert(plan.isError === false && plan.parsed && plan.parsed.count === 4, 'fm_plan → 4 folders');

  const run = await call('fm_run', { root, worker: 'mock', delayMs: 250 });
  assert(run.parsed && run.parsed.runId && run.parsed.total === 4 && run.parsed.parallel === 4, 'fm_run → 4 parallel mock workers');

  const waited = await call('fm_wait', { root, runId: run.parsed.runId, timeoutMs: 30000 });
  assert(waited.parsed && waited.parsed.ok === true && waited.parsed.totalFiles === 12, 'fm_wait → all done, 12 files');

  const st = await call('fm_status', { root });
  assert(st.parsed && st.parsed.counts && st.parsed.counts.done === 4, 'fm_status → 4 done');

  const ver = await call('fm_verify', { root });
  assert(ver.parsed && ver.parsed.passed === true, 'fm_verify → PASS');

  // v1.1 gates: break a generated JS file, verify must FAIL, fm_fix (mock worker) must heal it
  const fsx = require('fs'); const pathx = require('path');
  fsx.writeFileSync(pathx.join(root, 'src/api/index.js'), 'function broken( { return ;', 'utf8');
  const verBad = await call('fm_verify', { root });
  assert(verBad.parsed && verBad.parsed.passed === false && verBad.parsed.gates.syntax.passed === false, 'fm_verify → FAIL on broken JS (negative)');
  const fix = await call('fm_fix', { root, worker: 'mock', maxRounds: 1, waitMs: 15000 });
  assert(fix.parsed && fix.parsed.passed === true && fix.parsed.rounds === 1, 'fm_fix → healed in 1 round, verify PASS');

  await call('fm_cancel', { root });
  // v2.0: doctor + report
  const doc = await call('fm_doctor', { root });
  assert(doc.parsed && Array.isArray(doc.parsed.checks) && doc.parsed.checks.some((c) => c.name === 'plan present' && c.ok), 'fm_doctor → checks (plan present)');
  const rep = await call('fm_report', { root, runId: run.parsed.runId });
  assert(rep.parsed && rep.parsed.metrics && Array.isArray(rep.parsed.events) && rep.parsed.events.length >= 3, 'fm_report → metrics + events');
  const rec = await call('fm_recover', { root });
  assert(rec.parsed && (rec.parsed.recovered === false || rec.parsed.recovered === true), 'fm_recover → responds on finished run');
  // unknown tool → isError
  const bad = await call('fm_nope', {});
  assert(bad.isError === true, 'unknown tool → isError');

  server.stdin.end(); server.kill();
  console.log('SMOKE PASS');
  process.exit(0);
})().catch((e) => { console.error('SMOKE CRASH:', e.message, stderr.slice(0, 500)); try { server.kill(); } catch {} process.exit(1); });
