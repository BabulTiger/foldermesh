#!/usr/bin/env node
'use strict';
/**
 * mcp-guard.cjs — watch the Freecode/opencode config; if the app rewrites it and drops the `foldermesh`
 * MCP entry, put it back automatically (idempotent via register-mcp.cjs). Logs to ~/.foldermesh/mcp-guard.log.
 * Usage: node scripts/mcp-guard.cjs [--interval 5000] [--once]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { register, cfgPath } = require('./register-mcp.cjs');

const arg = (f, d) => { const i = process.argv.indexOf(f); return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : d; };
const interval = Math.max(1000, Number(arg('--interval', 5000)));
const once = process.argv.includes('--once');
const logFile = path.join(os.homedir(), '.foldermesh', 'mcp-guard.log');

function log(msg) {
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`); } catch {}
}

function tick() {
  try {
    const r = register();
    if (r.changed) log('re-registered foldermesh in ' + cfgPath + ' (backup ' + r.backup + ')');
    return r;
  } catch (e) { log('error: ' + (e && e.message ? e.message : e)); return { ok: false }; }
}

if (once) { console.log(JSON.stringify(tick())); process.exit(0); }
const first = tick();
console.log(JSON.stringify({ guard: 'started', intervalMs: interval, cfgPath, first }));
log('guard started interval=' + interval);
setInterval(tick, interval);
