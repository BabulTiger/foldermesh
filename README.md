# foldermesh 2.0

**Parallel folder-worker MCP server** — build a big project folder-by-folder *at the same time*. Every folder gets its own worker agent; folders run in parallel inside the same session, each worker **exits by itself (auto-close)** when its folder is written, and verification gates check the result.

Zero dependencies · Node ≥ 20 · MIT

```
fm_plan  →  fm_run  →  fm_wait  →  fm_verify  (fm_fix on failure)
 (task graph) (1 worker    (wait,       (8 gates:
              per folder,   collect)     coverage / ownership / files / syntax /
              deps first)                references / secrets / quality / tests)
```

## What is new in 2.0

| Area | v1.1 | v2.0 |
| --- | --- | --- |
| Tools | 9 | **12** (+ `fm_report`, `fm_recover`, `fm_doctor`) |
| Scheduling | flat list | **task graph** — `dependsOn`, `role`, `priority`; cycles rejected, dependents of a failed folder become `blocked` |
| Retries | none | **`maxAttempts`** (default 2 for api) with exponential backoff + full jitter, attempt history per worker |
| Provider limits | each worker fires freely (12+ → 429) | **shared cross-process rate limiter** (`rateMax` 8 default, `rateIntervalMs`, adaptive cap halves on 429, `Retry-After` cooldown, success streak restores cap) |
| Worker liveness | total timeout only | **heartbeat events + stall detection** (`stallMs`), streaming progress events |
| Crash safety | lost on restart | **`fm_recover`** re-queues workers left `running`/`queued`; run lock (`.foldermesh/runtime/run.lock`) allows one active run per root |
| Writes | direct write | **atomic write + backup** of overwritten files (`runs/<id>/backups/`), sha256 per file, unchanged files skipped |
| Prompt context | file names only | **existing folder content inlined**, upstream dependency summaries, role-specific rules (coder/tester/reviewer/docs/config) |
| Output parsing | `===FILE===` + headings | + `<file path="…">`, fenced blocks with `path=`/`title=`, duplicates keep last, size guard |
| Pre-write validation | JS/JSON | **JS/JSON/Python/Rust/Shell** through one shared validator (`src/validate.cjs`) |
| Verify gates | 5 | **8**: coverage, ownership, files, syntax, references (**ESM import/export + dynamic import + require + Python**), **secrets scan** (redacted), quality warnings (TODO/FIXME), optional `testCommand` |
| Observability | state.json | **events.jsonl** timeline, aggregated **metrics** (wallMs, speedup, tokens, cost, retries, rate-limited workers), `fm_report` |
| Diagnostics | `fm_health` | + **`fm_doctor`** (provider, checkers, plan, run, lock, limiter, recent errors, writability) |
| Parsing formats | 2 | 4 (see above) |

## Install / run

```bash
git clone https://github.com/BabulTiger/foldermesh.git
cd foldermesh
node scripts/selftest.cjs          # offline proof suite (mock workers, no API key needed)
node scripts/demo.cjs              # 6 folders in parallel (mock)
node bin/foldermesh.cjs doctor     # environment diagnosis
node src/server.cjs                # MCP stdio server
```

### MCP client config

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

Auto-detected from env — first key present wins:

| Env | Provider | Default model |
| --- | --- | --- |
| `NVIDIA_API_KEY` | NVIDIA NIM (`https://integrate.api.nvidia.com/v1`) | `nvidia/nemotron-3.5-super-vl-120b-a12b` (fallbacks: lightning-30b, nano-omni-30b) |
| `OPENROUTER_API_KEY` | OpenRouter | `nvidia/nemotron-3.5-super-vl:free` |
| `OPENAI_API_KEY` / `DEEPSEEK_API_KEY` / `GROQ_API_KEY` | respective OpenAI-compatible API | see `src/llm.cjs` |
| `FM_API_BASE` + `FM_API_KEY` | any OpenAI-compatible endpoint | `FM_MODEL` |

Tuning: `FM_MODEL`, `FM_FALLBACK_MODELS`, `FM_TIMEOUT_MS`, `FM_MAX_TOKENS`, `FM_RATE_MAX` (shared concurrency, default 8), `FM_RATE_INTERVAL_MS` (default 120), `FM_STALL_COOLDOWN_MS`.
Secrets are never printed; `fm_health` only reports `keyPresent: true/false`.

## MCP tools (12)

| Tool | What it does |
| --- | --- |
| `fm_plan` | Goal + folders → task graph: one brief per folder + `role`, `dependsOn`, `priority`. Explicit folders, auto-discovered dirs/workspaces, or LLM-suggested. Optional `dependsOn` map. Cycles rejected. Writes `.foldermesh/plan.json` + `CONTRACT.md`. |
| `fm_run` | Starts ONE worker process per folder in parallel respecting `dependsOn` + priority (up to 64 at once, bounded by `parallel`). Options: `worker`, `model`, `timeoutMs`, `only`, `maxFiles` (≤24), `maxAttempts`, `stallMs`, `maxTokensTotal`, `rateMax`, `rateIntervalMs`, `feedback`, `spec`, `contract`. |
| `fm_wait` | Blocks until every worker exited (auto-close) or timeout; returns per-folder status, files, bytes, wall time, counts, metrics. |
| `fm_status` | Live snapshot: counts (done/failed/timeout/cancelled/blocked/running/queued), attempts, pids, elapsed ms, files, metrics. |
| `fm_verify` | 8 gates — coverage, ownership, files, syntax, references, secrets, quality warnings, optional `testCommand`. Returns `passed`, `gates`, `issues`, `issueDetails`, `warnings`, `timings`. |
| `fm_fix` | Auto-heal: verify → attribute issues to folders → re-run ONLY those with feedback → verify (≤ `maxRounds`). |
| `fm_cancel` | Kill an active run (process tree kill) and release the run lock. |
| `fm_health` | Provider/model detected, scripts, checkers, model cooldowns, limiter state, plan/last run. |
| `fm_report` | Run metrics (wallMs, speedup, tokens, cost, retries, rate-limited workers), per-worker attempts/status/errors, event timeline; `list: true` lists recent runs. |
| `fm_recover` | Resume a crashed/interrupted run from disk state (re-queues workers left running/queued). |
| `fm_doctor` | Environment diagnosis: provider, checkers (python/rust/bash), root writable, plan, latest run, run lock, limiter, recent server errors. |
| `fm_guide` | Always-on usage contract text. |

### Tool call shape

```
fm_plan   { root: "/abs/project", goal: "SaaS dashboard with API, UI, tests, docs",
            folders: [{ folder: "src/core" }, { folder: "src/api", dependsOn: ["src/core"] },
                      { folder: "tests", role: "tester", dependsOn: ["src/api"] }],
            contract: "API: src/api/server.js exports createApp(); UI imports ../api/client.js …" }
fm_run    { root: "/abs/project", worker: "api", parallel: 8, maxAttempts: 2, rateMax: 8 }
fm_wait   { root: "/abs/project", timeoutMs: 600000 }
fm_verify { root: "/abs/project", testCommand: "npm test" }
```

On failure: `fm_fix { root }` or `fm_run { root, only: ["src/ui"] }`. On a crash: `fm_recover { root }`. After verify passes: continue normal wiring/tests/commit.

## Verification gates (v2)

1. **coverage** — every planned folder has a `done` worker and ≥1 non-empty file on disk.
2. **ownership** — every reported file lives inside a planned folder; worker violations reported.
3. **files** — files exist on disk and are non-empty (whole-project disk scan, not just the run record).
4. **syntax** — `node --check` (JS/CJS/MJS), `JSON.parse`, `python -m py_compile`, `rustc --emit=metadata` (dependency errors ignored, only syntax errors fail), `bash -n`.
5. **references** — relative `require()`, `import/export … from`, dynamic `import()`, Python `from .x import`; resolves `.js/.jsx/.ts/.tsx/.mjs/.cjs/.json/.vue/.svelte`, `index.*`, and TS-style `./x.js` → `./x.ts`.
6. **secrets** — hardcoded keys (private key blocks, `AKIA…`, `sk-…`, `ghp_…`, `xox…`, `AIza…`, `sk-ant-…`) FAIL the gate; values are redacted in issues; placeholders (`example`, `your_`, `xxx`, `dummy`) ignored.
7. **quality** — TODO/FIXME/`not implemented` reported as warnings (does not fail).
8. **tests** (optional) — `testCommand` runs inside the root; non-zero exit fails the gate.

## State on disk

```
<root>/.foldermesh/
  plan.json                    # planId, goal, contract, folders[{folder, brief, role, dependsOn, priority, status}], warnings
  CONTRACT.md
  latest-run.json
  runtime/run.lock             # one active run per root
  runtime/llm-limiter.json     # shared LLM gate (cap, active slots, cooldown, counters)
  runs/<runId>/
    state.json                 # full state + metrics
    events.jsonl               # run.start / worker.start / worker.retry / worker.done / run.finish …
    jobs/<slug>.a<N>.job.json  # exact job per attempt
    workers/<slug>.log         # worker stdout/stderr (json lines incl. heartbeats)
    workers/<slug>.result.json
    workers/<slug>.progress.json   # crash-safe progress after each round
    backups/<slug>/<path>      # original content of overwritten files
```

## Worker (v2)

- Child Node process per folder: `node src/worker.cjs <job.json>`.
- `api` worker: shared limiter → streaming LLM call → `===FILE: path===` (or `<file>`/fenced) blocks → per-language validation → backup → atomic write → progress file; continuation rounds on `finish_reason=length` (≤ 6 rounds, `maxFiles` and `maxTokensTotal` respected).
- Emits JSON-line events: `log`, `heartbeat`, `stream`, `round`, `result`.
- `mock` worker: deterministic 3 files per folder (offline tests/timing proof).
- Runner: dependency-aware scheduling, priority queue, per-attempt timeout, stall detection, retries with backoff, tree kill on cancel, run lock, events, metrics.

## Verified proof

- **v2.0 selftest** (`node scripts/selftest.cjs`): **72 passed, 0 failed** — util guards, parser (4 formats, dedupe, size guard), planner (dependsOn/roles/cycle rejection), 8-folder parallel run speedup ≥ 3×, auto-close, verify gates (JS/Python/Rust/ESM/secrets/quality/tests/no-run), dependency ordering + blocked propagation, retries (2 attempts then timeout), shared limiter (2 of 6 granted immediately, 429 → cap halves + cooldown, success restores cap), crash recovery, locks, atomic writes, run lock, report, doctor, MCP roundtrip (12 tools).
- **`--full`** adds a real LLM smoke (2 folders, NVIDIA `nvidia/nemotron-3.5-super-vl-120b-a12b`): **74 passed, 0 failed**; 2/2 folders done in 11.6 s, 6 files, verify PASS.
- **Real 4-folder parallel run** (v2, streaming + limiter, `rateMax: 4`): 4/4 done, wall 31.5 s vs sum 85.1 s (**2.7×**), 7 files, 7,853 tokens tracked, limiter `totalRequests: 4, total429: 0`, verify PASS, 10 events.
- CLI demo (`foldermesh demo`): 6 folders, wall ~0.8 s vs sum ~4.1 s (**~5.3×**), 18 files, verify PASS.

## Honest limits

- Parallel speedup is bounded by the **slowest** worker (longest LLM call) — 4 real workers finished in ~10–35 s wall, not 4× linearly.
- `fm_verify` checks syntax/references/secrets/coverage — **not business logic**. Pass `testCommand` or run your project's tests.
- Python/Rust/Shell checkers are skipped when the toolchain is not installed (reported in `gates.syntax.checkers`).
- The rate limiter is cooperative: any process that bypasses `src/llm.cjs` is not gated.
- Cost estimates use a small built-in price table (`FM_PRICE_JSON` override); free NVIDIA models report `costUsd: 0`.
- `failFast` is reserved (dependents of failed folders are blocked; independent folders still run).

## CLI

```
foldermesh serve                                                # MCP stdio server
foldermesh plan <root> --goal "..." --folders "src/api,src/ui,tests,docs" [--contract "..."] [--mode auto|llm|heuristic]
foldermesh run <root> [--worker api|mock] [--parallel N] [--timeout 180000] [--only "a,b"] [--contract "..."] [--wait]
foldermesh wait <root> [--run <runId>] [--timeout 600000]
foldermesh status <root> [--run <runId>]
foldermesh verify <root> [--run <runId>] [--test "<cmd>"]
foldermesh report <root> [--run <runId>] [--list]
foldermesh recover <root> [--run <runId>] [--wait]
foldermesh doctor [root]
foldermesh health
foldermesh demo [dir]
```

## v2.0 research base

Design decisions were checked against 10,999 harvested real pages (10,500 MDN + 499 targeted MCP spec / Node.js / JSON-RPC / TS / test-tool docs) fetched with WebHarvest v2.3 (`research/web10000`, `research/targeted-docs`, not committed — 1.89 GB on disk). Key sources: MCP specification pages (tools, transports, cancellation, progress), Node.js docs (`child_process`, `process`), JSON-RPC 2.0 specification, plus the earlier measured 429 ladder (8 workers clean / 12 → 429 on the free NVIDIA key) that motivated the shared limiter.

## License

MIT
