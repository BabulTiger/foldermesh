# Always-on usage contract (copy into AGENTS.md / system prompt)

> ## FOLDERMESH — ALWAYS ON (parallel folder workers)
>
> For ANY coding task that touches **2 or more folders** — a new project scaffold, a multi-folder feature, a monorepo refactor, or any folder that needs several files generated — you MUST use the `foldermesh` MCP server instead of writing folders one-by-one yourself and instead of launching chat subagents for it.
>
> **Call order (one pass, in the same session):**
> 1. `fm_plan { root, goal, folders?, contract?, mode? }` — folders: explicit list like `["src/api","src/ui","tests","docs"]` (omit to auto-discover / let the LLM suggest). `contract` = shared interfaces every folder must follow (exports, signatures, CLI commands, paths) — always pass it when folders import from each other or tests/CLI depend on another folder.
> 2. `fm_run { root, worker?, parallel?, only?, timeoutMs? }` — starts **one worker per folder, all at the same time** (`worker: "api"` = real LLM writers; `"mock"` only for tests). Default parallel = all folders. No subagents needed.
> 3. `fm_wait { root, timeoutMs? }` — wait until every worker has exited by itself (auto-close); returns per-folder status, files, wall time.
> 4. `fm_verify { root }` — gates: coverage, ownership, files-on-disk, syntax. PASS → continue project work; FAIL → fix or `fm_run { root, only: ["<failed folder>"] }` then `fm_wait` + `fm_verify` again.
>
> **Never** write 2+ folders sequentially alone when foldermesh is available. A single-file or single-folder fix can be done directly. After `fm_verify` passes, run the project's own tests/build as usual.
