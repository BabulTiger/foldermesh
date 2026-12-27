# docs

This folder contains documentation for the zero-dependency Node.js key-value notes CLI.

## Contents

- `README.md` — this file
- `USAGE.md` — command reference for `src/cli/note.js`

## How it connects

The project consists of:

- `src/core/store.js` — `createStore(filePath)` with `put/get/list/del/clear` and `StoreError`
- `src/cli/note.js` — CLI entry point backed by `notes.json`
- `tests/store.test.js` — `node:test` suite for the store
- `docs/` — this documentation folder

The CLI persists notes to `notes.json` at the project root. Use `docs/USAGE.md` for the exact command interface.
