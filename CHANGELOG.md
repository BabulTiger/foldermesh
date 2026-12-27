# Changelog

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
