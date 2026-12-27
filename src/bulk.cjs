'use strict';
/**
 * foldermesh/bulk.cjs — "write millions of lines of code" in seconds: deterministic, spec-driven,
 * one child process per target language (all languages at once).
 * generateBulk({outDir, languages?, limit?, parallel?}) -> {ok, wallMs, files, lines, perLanguage}
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const U = require('./util.cjs');

const RUNNER = path.join(__dirname, 'codegen', 'run.cjs');
const ALL_LANGS = ['javascript', 'typescript', 'python', 'go', 'java', 'csharp', 'php', 'ruby', 'rust', 'kotlin', 'swift', 'dart'];

function runOne(outDir, lang, limit) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const args = [RUNNER, outDir, lang, String(limit || 0)];
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => {
      let parsed = null;
      const lastLine = out.trim().split('\n').pop();
      try { parsed = JSON.parse(lastLine); } catch {}
      resolve({ lang, code, wallMs: Date.now() - t0, ok: code === 0 && !!(parsed && !parsed.error), result: parsed, error: code === 0 ? null : (err || out).slice(0, 300) });
    });
    child.on('error', (e) => resolve({ lang, code: -1, wallMs: Date.now() - t0, ok: false, error: String(e.message) }));
  });
}

async function generateBulk(opts = {}) {
  const outDir = path.resolve(String(opts.outDir || process.cwd()));
  U.ensureDir(outDir);
  const langs = (Array.isArray(opts.languages) && opts.languages.length ? opts.languages : ALL_LANGS).filter((l) => ALL_LANGS.includes(l));
  const limit = Number(opts.limit || 0);
  const start = Date.now();
  // spec first (one process), then every language in its own process → all in parallel
  const spec = await runOne(outDir, 'spec', limit);
  const results = await Promise.all(langs.map((l) => runOne(outDir, l, limit)));
  const wallMs = Date.now() - start;
  const perLanguage = {};
  let files = spec.result ? spec.result.files : 0;
  let lines = spec.result ? spec.result.lines : 0;
  for (const r of results) {
    perLanguage[r.lang] = { ok: r.ok, files: r.result ? r.result.files : 0, lines: r.result ? r.result.lines : 0, wallMs: r.wallMs, error: r.error || null };
    if (r.ok) { files += r.result.files; lines += r.result.lines; }
  }
  const ok = spec.ok && results.every((r) => r.ok);
  return {
    ok, outDir, wallMs, languages: langs, parallel: langs.length,
    files, lines, linesPerSecond: Math.round(lines / Math.max(0.001, wallMs / 1000)),
    perLanguage,
    failed: results.filter((r) => !r.ok).map((r) => ({ lang: r.lang, error: r.error })),
  };
}

module.exports = { generateBulk, ALL_LANGS };
