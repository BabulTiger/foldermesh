# src/cli

Command-line interface for the zero-dependency Node.js key-value notes project.

## Files

- `note.js` — Executable CLI entry point (`#!/usr/bin/env node`). Requires `../core/store` and persists notes to `notes.json` at the project root.

## Commands

| Command | Description | Output |
|---------|-------------|--------|
| `put <key> <value>` | Store a key-value pair | `OK: key = value` |
| `get <key>` | Retrieve a value by key | value, or `NOT FOUND` |
| `del <key>` | Delete a key-value pair | `DELETED`, or `NOT FOUND` |
| `list` | List all entries sorted by key | `key = value` per line, or `EMPTY` |

## Connection to project

This folder depends on `src/core/store.js` (`createStore`, `StoreError`) for persistence and validation. Data is stored at `<project-root>/notes.json`.

## Usage

```
node src/cli/note.js put mykey "my value"
node src/cli/note.js get mykey
node src/cli/note.js list
node src/cli/note.js del mykey
