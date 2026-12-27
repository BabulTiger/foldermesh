'use strict';
/**
 * foldermesh/parse.cjs (v2.0) — tolerant parser for LLM folder output.
 * Accepts, in priority order:
 *   1) `===FILE: path===` ... `===END===` (END optional between files)
 *   2) `<file path="...">...</file>`
 *   3) `### FILE: path` headings
 *   4) fenced code blocks whose info string names a path: ```js path=src/a.js  (or title="a.js" / filename=a.js)
 * Duplicate paths keep the LAST (usually most complete) version. Oversized files are dropped with a reason.
 */

function cleanContent(raw) {
  let c = String(raw || '').replace(/\r\n/g, '\n');
  c = c.replace(/^[ \t]*===END===[ \t]*$/gm, '');
  c = c.replace(/^[ \t]*<\/file>[ \t]*$/gm, '');
  c = c.replace(/^\n+/, '').replace(/[ \t\n]+$/, '') + '\n';
  // unwrap a single outer code fence
  c = c.replace(/^```[a-zA-Z0-9_+.-]*[ \t]*\n/, '');
  c = c.replace(/\n```[ \t]*\n?$/, '\n');
  return c;
}

function normalizePath(p) {
  return String(p || '').trim().replace(/^["'`]|["'`]$/g, '').replace(/^\.\//, '').replace(/\\/g, '/');
}

function collectMarker(src, re, mapPath, stopAtNext = true) {
  const hits = [...src.matchAll(re)];
  const out = [];
  for (let i = 0; i < hits.length; i++) {
    const start = hits[i].index + hits[i][0].length;
    let end = src.length;
    if (stopAtNext && i + 1 < hits.length) end = hits[i + 1].index;
    const p = mapPath(hits[i]);
    if (!p) continue;
    out.push({ path: p, content: cleanContent(src.slice(start, end)) });
  }
  return out;
}

function parseFencedPaths(src) {
  const out = [];
  const re = /^[ \t]*```([a-zA-Z0-9_+.-]*)[ \t]+([^\n`]*)\n([\s\S]*?)\n[ \t]*```[ \t]*$/gm;
  let m;
  while ((m = re.exec(src)) !== null) {
    const info = m[2];
    const pm = /(?:path|file|filename|title)\s*=\s*["']?([^\s"']+)["']?/i.exec(info);
    if (!pm) continue;
    const p = normalizePath(pm[1]);
    if (!p) continue;
    out.push({ path: p, content: cleanContent(m[3]) });
  }
  return out;
}

/**
 * Detailed parse: { entries, duplicates, dropped }
 * opts: { maxBytes = 2_000_000 }
 */
function parseFileBlocksDetailed(text, opts = {}) {
  const src = String(text || '').replace(/\r\n/g, '\n');
  const maxBytes = opts.maxBytes || 2_000_000;
  let raw = [];

  // Collect every supported format, lowest priority first (later entries win on duplicate paths).
  const fenced = parseFencedPaths(src);
  const headings = [...src.matchAll(/^[ \t]*#{1,4}\s*FILE:\s*(.+?)\s*$/gm)].length
    ? collectMarker(src, /^[ \t]*#{1,4}\s*FILE:\s*(.+?)\s*$/gm, (h) => normalizePath(h[1])) : [];
  const xmlRe = /<file\s+path\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  const xml = []; let xm;
  while ((xm = xmlRe.exec(src)) !== null) xml.push({ path: normalizePath(xm[1]), content: cleanContent(xm[2]) });
  const markerHits = [...src.matchAll(/^[ \t]*(?:\*\*)?===FILE:\s*(.+?)\s*===(?:\*\*)?[ \t]*$/gm)];
  const markers = markerHits.length ? collectMarker(src, /^[ \t]*(?:\*\*)?===FILE:\s*(.+?)\s*===(?:\*\*)?[ \t]*$/gm, (h) => normalizePath(h[1])) : [];
  raw = [...fenced, ...headings, ...xml, ...markers];
  // If the reply uses ===FILE=== markers, drop fenced blocks that were only looking like paths inside those files
  if (markers.length) raw = [...headings, ...xml, ...markers];

  const byPath = new Map();
  let duplicates = 0; const dropped = [];
  for (const e of raw) {
    const p = normalizePath(e.path);
    if (!p) { dropped.push('empty path'); continue; }
    if (Buffer.byteLength(e.content, 'utf8') > maxBytes) { dropped.push(`${p}: exceeds ${maxBytes} bytes`); continue; }
    if (byPath.has(p)) { duplicates++; byPath.delete(p); } // re-add at the end → LAST version wins
    byPath.set(p, { path: p, content: e.content });
  }
  return { entries: [...byPath.values()], duplicates, dropped };
}

/** Backwards-compatible: returns entries array only. */
function parseFileBlocks(text, opts) {
  return parseFileBlocksDetailed(text, opts).entries;
}

module.exports = { parseFileBlocks, parseFileBlocksDetailed, cleanContent, normalizePath };
