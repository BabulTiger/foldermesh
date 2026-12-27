# Changelog

## 2.0.0 — 2026-12-27 (production upgrade)

Researched against 10,999 harvested pages (10,500 MDN + 499 MCP spec / Node.js / JSON-RPC / TS / test-tool docs). 74/74 selftest checks incl. real LLM run.

**New tools (12 total)**
- `fm_report` — run metrics (wallMs, speedup, tokens, cost, retries, rate-limited workers), per-worker attempts/errors, event timeline, `list` of recent runs.
- `fm_recover` — resume a crashed/interrupted run from disk state (re-queues workers left running/queued).
- `fm_doctor` — environment diagnosis: provider, checkers, root writable, plan, latest run, run lock, limiter, recent server errors.

**Scheduling (`src/runner.cjs`, `src/planner.cjs`)**
- Task graph: folders accept `dependsOn`, `role` (coder/tester/reviewer/docs/config), `priority`, `maxFiles`. Top-level `dependsOn` map in `fm_plan`. Cycles rejected with the cycle path; unknown deps dropped with a warning.
- Dependents wait for upstream `done`; upstream failure marks dependents `blocked` (recursively). Queue is priority-ordered.
- Retries: `maxAttempts` (default 2 api / 1 mock, max 5) with exponential backoff + full jitter; attempt history and job file per attempt.
- Stall detection (`stallMs`): kills workers that emit no heartbeat/stdout activity.
- Run lock (`.foldermesh/runtime/run.lock`): one active run per root, stale locks auto-broken.
- Tree kill on cancel (Windows `taskkill /T /F`, POSIX SIGTERM → SIGKILL).
- Structured `events.jsonl`, aggregated `metrics`, `report()`, `listRuns()`.

**Shared LLM gate (`src/ratelimit.cjs`, `src/llm.cjs`)**
- Cross-process limiter in `.foldermesh/runtime/llm-limiter.json`: max concurrent requests (`rateMax` 8 default, env `FM_RATE_MAX`), minimum gap (`rateIntervalMs`), lease expiry, dead-pid pruning.
- HTTP 429 → cooldown for ALL workers (Retry-After respected) + adaptive cap halves; 4-success streak restores cap.
- Per-model cooldown after fatal errors (`.foldermesh/model-health.json`), model fallback chain, streaming (SSE) with `onDelta`, normalized usage + cost estimate table, AbortController timeouts.

**Worker (`src/worker.cjs`)**
- Heartbeat events every `heartbeatMs`, streaming progress events, `progress.json` after every round (crash-safe).
- Prompt now inlines the folder's existing file content, upstream dependency summaries and role-specific rules.
- Atomic writes + backups of overwritten files + sha256 per file; unchanged files skipped.
- Pre-write validation through shared `src/validate.cjs` (JS/JSON/Python/Rust/Shell).
- Parser v2 (`src/parse.cjs`): `===FILE===`, `<file path>`, headings, fenced blocks with `path=`/`title=`; duplicates keep last; size guard.

**Verification (`src/verify.cjs`)**
- ESM-aware reference gate (import/export-from, dynamic import, require, Python relative) with extension/index resolution.
- Secrets scan (redacted issues, placeholder-aware) — fails the gate.
- Quality warnings (TODO/FIXME/not implemented), optional `testCommand` gate, structured `issueDetails`, per-gate timings, no-run returns structured FAIL instead of throwing.

**Fixed**
- `maybeFinish` always set status 'finished' (dead ternary).
- `verify` crashed when no run existed.
- `collectRun` disk fallback mis-attributed nested folder paths.
- Missing `WATER_LEVEL`-class export bugs (see openworld) unrelated; here: `snapshot()` dropped usage/metrics/attempts.
- `fm_run` with missing root silently used cwd — now requires `root`.

**Tests**
- selftest 42 → **72 checks** (74 with `--full` real LLM): parser v2, dependency order/blocked/cycle, retries, limiter (cap/cooldown/restore), recovery, ESM refs, secrets, quality, tests gate, locks, atomic write, run lock, report, doctor, health, 12-tool MCP roundtrip.

## Unreleased — fm_bulk removed

- Removed the `fm_bulk` tool and its implementation: `src/bulk.cjs` + `src/codegen/` + MCP tool entry/guide line + `npm run bulk` script.
- Removed its tests: selftest section `[K] bulk codegen` (4 checks) and the `fm_bulk` check in `scripts/mcp-smoke.cjs` (tools/list now asserts 9 tools).
- Parallel folder-worker tools are unchanged: `fm_plan`, `fm_run`, `fm_wait`, `fm_status`, `fm_verify`, `fm_fix`, `fm_cancel`, `fm_health`, `fm_guide` (9 tools).

## 1.1.0 — 2026-12-27 (permanent fixes + million-line mode)

Problems found while using v1.0.0 on a real multi-folder project, and the permanent fixes:

- **Truncated worker output** (files cut at the token limit, e.g. a 29 KB test file, conftest.py): worker now runs a **continuation loop** — when the model stops with `finish_reason = length`, the next round asks only for the NEXT files (dedup by path, up to 4 rounds, `maxFiles` respected). Broken/truncated files are still rejected before writing.
- **Workers referenced modules that never existed** (`req('../lib/health')`, missing files): every worker prompt now includes the **list of existing project files** (relative paths, up to 300) + the shared contract, and a new verify gate **references** fails the run when a relative `require('./x')` or Python `from .x import` points to a missing file.
- **Syntax gate was JS/JSON only** (Python + Rust errors slipped through): `fm_verify` is now **language-aware** — Python `py_compile` (python/python3), Rust `rustc --emit=metadata`, shell `bash -n`, plus whole-project disk scan (all files in planned folders, not just the last run record).
- **No automatic recovery**: new tool **`fm_fix`** — re-verify, attribute every issue to its folder, re-run ONLY those folders with the verification feedback injected into the prompt, re-verify; up to `maxRounds` (default 2).
- **Worker didn't know what other folders had produced** → wrong imports / contract drift: `existingFiles` context added to every job.
- **MCP disappeared after the app rewrote opencode.json** (Freecode reset dropped third-party MCP entries): new `scripts/register-mcp.cjs` (idempotent, backup) and `scripts/mcp-guard.cjs` (watches the config every 5 s and re-registers `foldermesh` if it was dropped; log in `~/.foldermesh/mcp-guard.log`).
- **Server crash safety**: `uncaughtException` / `unhandledRejection` are logged to `~/.foldermesh/server-error.log` and the server keeps serving.
- **1M+ lines by itself**: new tool **`fm_bulk`** + `src/bulk.cjs` + `src/codegen/` — deterministic spec-driven codegen (770 resources × 12 ops = 9,240 endpoints × 12 languages) running **one child process per language in parallel**.
  - Measured (this machine, 27 Dec 2026): **1,498,892 lines / 9,278 files in 7.824 s** (12 languages parallel, 191,576 lines/s ≈ 11.49M lines/min).
  - Math: baseline 1,000,000 lines = 1 hour (3600 s) → at 50× = 72 s (1.2 min). Our run did the equivalent of 1.5M lines in 7.8 s → ≈690× the 1-hour baseline (≈5.2 s per 1M lines).
- Tests: selftest grown to **42 checks** (Python gate, Rust gate, missing-reference gate, whole-project coverage, bulk codegen + compile of generated client, fm_fix via MCP smoke, 10 tools).
- CLI/package scripts: `npm run bulk`, `npm run register`, `npm run guard`.

## 1.0.0 — 2026-12-27

First release.

- **MCP server** (`src/server.cjs`, stdio JSON-RPC) with 8 tools: `fm_plan`, `fm_run`, `fm_wait`, `fm_status`, `fm_verify`, `fm_cancel`, `fm_health`, `fm_guide`.
- **Parallel folder runner**: one child worker per folder, all launched at once (default = all folders, up to 64 concurrent), queue for overflow, per-worker timeout + kill, cancel, state persisted after every transition (`<root>/.foldermesh/runs/<runId>/state.json`).
- **Worker** (`src/worker.cjs`): `api` mode = real LLM folder writer (OpenAI-compatible, provider presets + env keys + fallback model chain + retries); `mock` mode = deterministic offline worker. Workers exit naturally (no `process.exit()` → avoids the Windows Node 24 libuv `UV_HANDLE_CLOSING` crash).
- **Shared contract**: `fm_plan`/`fm_run` accept `contract` (interfaces/exports/CLI/paths) that every worker must follow; saved to `.foldermesh/CONTRACT.md`.
- **Tolerant output parser** (`src/parse.cjs`): handles models omitting `===END===` between files, wrapping code fences, and `### FILE:` headings.
- **Worker-side syntax gate**: `.js/.cjs/.mjs` → `node --check`, `.json` → `JSON.parse`; broken/truncated files are dropped with a violation instead of being written.
- **Truncation handling**: reads `finish_reason`; on `length` retries once with a "fewer, smaller files" instruction.
- **Verification gates** (`fm_verify`): coverage, ownership, files-on-disk/non-empty, syntax.
- **CLI**: `foldermesh serve|plan|run|wait|status|verify|health|demo`.
- **Tests**: `scripts/selftest.cjs` (34 checks incl. 8-folder parallel timing proof 6.19×, auto-close, timeout, cancel, MCP stdio roundtrip), `scripts/mcp-smoke.cjs`, `scripts/demo.cjs`, `scripts/demo-real.cjs`.
- **Real LLM proof** (NVIDIA `nvidia/nemotron-3.5-super-vl-120b-a12b`): 4 folders (`src/core`, `src/cli`, `tests`, `docs`) + contract → 4/4 done, wall 20.9 s vs sum 55.3 s (2.65×), 9 files, verify PASS — output in `examples/real-run/`.
