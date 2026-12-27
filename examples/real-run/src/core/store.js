'use strict';

const fs = require('fs');
const path = require('path');

class StoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoreError';
    this.code = 'STORE_ERROR';
  }
}

function createStore(filePath) {
  const resolvedPath = path.resolve(filePath);
  let state = new Map();

  function load() {
    try {
      const raw = fs.readFileSync(resolvedPath, 'utf8');
      if (!raw.trim()) {
        state = new Map();
        return;
      }
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        throw new StoreError('Invalid store file format: expected an array of [key, value] pairs');
      }
      state = new Map(parsed.map((entry, index) => {
        if (!Array.isArray(entry) || entry.length !== 2) {
          throw new StoreError(`Invalid entry at index ${index}: expected [key, value]`);
        }
        const [key, value] = entry;
        if (typeof key !== 'string') {
          throw new StoreError(`Invalid key at index ${index}: expected string`);
        }
        return [key, value];
      }));
    } catch (err) {
      if (err.code === 'ENOENT') {
        state = new Map();
        return;
      }
      if (err instanceof StoreError) {
        throw err;
      }
      throw new StoreError(`Failed to load store from ${resolvedPath}: ${err.message}`);
    }
  }

  function save() {
    const dir = path.dirname(resolvedPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const entries = Array.from(state.entries());
    const tmp = resolvedPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8');
    fs.renameSync(tmp, resolvedPath);
  }

  load();

  return {
    put(key, value) {
      if (typeof key !== 'string' || key.length === 0) {
        throw new StoreError('Key must be a non-empty string');
      }
      if (typeof value !== 'string' || value.length === 0) {
        throw new StoreError('Value must be a non-empty string');
      }
      state.set(key, value);
      save();
    },

    get(key) {
      if (typeof key !== 'string' || key.length === 0) {
        throw new StoreError('Key must be a non-empty string');
      }
      return state.has(key) ? state.get(key) : null;
    },

    del(key) {
      if (typeof key !== 'string' || key.length === 0) {
        throw new StoreError('Key must be a non-empty string');
      }
      const existed = state.has(key);
      state.delete(key);
      if (existed) {
        save();
      }
      return existed;
    },

    list() {
      return Array.from(state.entries()).sort(([a], [b]) => a.localeCompare(b));
    },

    clear() {
      state = new Map();
      save();
    }
  };
}

module.exports = { createStore, StoreError };
