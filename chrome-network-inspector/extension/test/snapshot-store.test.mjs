import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SnapshotStore } from '../snapshot-store.js';

function payload(snapshotId) {
  return { snapshotId, text: snapshotId };
}

test('snapshot quotas are isolated per pi client and keep the newest pages', () => {
  const store = new SnapshotStore({ ttlMs: 1_000, maxTotal: 8, maxPerClient: 2 });
  store.set(payload('a-1'), 'client-a', 0);
  store.set(payload('a-2'), 'client-a', 1);
  store.set(payload('a-3'), 'client-a', 2);
  store.set(payload('b-1'), 'client-b', 3);
  store.set(payload('b-2'), 'client-b', 4);

  assert.equal(store.get('a-1', 5), undefined);
  assert.equal(store.get('a-2', 5)?.ownerClientId, 'client-a');
  assert.equal(store.get('a-3', 5)?.ownerClientId, 'client-a');
  assert.equal(store.get('b-1', 5)?.ownerClientId, 'client-b');
  assert.equal(store.size, 4);
});

test('snapshot store expires entries and remains globally bounded', () => {
  const store = new SnapshotStore({ ttlMs: 10, maxTotal: 3, maxPerClient: 3 });
  store.set(payload('one'), 'a', 0);
  store.set(payload('two'), 'b', 1);
  store.set(payload('three'), 'c', 2);
  store.set(payload('four'), 'd', 3);

  assert.equal(store.get('one', 3), undefined);
  assert.equal(store.size, 3);
  assert.equal(store.get('four', 14), undefined);
  assert.equal(store.size, 0);
});

test('snapshot store deletes all snapshots belonging to a removed or navigated tab', () => {
  const store = new SnapshotStore({ ttlMs: 10_000, maxTotal: 8, maxPerClient: 4 });
  store.set({ snapshotId: 's1', tabId: 10, text: 'a' }, 'client-a', 0);
  store.set({ snapshotId: 's2', tabId: 10, text: 'b' }, 'client-b', 1);
  store.set({ snapshotId: 's3', tabId: 20, text: 'c' }, 'client-a', 2);

  const removed = store.deleteByTabId(10);
  assert.equal(removed, 2);
  assert.equal(store.get('s1', 5), undefined);
  assert.equal(store.get('s2', 5), undefined);
  assert.equal(store.get('s3', 5)?.tabId, 20);
  assert.equal(store.size, 1);
});
