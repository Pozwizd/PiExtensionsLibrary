import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquireSessionStore } from '../session-ownership.mjs';

test('only one Stage host owns a project store; files outside it are rejected', () => {
  const root = mkdtempSync(join(tmpdir(), 'stage-store-'));
  let store;
  try {
    store = acquireSessionStore(join(root, 'owned'));
    assert.throws(() => acquireSessionStore(join(root, 'owned')), /STORE_IN_USE/);
    writeFileSync(join(root, 'console.jsonl'), '{}');
    assert.throws(() => store.assertStored(join(root, 'console.jsonl')), /OUTSIDE_STORE/);
    writeFileSync(join(store.root, 'own.jsonl'), '{}');
    assert.equal(store.assertStored(join(store.root, 'own.jsonl')), join(store.root, 'own.jsonl'));
    store.release(); store.release();
    store = acquireSessionStore(join(root, 'owned'));
  } finally { store?.release(); rmSync(root, { recursive: true, force: true }); }
});
