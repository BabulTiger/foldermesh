# foldermesh — architecture

## Flow

```
MCP client (agent, same chat/session)
   │  JSON-RPC over stdio (newline-delimited)
   ▼
src/server.cjs ── tools: fm_plan fm_run fm_wait fm_status fm_verify fm_cancel fm_health fm_guide
   │
   ├─ planner.cjs ── plan.json { folders:[{folder, brief}], contract, goal }
   │
   └─ runner.cjs ── startRun() → spawns ONE child per folder (worker.cjs) concurrently
         │            state.json after every transition
         │            waitRun() resolves when every worker has exited
         ▼
   worker.cjs (N processes, parallel)
         ├─ mock: writes index.js + README.md + meta.json (deterministic)
         └─ api : llm.cjs chat → parse.cjs ===FILE: path=== blocks → path guard (within own folder)
                  → syntax pre-check (node --check / JSON.parse) → write files → result.json → exit
   │
   ▼
verify.cjs ── gates: coverage · ownership · files-on-disk/non-empty · syntax
```

## Module map

| File | Role |
| --- | --- |
| `src/server.cjs` | MCP stdio server (initialize, tools/list, tools/call, ping). Holds in-memory runs + GUIDE instructions. |
| `src/planner.cjs` | Builds the folder plan + briefs (+ optional LLM-suggested folders/briefs/contract). |
| `src/runner.cjs` | Parallel scheduler: concurrency limit, spawn, log capture, timeout, cancel, state persistence, waiters. |
| `src/worker.cjs` | One folder = one process. `api` (LLM) or `mock`. Writes inside its folder only, exits naturally (no `process.exit()` → avoids Windows libuv UV_HANDLE_CLOSING crash). |
| `src/parse.cjs` | Tolerant parser for LLM file blocks (`===FILE: path===` … next marker / `===END===`; code-fence unwrap; `### FILE:` fallback). |
| `src/llm.cjs` | Zero-dep OpenAI-compatible client: provider presets, env keys, timeout, retries with backoff, model fallback chain, `finish_reason`. |
| `src/verify.cjs` | Four verification gates over a finished run. |
| `src/util.cjs` | Path containment (`within`), folder/path cleaners, atomic JSON write, ids. |
| `bin/foldermesh.cjs` | CLI parity with MCP tools. |

## Concurrency model

- `parallel` = number of workers allowed to run at the same time. Default = number of planned folders (up to 64). If `folders > parallel`, remaining workers stay `queued` and start as slots free.
- Each worker is an independent OS process — a crash or timeout in one folder does not affect others.
- Wall time ≈ max(worker times) + scheduling overhead; sum of worker times is reported for a speedup ratio.

## Worker protocol

`job.json`:
```json
{
  "runId": "run-...", "runDir": "...", "root": "...",
  "folder": "src/api", "brief": "...", "goal": "...",
  "spec": "...", "contract": "...", "mode": "api",
  "model": null, "maxFiles": 4, "timeoutMs": 180000
}
```

Worker stdout is JSON lines: `{"type":"log"|"result"|"error","folder":"src/api","t":123,"message":"..."}`.
Final result goes to `workers/<slug>.result.json`: `{ ok, mode, model, usage, truncated, files:[{path,bytes}], violations:[...], error }`.
Exit code: 0 when `ok:true`, 1 otherwise.

## Safety / ownership

- `util.cleanFolderName` and `util.cleanRelPath` reject absolute paths, `..`, and illegal characters.
- Worker resolves every output file against its own folder and rejects anything outside (`within()`).
- Verify gate re-checks that every reported file lives inside a planned folder.
- Worker pre-validates syntax **before writing** — broken/truncated code is dropped and reported as a violation (not written).
- Server never prints API keys; `fm_health` reports only presence.

## Idempotency / recovery

- `plan.json` is updated with per-folder status + file counts after each run.
- Re-run only failed folders: `fm_run { root, only: ["src/ui"] }` (uses the same plan).
- If the MCP server restarts, `fm_status`/`fm_verify` fall back to `runs/<runId>/state.json` on disk; active runs are lost with the process (workers continue independently until they exit, and their result files remain).
