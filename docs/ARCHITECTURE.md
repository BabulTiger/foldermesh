# foldermesh 2.0 — Architecture

```
                 ┌──────────────────────── fm_plan (planner.cjs) ───────────────────────┐
 goal + folders →│ task graph: folder, brief, role, dependsOn, priority, maxFiles        │→ .foldermesh/plan.json
                 │ validateGraph(): unknown deps dropped, cycles rejected                 │
                 └───────────────────────────────────────────────────────────────────────┘
                                              │
 fm_run ───────────► runner.cjs (task graph scheduler, run lock, retries, stall watchdog)
                       │  one child process per ready folder (dependsOn done), priority-first
                       ▼
                   worker.cjs ──► ratelimit.cjs (shared cross-process gate) ──► llm.cjs (streaming, 429 cooldown, fallback)
                       │                                                        │
                       │◄── SSE deltas / finish_reason ─────────────────────────┘
                       ├── parse.cjs  (===FILE=== | <file> | heading | fenced path)
                       ├── validate.cjs (JS/JSON/Python/Rust/Shell pre-write)
                       ├── backup original → atomic write (util.cjs) → sha256
                       └── result.json + progress.json + heartbeat/stdout events
                       ▼
                   events.jsonl + state.json + metrics (wallMs, speedup, tokens, cost, retries)
                                              │
 fm_wait / fm_status ◄────────────────────────┤
 fm_verify ──► verify.cjs: coverage | ownership | files | syntax | references | secrets | quality | tests
 fm_fix    ──► verify → attribute issues to folders → re-run with feedback → verify
 fm_report ──► metrics + events + per-worker attempts
 fm_recover──► re-queue workers left running/queued in state.json and continue
 fm_doctor ──► environment diagnosis (doctor.cjs)
```

## Files

| File | Role |
| --- | --- |
| `src/server.cjs` | MCP stdio server, 12 tools, input validation, crash-safe logging |
| `src/planner.cjs` | task graph build + validation (cycles, unknown deps, roles, auto-contract) |
| `src/runner.cjs` | scheduler, spawn/timeout/stall/retry/cancel, run lock, recovery, events, metrics, report |
| `src/worker.cjs` | one folder: prompt (context + role), streaming call, parse, validate, backup, atomic write, progress |
| `src/llm.cjs` | OpenAI-compatible client: limiter, retries, Retry-After, model cooldown, SSE streaming, usage/cost |
| `src/ratelimit.cjs` | shared cross-process gate + adaptive cap + cooldown |
| `src/validate.cjs` | shared language-aware content validator |
| `src/parse.cjs` | tolerant multi-format file block parser |
| `src/verify.cjs` | 8 verification gates + structured issues/warnings/timings |
| `src/doctor.cjs` | `health()` + `doctor()` diagnosis (side-effect free) |
| `src/util.cjs` | atomic writes, locks, hashing, JSONL, retry math, path guards |

## Key invariants

1. A worker writes only inside its own folder (`cleanRelPath` + `within` double check) and never outside root.
2. All shared state is written atomically (tmp + rename) under a file lock when read-modify-written.
3. One active run per root; the lock records pid; dead pids are auto-cleared.
4. Worker slots are leased in the limiter (default 120 s, renewed per call) and pruned when the pid is dead.
5. Verify always runs against files on disk (not only the run record).
6. Every event is appended to `events.jsonl`; metrics are derived from state, never hard-coded.
