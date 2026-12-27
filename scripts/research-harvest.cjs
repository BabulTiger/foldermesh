'use strict';
/**
 * research-harvest.cjs — build a 10,000+ URL list from authoritative sitemaps (tech docs that a
 * parallel coding agent needs: Node, TypeScript, Python, Rust, MCP, Docker, GitHub, MDN…) and
 * harvest every page with webharvest-unlimited.exe (stdio MCP, no URL limit).
 *
 * Usage: node scripts/research-harvest.cjs [targetUrls] [outDir]
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const TARGET = Number(process.argv[2] || 10500);
const OUT = path.resolve(process.argv[3] || path.join(__dirname, '..', 'research', 'web10000'));
const EXE = 'C:/Users/Sushant Sing/.config/opencode/mcp/webharvest/webharvest-unlimited.exe';
const LOG = path.join(OUT, 'harvest-log.jsonl');

const SITEMAPS = [
  'https://docs.github.com/sitemap.xml',
  'https://developer.mozilla.org/sitemap.xml',
  'https://nodejs.org/sitemap.xml',
  'https://kubernetes.io/sitemap.xml',
  'https://docs.docker.com/sitemap.xml',
  'https://www.typescriptlang.org/sitemap.xml',
  'https://vitest.dev/sitemap.xml',
  'https://jestjs.io/sitemap.xml',
  'https://eslint.org/sitemap.xml',
  'https://prettier.io/sitemap.xml',
  'https://rollupjs.org/sitemap.xml',
  'https://webpack.js.org/sitemap.xml',
  'https://expressjs.com/sitemap.xml',
  'https://www.electronjs.org/sitemap.xml',
  'https://code.visualstudio.com/sitemap.xml',
  'https://modelcontextprotocol.io/sitemap.xml',
  'https://docs.python.org/sitemap.xml',
  'https://redis.io/sitemap.xml',
  'https://git-scm.com/sitemap.xml',
  'https://react.dev/sitemap.xml',
  'https://nextjs.org/sitemap.xml',
  'https://vuejs.org/sitemap.xml',
  'https://svelte.dev/sitemap.xml',
  'https://angular.dev/sitemap.xml',
  'https://tailwindcss.com/sitemap.xml',
  'https://vite.dev/sitemap.xml',
  'https://bun.sh/sitemap.xml',
  'https://docs.npmjs.com/sitemap.xml',
  'https://fastapi.tiangolo.com/sitemap.xml',
  'https://flask.palletsprojects.com/sitemap.xml',
  'https://www.postgresql.org/sitemap.xml',
  'https://doc.rust-lang.org/sitemap.xml',
];

fs.mkdirSync(OUT, { recursive: true });
const log = (o) => { const line = JSON.stringify({ t: new Date().toISOString(), ...o }); fs.appendFileSync(LOG, line + '\n'); console.log(line); };

async function fetchText(url, timeoutMs = 30000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'Mozilla/5.0 (foldermesh research)' } });
    if (!res.ok) return { ok: false, status: res.status, text: '' };
    return { ok: true, status: res.status, text: await res.text() };
  } catch (e) { return { ok: false, status: 0, text: '', err: String(e.message || e) }; }
}
const locs = (xml) => [...String(xml).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&').trim());

async function buildUrlList() {
  const urls = new Set();
  const perSite = [];
  for (const sm of SITEMAPS) {
    const r = await fetchText(sm);
    if (!r.ok) { perSite.push({ sitemap: sm, ok: false, status: r.status, err: r.err || '' }); continue; }
    let entries = locs(r.text);
    let childFetched = 0;
    if (/<sitemapindex/i.test(r.text)) {
      // sitemap index → fetch up to 12 child sitemaps
      const children = entries.filter((u) => /\.xml/i.test(u)).slice(0, 12);
      entries = [];
      for (const c of children) {
        const cr = await fetchText(c, 30000);
        if (cr.ok) { entries.push(...locs(cr.text)); childFetched++; }
      }
    }
    const good = entries.filter((u) => /^https?:\/\//i.test(u));
    let added = 0;
    for (const u of good) { if (urls.size >= TARGET) break; if (!urls.has(u)) { urls.add(u); added++; } }
    perSite.push({ sitemap: sm, ok: true, found: good.length, added, childSitemaps: childFetched });
    if (urls.size >= TARGET) break;
  }
  fs.writeFileSync(path.join(OUT, 'url-sources.json'), JSON.stringify(perSite, null, 2));
  return [...urls];
}

/* ---------------- MCP stdio driver for webharvest-unlimited.exe ---------------- */
function startServer() {
  const srv = spawn(EXE, [], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WEBHARVEST_DIR: path.join(OUT, 'jobs') } });
  let buf = ''; let seq = 0; const waiters = new Map(); let stderrTail = '';
  srv.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-2000); });
  srv.stdout.on('data', (d) => {
    buf += d.toString(); let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue; let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); }
    }
  });
  const rpc = (method, params, timeoutMs = 3600000) => new Promise((res, rej) => {
    const id = ++seq;
    const t = setTimeout(() => { waiters.delete(id); rej(new Error('rpc timeout: ' + method)); }, timeoutMs);
    waiters.set(id, (m) => { clearTimeout(t); m.error ? rej(new Error(m.error.message)) : res(m.result); });
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
  });
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r && r.content && r.content[0] ? r.content[0].text : '';
    let parsed = null; try { parsed = JSON.parse(text); } catch {}
    return { text, parsed, isError: !!(r && r.isError) };
  };
  return { srv, rpc, call, stderrTail: () => stderrTail };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const t0 = Date.now();
  log({ stage: 'urls', target: TARGET });
  const urls = await buildUrlList();
  fs.writeFileSync(path.join(OUT, 'urls.txt'), urls.join('\n') + '\n', 'utf8');
  log({ stage: 'urls-done', count: urls.length, ms: Date.now() - t0 });
  if (urls.length < 1000) throw new Error('too few URLs from sitemaps: ' + urls.length);

  const { srv, rpc, call, stderrTail } = startServer();
  const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fm-research', version: '1.0.0' } });
  log({ stage: 'server', serverInfo: init.serverInfo });
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const CHUNK = 3000;
  const summary = { startedAt: new Date().toISOString(), target: TARGET, totalUrls: urls.length, chunks: [], ok: 0, failed: 0, bytes: 0, wallMs: 0 };
  for (let i = 0; i < urls.length; i += CHUNK) {
    const batch = urls.slice(i, i + CHUNK);
    const n = Math.floor(i / CHUNK) + 1;
    const outDir = path.join(OUT, 'batch-' + n);
    fs.mkdirSync(outDir, { recursive: true });
    const c0 = Date.now();
    log({ stage: 'chunk-start', chunk: n, count: batch.length, outDir });
    try {
      const r = await call('webharvest_urls', {
        urls: batch, output_dir: outDir, save_html: false, extract_text: true, include_links: false,
        max_bytes: 400000, deadline_ms: 3600000, firecrawl_max: 8, retries: 1,
      });
      const p = r.parsed || {};
      const rec = { chunk: n, count: batch.length, wallMs: Date.now() - c0, ok: p.ok ?? null, failed: p.failed ?? null, total: p.total ?? null, totalBytes: p.total_bytes ?? null, engine: p.engine || null, outputDir: p.output_dir || outDir, report: p.report_html || null, pending: p.pending_count ?? null };
      summary.chunks.push(rec);
      summary.ok += Number(rec.ok || 0); summary.failed += Number(rec.failed || 0); summary.bytes += Number(rec.totalBytes || 0);
      log({ stage: 'chunk-done', ...rec });
    } catch (e) {
      summary.chunks.push({ chunk: n, count: batch.length, error: String(e.message || e), wallMs: Date.now() - c0 });
      log({ stage: 'chunk-error', chunk: n, error: String(e.message || e), stderr: stderrTail().slice(-500) });
    }
    // persist partial summary after each chunk
    summary.wallMs = Date.now() - t0;
    fs.writeFileSync(path.join(OUT, 'harvest-summary.json'), JSON.stringify(summary, null, 2));
  }
  summary.finishedAt = new Date().toISOString();
  summary.wallMs = Date.now() - t0;
  fs.writeFileSync(path.join(OUT, 'harvest-summary.json'), JSON.stringify(summary, null, 2));
  log({ stage: 'done', ok: summary.ok, failed: summary.failed, bytes: summary.bytes, wallMs: summary.wallMs, chunks: summary.chunks.length });
  try { srv.stdin.end(); srv.kill(); } catch {}
  process.exit(0);
}
main().catch((e) => { log({ stage: 'fatal', error: String(e && e.stack ? e.stack : e) }); process.exit(1); });
