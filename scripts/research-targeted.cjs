'use strict';
/** research-targeted.cjs — harvest the primary docs that matter for a parallel coding agent (MCP spec, Node, JSON-RPC, TS, tests, lint). */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const OUT = path.resolve(process.argv[2] || path.join(__dirname, '..', 'research', 'targeted-docs'));
const TARGET = Number(process.argv[3] || 1200);
const EXE = 'C:/Users/Sushant Sing/.config/opencode/mcp/webharvest/webharvest-unlimited.exe';
const SITEMAPS = [
  'https://modelcontextprotocol.io/sitemap.xml',
  'https://nodejs.org/sitemap.xml',
  'https://www.typescriptlang.org/sitemap.xml',
  'https://vitest.dev/sitemap.xml',
  'https://eslint.org/sitemap.xml',
  'https://prettier.io/sitemap.xml',
  'https://rollupjs.org/sitemap.xml',
  'https://webpack.js.org/sitemap.xml',
  'https://expressjs.com/sitemap.xml',
  'https://www.electronjs.org/sitemap.xml',
  'https://docs.docker.com/sitemap.xml',
  'https://kubernetes.io/sitemap.xml',
  'https://jsonrpc.org/',
  'https://www.jsonrpc.org/specification',
];
fs.mkdirSync(OUT, { recursive: true });
const log = (o) => { const line = JSON.stringify({ t: new Date().toISOString(), ...o }); fs.appendFileSync(path.join(OUT, 'log.jsonl'), line + '\n'); console.log(line); };
const locs = (xml) => [...String(xml).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&').trim());
async function fetchText(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(25000), headers: { 'user-agent': 'Mozilla/5.0 (foldermesh research)' } });
    if (!r.ok) return null;
    return await r.text();
  } catch { return null; }
}
(async () => {
  const urls = new Set();
  const per = [];
  // direct pages first
  urls.add('https://www.jsonrpc.org/specification');
  urls.add('https://modelcontextprotocol.io/specification/2025-06-18/server/tools');
  urls.add('https://modelcontextprotocol.io/specification/2025-06-18/basic/transports');
  urls.add('https://modelcontextprotocol.io/specification/2025-06-18/basic/utilities/cancellation');
  urls.add('https://modelcontextprotocol.io/specification/2025-06-18/server/utilities/progress');
  urls.add('https://nodejs.org/api/child_process.html');
  urls.add('https://nodejs.org/api/process.html');
  for (const sm of SITEMAPS) {
    if (urls.size >= TARGET) break;
    const text = await fetchText(sm);
    if (!text) { per.push({ sitemap: sm, ok: false }); continue; }
    let entries = locs(text);
    let kids = 0;
    if (/<sitemapindex/i.test(text)) {
      const children = entries.filter((u) => /\.xml/i.test(u)).slice(0, 8);
      entries = [];
      for (const c of children) { const t = await fetchText(c); if (t) { entries.push(...locs(t)); kids++; } }
    }
    let added = 0;
    for (const u of entries) { if (urls.size >= TARGET) break; if (/^https?:\/\//.test(u) && !urls.has(u)) { urls.add(u); added++; } }
    per.push({ sitemap: sm, ok: true, found: entries.length, added, kids });
  }
  const list = [...urls].slice(0, TARGET);
  fs.writeFileSync(path.join(OUT, 'urls.txt'), list.join('\n') + '\n');
  fs.writeFileSync(path.join(OUT, 'url-sources.json'), JSON.stringify(per, null, 2));
  log({ stage: 'urls', count: list.length });

  const srv = spawn(EXE, [], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WEBHARVEST_DIR: path.join(OUT, 'jobs') } });
  let buf = ''; let seq = 0; const waiters = new Map(); let errTail = '';
  srv.stderr.on('data', (d) => { errTail = (errTail + d.toString()).slice(-1500); });
  srv.stdout.on('data', (d) => {
    buf += d.toString(); let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue; let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); }
    }
  });
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = ++seq; const t = setTimeout(() => { waiters.delete(id); rej(new Error('rpc timeout ' + method)); }, 1800000);
    waiters.set(id, (m) => { clearTimeout(t); m.error ? rej(new Error(m.error.message)) : res(m.result); });
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fm-targeted', version: '1' } });
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const t0 = Date.now();
  const r = await rpc('tools/call', { name: 'webharvest_urls', arguments: { urls: list, output_dir: path.join(OUT, 'batch-1'), save_html: false, extract_text: true, include_links: false, max_bytes: 400000, deadline_ms: 1800000, firecrawl_max: 8, retries: 1 } });
  const p = JSON.parse(r.content[0].text);
  log({ stage: 'done', ok: p.ok, failed: p.failed, total: p.total, bytes: p.total_bytes, wallMs: Date.now() - t0 });
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ ok: p.ok, failed: p.failed, total: p.total, bytes: p.total_bytes, wallMs: Date.now() - t0, outputDir: p.output_dir, report: p.report_html }, null, 2));
  try { srv.stdin.end(); srv.kill(); } catch {}
  process.exit(0);
})().catch((e) => { log({ stage: 'fatal', error: String(e && e.stack ? e.stack : e), errTail: '' }); process.exit(1); });
