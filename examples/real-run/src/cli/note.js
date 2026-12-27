#!/usr/bin/env node
'use strict';

const path = require('path');
const { createStore } = require('../core/store');

const STORE_PATH = path.join(__dirname, '..', '..', 'notes.json');
const store = createStore(STORE_PATH);

const args = process.argv.slice(2);
const command = args[0];

function usage() {
  console.error('Usage: node note.js <put|get|del|list> [key] [value]');
  process.exit(1);
}

try {
  switch (command) {
    case 'put': {
      const key = args[1];
      const value = args[2];
      if (!key || !value) usage();
      store.put(key, value);
      console.log(`OK: ${key} = ${value}`);
      break;
    }
    case 'get': {
      const key = args[1];
      if (!key) usage();
      const value = store.get(key);
      if (value === null) {
        console.log('NOT FOUND');
      } else {
        console.log(value);
      }
      break;
    }
    case 'del': {
      const key = args[1];
      if (!key) usage();
      const removed = store.del(key);
      if (removed) {
        console.log('DELETED');
      } else {
        console.log('NOT FOUND');
      }
      break;
    }
    case 'list': {
      const entries = store.list();
      if (entries.length === 0) {
        console.log('EMPTY');
      } else {
        for (const [key, value] of entries) {
          console.log(`${key} = ${value}`);
        }
      }
      break;
    }
    default:
      usage();
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
