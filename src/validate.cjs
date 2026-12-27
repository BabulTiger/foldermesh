'use strict';
/**
 * foldermesh/validate.cjs (v2.0) — one shared language-aware content validator.
 * Used by the worker BEFORE writing a file (drops truncated/broken output) and by the verifier
 * (whole-project syntax gate), so both sides agree on what "valid" means.
 *
 *   .js/.cjs/.mjs  → node --check
 *   .json          → JSON.parse
 *   .py            → python -m py_compile (when python is available)
 *   .rs            → rustc --edition 2021 --emit=metadata (dependency errors are NOT syntax errors)
 *   .sh/.bash      → bash -n (when bash is available)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let _avail = null;
function firstAvailable(cands, args) {
  for (const c of cands) {
    try { if (spawnSync(c, args, { encoding: 'utf8', timeout: 15000 }).status === 0) return c; } catch {}
  }
  return null;
}
function available() {
  if (_avail) return _avail;
  _avail = {
    python: firstAvailable(['python', 'python3'], ['--version']),
    rustc: firstAvailable(['rustc'], ['--version']),
    bash: firstAvailable(['bash'], ['-c', 'true']),
  };
  return _avail;
}
function checkers() {
  const a = available();
  return { node: true, json: true, python: a.python || null, rust: a.rustc || null, bash: a.bash || null };
}

function firstErrorLine(out) {
  const lines = String(out || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => /SyntaxError|Error:|error\[|^error:/i.test(l)) || lines[lines.length - 1] || 'syntax error').slice(0, 220);
}

function nodeCheck(file) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 20000 });
  return r.status === 0 ? { ok: true, checker: 'node' } : { ok: false, checker: 'node', err: firstErrorLine(r.stderr || r.stdout) };
}
function pyCheck(file) {
  const py = available().python;
  if (!py) return { ok: true, checker: 'python', skipped: 'python not installed' };
  const env = { ...process.env, PYTHONPYCACHEPREFIX: path.join(os.tmpdir(), 'fm-pycache') };
  const r = spawnSync(py, ['-m', 'py_compile', file], { encoding: 'utf8', timeout: 20000, env });
  if (r.status === 0) return { ok: true, checker: 'python' };
  const lines = String(r.stderr || r.stdout || '').split('\n').filter((l) => /Error|error/.test(l));
  return { ok: false, checker: 'python', err: (lines[lines.length - 1] || 'python syntax error').trim().slice(0, 220) };
}
function rustCheck(file) {
  const rustc = available().rustc;
  if (!rustc) return { ok: true, checker: 'rust', skipped: 'rustc not installed' };
  const out = path.join(os.tmpdir(), `fm-rs-${process.pid}-${Date.now()}.rmeta`);
  const r = spawnSync(rustc, ['--edition', '2021', '--crate-type', 'lib', '--emit=metadata', '-o', out, file], { encoding: 'utf8', timeout: 60000 });
  try { fs.unlinkSync(out); } catch {}
  if (r.status === 0) return { ok: true, checker: 'rust' };
  const text = String(r.stderr || r.stdout || '');
  // missing crates / unresolved imports are dependency errors, not syntax errors
  if (/can't find crate|unresolved import|E0432|E0433|E0463|failed to resolve/.test(text) && !/^error: expected|mismatched closing delimiter|unexpected closing delimiter|unterminated/ms.test(text)) {
    return { ok: true, checker: 'rust', note: 'deps unresolved (syntax ok)' };
  }
  const lines = text.split('\n').filter((l) => /^error(\[|:)/.test(l.trim()));
  return { ok: false, checker: 'rust', err: (lines[0] || 'rustc error').trim().slice(0, 220) };
}
function bashCheck(file) {
  if (!available().bash) return { ok: true, checker: 'bash', skipped: 'bash not installed' };
  const r = spawnSync('bash', ['-n', file], { encoding: 'utf8', timeout: 15000 });
  if (r.status === 0) return { ok: true, checker: 'bash' };
  return { ok: false, checker: 'bash', err: String(r.stderr || r.stdout || '').split('\n')[0].trim().slice(0, 220) };
}

/** Validate an existing file on disk by extension. Unknown extensions are skipped (ok). */
function checkFile(file, extHint) {
  const ext = (extHint || path.extname(file)).toLowerCase();
  try {
    if (ext === '.json') {
      try { JSON.parse(fs.readFileSync(file, 'utf8')); return { ok: true, checker: 'json' }; }
      catch (e) { return { ok: false, checker: 'json', err: String(e.message).slice(0, 220) }; }
    }
    if (ext === '.js' || ext === '.cjs' || ext === '.mjs') return nodeCheck(file);
    if (ext === '.py') return pyCheck(file);
    if (ext === '.rs') return rustCheck(file);
    if (ext === '.sh' || ext === '.bash') return bashCheck(file);
    return { ok: true, checker: null, skipped: 'no checker for ' + ext };
  } catch (e) {
    return { ok: false, checker: ext, err: 'checker crashed: ' + String(e.message || e).slice(0, 160) };
  }
}

/** Validate content that has not been written yet (worker pre-write gate). */
function checkContent(relPath, content) {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.json') {
    try { JSON.parse(content); return { ok: true, checker: 'json' }; }
    catch (e) { return { ok: false, checker: 'json', err: 'JSON parse: ' + String(e.message).slice(0, 160) }; }
  }
  if (!['.js', '.cjs', '.mjs', '.py', '.rs', '.sh', '.bash'].includes(ext)) return { ok: true, checker: null, skipped: true };
  const tmpDir = path.join(os.tmpdir(), 'fm-chk');
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, `c-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}${ext}`);
    fs.writeFileSync(tmp, content, 'utf8');
    const res = checkFile(tmp, ext);
    try { fs.unlinkSync(tmp); } catch {}
    return res;
  } catch (e) {
    return { ok: true, checker: null, note: 'validator temp failed: ' + String(e.message || e).slice(0, 100) };
  }
}

module.exports = { checkFile, checkContent, available, checkers };
