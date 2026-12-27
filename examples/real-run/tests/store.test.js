'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createStore, StoreError } = require('../src/core/store');

function tempFile(suffix = '.json') {
  return path.join(os.tmpdir(), `notes-test-${process.pid}-${Date.now()}${suffix}`);
}

test('createStore returns object with required methods', () => {
  const file = tempFile();
  const store = createStore(file);
  assert.strictEqual(typeof store.put, 'function');
  assert.strictEqual(typeof store.get, 'function');
  assert.strictEqual(typeof store.del, 'function');
  assert.strictEqual(typeof store.list, 'function');
  assert.strictEqual(typeof store.clear, 'function');
  fs.unlinkSync(file);
});

test('put/get roundtrip', () => {
  const file = tempFile();
  const store = createStore(file);
  store.put('a', '1');
  assert.strictEqual(store.get('a'), '1');
  fs.unlinkSync(file);
});

test('get missing returns null', () => {
  const file = tempFile();
  const store = createStore(file);
  assert.strictEqual(store.get('missing'), null);
  fs.unlinkSync(file);
});

test('del returns true then false', () => {
  const file = tempFile();
  const store = createStore(file);
  store.put('a', '1');
  assert.strictEqual(store.del('a'), true);
  assert.strictEqual(store.del('a'), false);
  fs.unlinkSync(file);
});

test('list sorted by key', () => {
  const file = tempFile();
  const store = createStore(file);
  store.put('c', '3');
  store.put('a', '1');
  store.put('b', '2');
  const entries = store.list();
  assert.deepStrictEqual(entries, [['a', '1'], ['b', '2'], ['c', '3']]);
  fs.unlinkSync(file);
});

test('clear empties store', () => {
  const file = tempFile();
  const store = createStore(file);
  store.put('a', '1');
  store.clear();
  assert.deepStrictEqual(store.list(), []);
  assert.strictEqual(store.get('a'), null);
  fs.unlinkSync(file);
});

test('put invalid key throws StoreError', () => {
  const file = tempFile();
  const store = createStore(file);
  for (const bad of ['', null, undefined, 123, {}, []]) {
    assert.throws(() => store.put(bad, 'v'), StoreError);
  }
  fs.unlinkSync(file);
});

test('put invalid value throws StoreError', () => {
  const file = tempFile();
  const store = createStore(file);
  for (const bad of ['', null, undefined, 123, {}, []]) {
    assert.throws(() => store.put('k', bad), StoreError);
  }
  fs.unlinkSync(file);
});

test('persistence across instances', () => {
  const file = tempFile();
  {
    const store = createStore(file);
    store.put('k', 'v');
  }
  {
    const store = createStore(file);
    assert.strictEqual(store.get('k'), 'v');
  }
  fs.unlinkSync(file);
});

test('StoreError is exported and is an Error', () => {
  assert.ok(StoreError.prototype instanceof Error);
  const err = new StoreError('boom');
  assert.strictEqual(err.message, 'boom');
  assert.ok(err instanceof StoreError);
});
