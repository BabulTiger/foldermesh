# src/core

Key-value store core for the Zero-dependency Node.js notes CLI.

## Files

- `store.js` — Implements `createStore(filePath)` and `StoreError`.

## Exports

- `createStore(filePath)` — Returns a store object backed by a JSON file at `filePath`.
- `StoreError` — Error class thrown for invalid input or persistence failures.

## Store API

- `put(key, value)` — Persists a non-empty string key/value pair. Throws `StoreError` on invalid input.
- `get(key)` — Returns the value string, or `null` if the key does not exist.
- `del(key)` — Returns `true` if the key was removed, `false` if it did not exist.
- `list()` — Returns `Array<[key, value]>` sorted by key.
- `clear()` — Removes all entries and persists the empty state.

## Connection to the project

`src/cli/note.js` requires `../core/store` and persists notes at `<project-root>/notes.json`. This folder is the persistence layer used by the CLI and covered by `tests/store.test.js`.
