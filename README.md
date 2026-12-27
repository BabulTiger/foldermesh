# foldermesh

**Parallel folder-worker MCP server** — build a big project folder-by-folder *at the same time*. Every folder gets its own worker agent, all folders run in parallel inside the same session, each worker **exits by itself (auto-close)** when its folder is written, and verification gates check the result.

Zero dependencies · Node ≥ 20 · Public domain? No — MIT.

```
fm_plan  →  fm_run  →  fm_wait  →  fm_verify
 (folders)   (1 worker     (wait for     (coverage, ownership,
             per folder,    auto-close,   files-on-disk,
             all at once)   collect)      syntax)
```

## v1.1.0 — permanent fixes after real-world use + million-line mode

| Problem seen in v1.0 | Permanent fix (v1.1) |
| --- | --- |
| Worker output cut at token limit (truncated files) | **continuation loop**: `finish_reason=length` → next round writes only the NEXT files (dedup, ≤4 rounds, `maxFiles` respected); broken files rejected pre-write |
| Worker referenced files that didn't exist (`require('../lib/health')`) | **`existingFiles`** (list of real project files) added to every worker prompt + new **references** verify gate (`require('./x')`, Python `from .x import` missing → FAIL) |
| Syntax gate only checked JS/JSON (Python/Rust errors slipped) | language-aware **syntax gate**: JS `node --check`, JSON parse, Python `py_compile`, Rust `rustc --emit=metadata`, shell `bash -n`; verifies **whole project on disk**, not just the last run record |
| No automatic recovery | new tool **`fm_fix`** — verify → attribute issues to folders → re-run only those workers with **feedback** in the prompt → re-verify (≤ `maxRounds`, default 2) |
| MCP entry vanished when the app rewrote `opencode.json` | `scripts/register-mcp.cjs` (idempotent, backs up) + `scripts/mcp-guard.cjs` (watches the config every 5 s, re-registers `foldermesh` if dropped; log `~/.foldermesh/mcp-guard.log`) |
| Server could die silently | `uncaughtException` / `unhandledRejection` → logged to `~/.foldermesh/server-error.log`, server keeps running |

**1M-line mode — `fm_bulk`** (tool, or `npm run bulk -- <outDir>`): deterministic spec-driven codegen — 770 resources × 12 operations = 9,240 endpoints × **12 languages** (JS, TS, Python, Go, Java, C#, PHP, Ruby, Rust, Kotlin, Swift, Dart), **one child process per language in parallel**.

Measured on this machine (27 Dec 2026): **1,498,892 lines · 9,278 files · 7.824 s wall** (12 parallel) = 191,576 lines/s ≈ 11.49M lines/min.

Math: baseline 1,000,000 lines = 1 hour (3600 s); at 50× → `3600 / 50 = 72 s` (1.2 min). Our bulk run generated the equivalent of 1.5M lines in 7.8 s → **≈690× the 1-hour baseline** (≈5.2 s per 1M lines, ~13.8× faster than the 50× target).

Tools now: **10** — `fm_plan`, `fm_run`, `fm_wait`, `fm_status`, `fm_verify`, `fm_fix`, `fm_bulk`, `fm_cancel`, `fm_health`, `fm_guide`.

## Why

A single agent writes folders one after another: 20 folders = 20 sequential writing passes. **foldermesh gives every folder its own worker process at the same time** — no manual sub-agent launching, no waiting for folder A before folder B starts. Workers own exactly one folder, cannot write outside it, and close themselves as soon as the folder is done.

## Install / run

```bash
git clone https://github.com/BabulTiger/foldermesh.git
cd foldermesh
node scripts/selftest.cjs          # offline proof suite (mock workers, no API key needed)
node scripts/demo.cjs              # 6 folders in parallel (mock)
node scripts/demo-real.cjs         # REAL LLM proof: 4 folders, 4 parallel workers
node src/server.cjs                # MCP stdio server
```

### MCP client config (Freecode / opencode / Claude Desktop style)

```json
{
  "mcp": {
    "servers": {
      "foldermesh": {
        "type": "local",
        "command": ["C:\\Program Files\\nodejs\\node.exe", "C:\\path\\to\\foldermesh\\src\\server.cjs"],
        "codemode": true,
        "timeout": { "startup": 15000, "catalog": 10000, "execution": 120000 }
      }
    }
  }
}
```

### AI provider (for `worker: "api"`)

Auto-detected from env — **first key present wins**:

| Env | Provider | Default model |
| --- | --- | --- |
| `NVIDIA_API_KEY` | NVIDIA NIM (`https://integrate.api.nvidia.com/v1`) | `nvidia/nemotron-3.5-super-vl-120b-a12b` (fallbacks: lightning-30b, nano-omni-30b) |
| `OPENROUTER_API_KEY` | OpenRouter | `nvidia/nemotron-3.5-super-vl:free` |
| `OPENAI_API_KEY` / `DEEPSEEK_API_KEY` / `GROQ_API_KEY` | respective OpenAI-compatible API | see `src/llm.cjs` |
| `FM_API_BASE` + `FM_API_KEY` | any OpenAI-compatible endpoint | `FM_MODEL` |

Overrides: `FM_MODEL`, `FM_FALLBACK_MODELS` (comma list), `FM_TIMEOUT_MS` (default 120000), `FM_MAX_TOKENS` (default 6000 per worker call), `FM_PROVIDER`.
Secrets are never printed; `fm_health` only reports `keyPresent: true/false`.

## MCP tools (8)

| Tool | What it does |
| --- | --- |
| `fm_plan` | Turn a goal + folder list into a plan: one brief per folder. `folders` explicit, or auto-discovered, or LLM-suggested. Optional `contract` = shared interface every folder must follow. Saves `.foldermesh/plan.json` (+ `CONTRACT.md`). |
| `fm_run` | **Starts ONE worker process per folder, all in parallel** (default: all folders at once, up to 64). `worker: "api"` = real LLM writers, `"mock"` = offline deterministic worker. Optional `only: [...]` to re-run just failed folders. |
| `fm_wait` | Blocks until every worker has exited (auto-close) or timeout; returns per-folder status, files, bytes, wall time, counts. |
| `fm_status` | Live snapshot of the current/latest run (counts, pids, elapsed ms, files). |
| `fm_verify` | Gates: **coverage** (every planned folder done with ≥1 file) · **ownership** (files only in their own folder; cross-folder writes rejected) · **files** (exist on disk, non-empty) · **syntax** (`node --check` for JS, `JSON.parse` for JSON). |
| `fm_cancel` | Kill an active run (workers marked cancelled). |
| `fm_health` | Provider/model detected, worker script present, node version, plan/last run for a root. |
| `fm_guide` | The always-on usage contract text. |

### Tool call shape (what an agent does)

```
fm_plan   { root: "/abs/project", goal: "SaaS dashboard with API, UI, tests, docs",
            folders: ["src/api","src/ui","tests","docs"],
            contract: "API: src/api/server.js exports createApp(); UI imports ../api/client.js …" }
fm_run    { root: "/abs/project", worker: "api", parallel: 4, timeoutMs: 180000 }
fm_wait   { root: "/abs/project", timeoutMs: 600000 }
fm_verify { root: "/abs/project" }
```

On failure: `fm_run { root, only: ["src/ui"] }` re-runs only that folder. On success: continue normal work (wire, test, commit).

## Always-on rule for agents

Add this block to the agent's system/AGENTS.md so the agent always uses foldermesh (also shipped in `docs/ALWAYS-ON.md`):

> **FOLDERMESH — ALWAYS ON.** Any project/coding task that touches **2 or more folders** (or a new project scaffold, or generating multiple files per folder) MUST be done with foldermesh: `fm_plan → fm_run → fm_wait → fm_verify` from the MCP server named `foldermesh`. Do NOT write folders one-by-one yourself and do NOT launch chat subagents for it — foldermesh gives every folder its own worker, in parallel, in this same session; workers auto-close when done. After `fm_verify` passes, continue with wiring/tests. Single-file or single-folder fixes can be done directly.

The MCP server also returns this contract in its `initialize.instructions`, in `fm_guide`, and in every tool description.

## What a folder worker is

- A child Node process: `node src/worker.cjs <job.json>` — one per folder.
- `api` worker: calls the configured LLM with the folder brief + project goal + optional spec + **shared contract**, parses `===FILE: path===` blocks (tolerant parser: also handles missing `===END===`, code fences, `### FILE:` headings), validates **every path stays inside its own folder**, pre-checks **syntax before writing** (truncated/broken JS/JSON is dropped, not written), writes files, writes `workers/<slug>.result.json`, and **exits** (`process.exitCode`, natural exit).
- Retries once if the model hit the token limit (`finish_reason=length`) with a "fewer, smaller files" instruction.
- `mock` worker: writes 3 deterministic files into its folder (offline tests, timing proof).
- Runner enforces per-worker timeout (kills worker → status `timeout`), persists state after every transition, and marks the run finished when every worker has exited.

## State on disk

```
<root>/.foldermesh/
  plan.json                  # planId, goal, contract, folders[{folder, brief, status, files, lastRunId}]
  CONTRACT.md                # shared contract text (if provided)
  latest-run.json            # pointer to latest runId
  runs/<runId>/
    state.json               # full state: workers, statuses, pids, files, ok, wallMs
    jobs/<slug>.job.json     # the exact job passed to each worker
    workers/<slug>.log       # worker stdout/stderr (json lines)
    workers/<slug>.result.json
```

## Verified proof (22–27 Dec 2026, Node v24.18.0, Windows)

- `node scripts/selftest.cjs` → **34 passed, 0 failed** (5.6 s): util traversal guards, planner, 8-folder parallel run (wall 806 ms vs sum 4,986 ms → **6.19× speedup**), auto-close (all 8 exit 0, no children left), verify PASS + negative tests (broken JS fails, fixed passes), partial `only[]` re-run, timeout kill, cancel, and full **MCP stdio roundtrip** (initialize → tools/list → fm_guide → fm_health → fm_plan → fm_run → fm_wait → fm_status → fm_verify).
- CLI demo (`foldermesh demo`): 6 folders, wall 701 ms vs sum 3,609 ms → **5.15×**, 18 files, verify PASS, all workers closed.
- **Real LLM proof** (`node scripts/demo-real.cjs`, NVIDIA `nvidia/nemotron-3.5-super-vl-120b-a12b`): 4 folders (`src/core`, `src/cli`, `tests`, `docs`) with a shared contract → **4/4 done, wall 20,909 ms vs sum 55,340 ms → 2.65× speedup**, 9 files / 11,031 bytes, verify PASS (coverage 4/4, ownership, syntax 4 checked), every worker exited 0. Output kept in `examples/real-run/`.
- Earlier un-contracted real run: 4 folders, wall 34,652 ms vs sum 73,002 ms → 2.1×; and a 30.97 s run (2.21×). The generated CLI in `examples/real-run` works (`put/get/list/del` per contract).

## Honest limits

- Parallel speedup is bounded by the **slowest** worker (longest LLM call), plus model/provider latency — 4 workers finished in 10–35 s wall in our runs, not 4× faster linearly.
- Output quality depends on the worker model. In our un-contracted real run, folders drifted on interfaces (tests expected a slightly different API); passing `contract` fixed interop for the CLI. Generated `tests/store.test.js` still had a teardown `unlinkSync` ENOENT in the test code itself (model bug — `fm_verify` does not run project tests, only syntax/coverage/ownership).
- `openrouter` free tier / some NVIDIA models can rate-limit or hang under parallel load; timeout kills them (`status: timeout`) and `only[]` re-runs them.
- `fm_verify` checks syntax, not semantics: it will not tell you the business logic is right or that tests pass. Run your project's tests after it.
- No Windows-service/persistence manager: workers live for one run and exit.

## CLI

```
foldermesh serve                                      # MCP stdio server
foldermesh plan <root> --goal "..." --folders "src/api,src/ui,tests,docs" [--contract "..."] [--mode auto|llm|heuristic]
foldermesh run <root> [--worker api|mock] [--parallel N] [--timeout 180000] [--only "a,b"] [--contract "..."] [--wait]
foldermesh wait <root> [--run <runId>] [--timeout 600000]
foldermesh status <root> [--run <runId>]
foldermesh verify <root> [--run <runId>]
foldermesh health
foldermesh demo [dir]
```

## License

MIT
