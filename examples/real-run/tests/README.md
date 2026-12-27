# tests

This folder contains the test suite for the Zero-dependency Node.js key-value notes CLI.

## Contents
- `store.test.js` — `node:test` based tests for `src/core/store.js`.

## How it connects
Imports `../src/core/store` and validates the shared contract:
- `createStore(filePath)` returns `{ put, get, del, list, clear }`
- `StoreError` is thrown for invalid key/value
- JSON persistence at `filePath`

## Run
From the project root:
```
node tests/store.test.js
```
or
```
node --test tests/store.test.js
