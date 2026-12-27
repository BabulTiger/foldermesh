'use strict';
/** foldermesh/parse.cjs — tolerant parser for LLM folder output (`===FILE: path===` blocks). */

function cleanContent(raw) {
  let c = String(raw || '').replace(/\r\n/g, '\n');
  c = c.replace(/^[ \t]*===END===[ \t]*$/gm, '');
  c = c.replace(/^\n+/, '').replace(/\s+$/, '') + '\n';
  c = c.replace(/^```[a-zA-Z0-9_+-]*\n/, '');
  c = c.replace(/\n```\s*\n?$/, '\n');
  return c;
}

/**
 * Every `===FILE: path===` marker starts a file. Content runs until the NEXT marker,
 * a closing `===END===`, or end of text. (Models often omit the closing marker between files.)
 * Falls back to `### FILE: path` headings if no `===FILE:` marker exists.
 */
function parseFileBlocks(text) {
  const src = String(text || '').replace(/\r\n/g, '\n');
  const entries = [];
  const marker = /^[ \t]*(?:\*\*)?===FILE:\s*(.+?)\s*===(?:\*\*)?[ \t]*$/gm;
  const hits = [...src.matchAll(marker)];
  if (!hits.length) {
    const alt = [...src.matchAll(/^[ \t]*#{1,4}\s*FILE:\s*(.+?)\s*$/gm)];
    for (let i = 0; i < alt.length; i++) {
      const start = alt[i].index + alt[i][0].length;
      const end = i + 1 < alt.length ? alt[i + 1].index : src.length;
      const p = alt[i][1].trim().replace(/^["'`]|["'`]$/g, '');
      if (p) entries.push({ path: p, content: cleanContent(src.slice(start, end)) });
    }
    return entries;
  }
  for (let i = 0; i < hits.length; i++) {
    const start = hits[i].index + hits[i][0].length;
    const end = i + 1 < hits.length ? hits[i + 1].index : src.length;
    const p = hits[i][1].trim().replace(/^["'`]|["'`]$/g, '').replace(/^\.\//, '');
    if (!p) continue;
    entries.push({ path: p, content: cleanContent(src.slice(start, end)) });
  }
  return entries;
}

module.exports = { parseFileBlocks, cleanContent };
