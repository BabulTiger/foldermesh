'use strict';
/** foldermesh/util.cjs — tiny dependency-free helpers (paths, atomic JSON, ids, timings). */
const fs = require('fs');
const path = require('path');

function nowIso() { return new Date().toISOString(); }

function uid(prefix = 'fm') {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${t}-${r}`;
}

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** True when `target` resolves inside `base` (or equals it). Prevents path traversal. */
function within(base, target) {
  const b = path.resolve(base);
  const t = path.resolve(target);
  const rel = path.relative(b, t);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Normalize a folder name given by a user/model: "src/api/" -> "src/api"; rejects absolute / traversal. */
function cleanFolderName(raw) {
  let s = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!s) return '';
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) throw new Error(`folder must be relative: ${raw}`);
  const parts = s.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) throw new Error(`folder may not contain '..': ${raw}`);
  if (parts.some((p) => /[<>:"|?*\x00-\x1f]/.test(p))) throw new Error(`folder has illegal characters: ${raw}`);
  return parts.join('/');
}

/** Safe relative path inside a folder (for generated files). */
function cleanRelPath(raw) {
  let s = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s) return '';
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) throw new Error(`file path must be relative: ${raw}`);
  const parts = s.split('/').filter((p) => p && p !== '.');
  if (!parts.length) return '';
  if (parts.some((p) => p === '..')) throw new Error(`file path may not contain '..': ${raw}`);
  if (parts.some((p) => /[<>:"|?*\x00-\x1f]/.test(p))) throw new Error(`file path has illegal characters: ${raw}`);
  return parts.join('/');
}

function clampInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function fileSizeSafe(f) { try { return fs.statSync(f).size; } catch { return 0; } }

module.exports = { nowIso, uid, ensureDir, readJson, writeJsonAtomic, within, cleanFolderName, cleanRelPath, clampInt, sleep, fileSizeSafe };
