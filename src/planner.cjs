'use strict';
/**
 * foldermesh/planner.cjs — turns a goal + folder list into a per-folder plan.
 * Every folder becomes one independent task: { folder, brief }.
 * Folders come from: explicit list → auto-discovered top-level dirs → LLM suggestion → default scaffold.
 */
const fs = require('fs');
const path = require('path');
const U = require('./util.cjs');
const llm = require('./llm.cjs');

const RESERVED = new Set(['.git', '.foldermesh', 'node_modules', 'dist', 'build', 'coverage', '.next', '.cache', '.venv', 'venv']);
const DEFAULT_FOLDERS = ['src', 'tests', 'docs', 'config'];

function discoverFolders(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !RESERVED.has(d.name) && !d.name.startsWith('.'))
      .map((d) => d.name).sort();
  } catch { return []; }
}

function heuristicBrief(folder, goal) {
  const g = (goal || '').trim() || 'the project';
  return `Build the "${folder}" folder for: ${g}. Write complete, working, production-quality files for this folder only (code, config, docs or tests as appropriate). Add a README.md inside the folder explaining its contents and how it connects to the rest of the project. Do not touch any other folder.`;
}

function normalizeFolders(rawFolders) {
  const out = [];
  const seen = new Set();
  for (const item of rawFolders || []) {
    const isObj = item && typeof item === 'object';
    const name = U.cleanFolderName(isObj ? item.folder || item.name : item);
    if (!name) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ folder: name, brief: isObj && item.brief ? String(item.brief).trim() : '' });
  }
  return out;
}

function parseJsonLoose(text) {
  if (!text) return null;
  let t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf('{'); const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  const c = t.indexOf('['); const d = t.lastIndexOf(']');
  if (c >= 0 && d > c) { try { return JSON.parse(t.slice(c, d + 1)); } catch {} }
  return null;
}

async function askFoldersFromLLM(goal, model) {
  const cfg = llm.detectConfig();
  if (!cfg) return null;
  const reply = await llm.chat([
    { role: 'system', content: 'You are a software architect. Reply with ONLY a JSON array of relative folder paths (max 24) needed for the project. No prose, no markdown.' },
    { role: 'user', content: `Project goal: ${goal}\nReturn the folder list as a JSON array of strings (e.g. ["src/api","src/ui","tests","docs"]).` },
  ], { model, maxTokens: 600, timeoutMs: 60000, retries: 1 });
  const parsed = parseJsonLoose(reply.text);
  if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
  return null;
}

async function askBriefsFromLLM(goal, folders, model) {
  const cfg = llm.detectConfig();
  if (!cfg) return {};
  const reply = await llm.chat([
    { role: 'system', content: 'You write precise folder build briefs for parallel coding agents. Reply with ONLY a JSON object mapping folder -> brief (1-2 sentences: what files/rules this folder must deliver and its boundary). No prose, no markdown.' },
    { role: 'user', content: `Project goal: ${goal}\nFolders: ${JSON.stringify(folders.map((f) => f.folder))}\nReturn JSON object {"folder":"brief"}.` },
  ], { model, maxTokens: 1500, timeoutMs: 90000, retries: 1 });
  const parsed = parseJsonLoose(reply.text);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

/**
 * buildPlan({root, goal, folders?, mode?, model?, maxFolders?})
 * mode: "auto" (default) → use LLM when configured + available, else heuristic; "heuristic" → never call LLM; "llm" → require LLM.
 */
async function buildPlan(opts = {}) {
  const root = path.resolve(String(opts.root || process.cwd()));
  U.ensureDir(root);
  const goal = String(opts.goal || '').trim();
  const mode = ['auto', 'llm', 'heuristic'].includes(opts.mode) ? opts.mode : 'auto';
  const maxFolders = U.clampInt(opts.maxFolders, 1, 64, 24);
  const cfg = llm.detectConfig();
  const canLLM = mode !== 'heuristic' && !!cfg && !!cfg.apiKey;
  if (mode === 'llm' && !canLLM) throw new Error('mode=llm requires a configured AI provider (NVIDIA_API_KEY / FM_API_KEY / FM_API_BASE…)');

  let source;
  let list = normalizeFolders(opts.folders);
  if (list.length) {
    source = 'explicit';
  } else {
    const found = discoverFolders(root);
    if (found.length) { list = found.map((f) => ({ folder: f, brief: '' })); source = 'discovered'; }
    else if (canLLM && goal) {
      try { const asked = await askFoldersFromLLM(goal, opts.model); if (asked && asked.length) { list = normalizeFolders(asked); source = 'llm'; } } catch (e) { source = 'llm-failed:' + e.message.slice(0, 120); }
    }
    if (!list.length) { list = DEFAULT_FOLDERS.map((f) => ({ folder: f, brief: '' })); source = 'default'; }
  }
  if (list.length > maxFolders) list = list.slice(0, maxFolders);

  // briefs
  const needBrief = list.filter((f) => !f.brief);
  let llmBriefs = {};
  if (needBrief.length && canLLM && goal) {
    try { llmBriefs = await askBriefsFromLLM(goal, list, opts.model); } catch (e) { llmBriefs = {}; }
  }
  for (const f of list) {
    if (!f.brief) {
      const lb = llmBriefs[f.folder] || llmBriefs[f.folder + '/'];
      f.brief = (typeof lb === 'string' && lb.trim()) ? lb.trim() : heuristicBrief(f.folder, goal);
    }
  }

  // Optional shared contract: every worker must follow the same interfaces/exports.
  let contract = opts.contract ? String(opts.contract).trim() : '';
  if (!contract && canLLM && goal && mode !== 'heuristic') {
    try {
      const reply = await llm.chat([
        { role: 'system', content: 'You write a short shared interface contract for parallel coding agents. Reply with plain text only (max 15 lines): module paths, exported names/signatures, CLI commands, file paths, data formats that every folder must agree on. No prose intro.' },
        { role: 'user', content: `Project goal: ${goal}\nFolders: ${JSON.stringify(list.map((f) => f.folder))}\nWrite the shared contract now.` },
      ], { model: opts.model, maxTokens: 500, timeoutMs: 60000, retries: 1 });
      contract = String(reply.text || '').trim().slice(0, 1800);
    } catch (e) { contract = ''; }
  }

  const plan = {
    planId: U.uid('plan'),
    root, goal, mode, source,
    contract,
    createdAt: U.nowIso(),
    folders: list.map((f) => ({ folder: f.folder, brief: f.brief, status: 'pending' })),
  };
  plan.count = plan.folders.length;
  const fmDir = path.join(root, '.foldermesh');
  U.ensureDir(fmDir);
  U.writeJsonAtomic(path.join(fmDir, 'plan.json'), plan);
  if (contract) { try { fs.writeFileSync(path.join(fmDir, 'CONTRACT.md'), contract + '\n', 'utf8'); } catch {} }
  return plan;
}

function loadPlan(root) {
  return U.readJson(path.join(path.resolve(root), '.foldermesh', 'plan.json'), null);
}

module.exports = { buildPlan, loadPlan, discoverFolders, heuristicBrief, normalizeFolders, parseJsonLoose, DEFAULT_FOLDERS };
