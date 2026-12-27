#!/usr/bin/env node
'use strict';
/**
 * register-mcp.cjs — idempotently register foldermesh in a Freecode/opencode opencode.json
 * (the app occasionally rewrites this file and drops third-party MCP entries; re-run this or keep
 *  mcp-guard.cjs running to restore it automatically).
 *
 * Usage: node scripts/register-mcp.cjs [configPath]
 * Default config: C:\Users\Sushant Sing\.freecode\native\desktop\config\opencode\opencode.json
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_CFG = process.env.FREECODE_CONFIG || 'C:\\Users\\Sushant Sing\\.freecode\\native\\desktop\\config\\opencode\\opencode.json';
const cfgPath = process.argv[2] || DEFAULT_CFG;
const serverScript = path.resolve(__dirname, '..', 'src', 'server.cjs');

function desired() {
  return {
    type: 'local',
    command: [process.execPath, serverScript],
    codemode: true,
    timeout: { startup: 15000, catalog: 10000, execution: 120000 },
  };
}

function isSame(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function register() {
  if (!fs.existsSync(cfgPath)) return { ok: false, error: 'config not found: ' + cfgPath };
  const raw = fs.readFileSync(cfgPath, 'utf8');
  let cfg;
  try { cfg = JSON.parse(raw); } catch (e) { return { ok: false, error: 'config is not valid JSON: ' + e.message }; }
  cfg.mcp = cfg.mcp || {};
  cfg.mcp.servers = cfg.mcp.servers || {};
  const want = desired();
  if (isSame(cfg.mcp.servers.foldermesh, want)) return { ok: true, changed: false, cfgPath, servers: Object.keys(cfg.mcp.servers) };
  const bak = cfgPath + '.bak-foldermesh-' + Date.now();
  try { fs.writeFileSync(bak, raw, 'utf8'); } catch {}
  cfg.mcp.servers.foldermesh = want;
  const tmp = cfgPath + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, cfgPath);
  return { ok: true, changed: true, cfgPath, backup: bak, servers: Object.keys(cfg.mcp.servers) };
}

if (require.main === module) {
  const r = register();
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}
module.exports = { register, cfgPath, desired };
