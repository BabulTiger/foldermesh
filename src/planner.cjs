'use strict';
/**
 * foldermesh/planner.cjs (v2.0) — turns a goal + folder list into a task graph.
 * Every folder becomes one task: { folder, brief, role, dependsOn, priority }.
 * Folders come from: explicit list → auto-discovered dirs/workspaces → LLM suggestion → default scaffold.
 * The graph is validated: unknown dependencies are dropped with a warning, cycles are rejected.
 */
const fs = require('fs');
const path = require('path');
const U = require('./util.cjs');
const llm = require('./llm.cjs');

const RESERVED = new Set(['.git', '.foldermesh', 'node_modules', 'dist', 'build', 'coverage', '.next', '.cache', '.venv', 'venv', 'research', '__pycache__', '.turbo']);
const DEFAULT_FOLDERS = ['src', 'tests', 'docs', 'config'];
const ROLES = ['coder', 'tester', 'reviewer', 'docs', 'config'];
const WORKSPACE_PARENTS = ['packages', 'apps', 'services', 'libs'];

function inferRole(folder, explicit) {
  if (explicit && ROLES.includes(explicit)) return explicit;
  const f = String(folder).toLowerCase();
  const last = f.split('/').pop();
  if (/(^|\/)(tests?|spec|__tests__|e2e)(\/|$)/.test(f) || /\.(test|spec)$/.test(last)) return 'tester';
  if (/(^|\/)docs?(\/|$)/.test(f) || last === 'readme') return 'docs';
  if (/(^|\/)(config|configs|\.github|infra|deploy|ci)(\/|$)/.test(f)) return 'config';
  if (/(^|\/)review/.test(f)) return 'reviewer';
  return 'coder';
}

function discoverFolders(root) {
  const out = [];
  try {
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory() || RESERVED.has(d.name) || d.name.startsWith('.')) continue;
      out.push(d.name);
      if (WORKSPACE_PARENTS.includes(d.name)) {
        try {
          for (const w of fs.readdirSync(path.join(root, d.name), { withFileTypes: true })) {
            if (w.isDirectory() && !RESERVED.has(w.name) && !w.name.startsWith('.')) out.push(d.name + '/' + w.name);
          }
        } catch {}
      }
    }
  } catch {}
  return out.sort();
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
    let name = '';
    try { name = U.cleanFolderName(isObj ? (item.folder || item.name) : item); } catch { continue; }
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const deps = Array.isArray(isObj && item.dependsOn) ? item.dependsOn : (typeof (isObj && item.dependsOn) === 'string' ? [item.dependsOn] : []);
    out.push({
      folder: name,
      brief: isObj && item.brief ? String(item.brief).trim() : '',
      role: inferRole(name, isObj && item.role),
      dependsOn: deps.map((d) => String(d || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')).filter(Boolean).filter((d) => d !== name),
      priority: isObj && Number.isFinite(Number(item.priority)) ? Number(item.priority) : 0,
      maxFiles: isObj && item.maxFiles ? U.clampInt(item.maxFiles, 1, 24, 8) : null,
    });
  }
  return out;
}

/** Validate dependency graph: drop unknown deps (warnings), reject cycles (throws). */
function validateGraph(list) {
  const warnings = [];
  const names = new Set(list.map((f) => f.folder));
  for (const f of list) {
    const unknown = f.dependsOn.filter((d) => !names.has(d));
    if (unknown.length) warnings.push(`${f.folder}: ignored unknown dependsOn ${JSON.stringify(unknown)}`);
    f.dependsOn = f.dependsOn.filter((d) => names.has(d));
  }
  // DFS cycle detection
  const state = new Map(); // 0 unvisited, 1 visiting, 2 done
  const stack = [];
  const visit = (name, trail) => {
    state.set(name, 1); stack.push(name);
    const f = list.find((x) => x.folder === name);
    for (const d of (f ? f.dependsOn : [])) {
      if (state.get(d) === 1) {
        const cycle = trail.concat(name, d);
        throw new Error('dependency cycle detected: ' + cycle.join(' → '));
      }
      if (!state.get(d)) visit(d, trail.concat(name));
    }
    state.set(name, 2); stack.pop();
  };
  for (const f of list) if (!state.get(f.folder)) visit(f.folder, []);
  return warnings;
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

function autoContract(list) {
  const lines = ['Shared interface contract (auto-generated, edit or pass contract to override):'];
  for (const f of list) lines.push(`- ${f.folder} [${f.role}]${f.dependsOn.length ? ' depends on ' + f.dependsOn.join(', ') : ''}`);
  lines.push('- Every folder exports its public API from its README.md "Exports" section.');
  lines.push('- No folder writes outside its own directory.');
  return lines.join('\n');
}

/**
 * buildPlan({root, goal, folders?, mode?, model?, maxFolders?, contract?, dependsOn?})
 * mode: "auto" (LLM when configured) | "heuristic" (never call LLM) | "llm" (require LLM)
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
  if (list.length) source = 'explicit';
  else {
    const found = discoverFolders(root);
    if (found.length) { list = normalizeFolders(found); source = 'discovered'; }
    else if (canLLM && goal) {
      try { const asked = await askFoldersFromLLM(goal, opts.model); if (asked && asked.length) { list = normalizeFolders(asked); source = 'llm'; } } catch (e) { source = 'llm-failed:' + String(e.message || '').slice(0, 120); }
    }
    if (!list.length) { list = normalizeFolders(DEFAULT_FOLDERS); source = 'default'; }
  }
  if (list.length > maxFolders) list = list.slice(0, maxFolders);

  // optional top-level dependsOn map: { "tests": ["src/api"] }
  if (opts.dependsOn && typeof opts.dependsOn === 'object') {
    for (const f of list) {
      const d = opts.dependsOn[f.folder];
      if (d) f.dependsOn = [].concat(d).map(String);
    }
  }
  const warnings = validateGraph(list);

  const needBrief = list.filter((f) => !f.brief);
  let llmBriefs = {};
  if (needBrief.length && canLLM && goal) {
    try { llmBriefs = await askBriefsFromLLM(goal, list, opts.model); } catch { llmBriefs = {}; }
  }
  for (const f of list) {
    if (!f.brief) {
      const lb = llmBriefs[f.folder] || llmBriefs[f.folder + '/'];
      f.brief = (typeof lb === 'string' && lb.trim()) ? lb.trim() : heuristicBrief(f.folder, goal);
    }
  }

  let contract = opts.contract ? String(opts.contract).trim() : '';
  if (!contract && canLLM && goal && mode !== 'heuristic') {
    try {
      const reply = await llm.chat([
        { role: 'system', content: 'You write a short shared interface contract for parallel coding agents. Reply with plain text only (max 15 lines): module paths, exported names/signatures, CLI commands, file paths, data formats that every folder must agree on. No prose intro.' },
        { role: 'user', content: `Project goal: ${goal}\nFolders: ${JSON.stringify(list.map((f) => f.folder))}\nWrite the shared contract now.` },
      ], { model: opts.model, maxTokens: 500, timeoutMs: 60000, retries: 1 });
      contract = String(reply.text || '').trim().slice(0, 1800);
    } catch { contract = ''; }
  }
  if (!contract) contract = autoContract(list);

  const plan = {
    planId: U.uid('plan'),
    version: 2,
    root, goal, mode, source, contract, warnings,
    createdAt: U.nowIso(),
    folders: list.map((f) => ({
      folder: f.folder, brief: f.brief, role: f.role, dependsOn: f.dependsOn, priority: f.priority,
      maxFiles: f.maxFiles, status: 'pending',
    })),
  };
  plan.count = plan.folders.length;
  const fmDir = path.join(root, '.foldermesh');
  U.ensureDir(fmDir);
  U.writeJsonAtomic(path.join(fmDir, 'plan.json'), plan);
  if (contract) { try { U.writeFileAtomic(path.join(fmDir, 'CONTRACT.md'), contract + '\n'); } catch {} }
  return plan;
}

function loadPlan(root) {
  return U.readJson(path.join(path.resolve(root), '.foldermesh', 'plan.json'), null);
}

module.exports = { buildPlan, loadPlan, discoverFolders, heuristicBrief, normalizeFolders, validateGraph, parseJsonLoose, inferRole, DEFAULT_FOLDERS, ROLES };
