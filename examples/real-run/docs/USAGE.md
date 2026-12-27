# Usage

## Commands

Run from the project root:

```sh
node src/cli/note.js put <key> <value>
node src/cli/note.js get <key>
node src/cli/note.js list
node src/cli/note.js del <key>
```

## Behavior

| Command | Output | Notes |
|---------|--------|-------|
| `put <key> <value>` | `OK: key = value` | Key and value must be non-empty strings |
| `get <key>` | `<value>` | Prints `NOT FOUND` if missing |
| `del <key>` | `DELETED` | Prints `NOT FOUND` if missing |
| `list` | `key = value` per line | Sorted by key; prints `EMPTY` if no notes |
| unknown | `Usage: ...` | Exits with code 1 |

## Data

Notes are stored as JSON in `notes.json` at the project root.
