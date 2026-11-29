import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTabLockManager } from '../core/tab-lock-manager.js';

test('acquire grants lease, renews for same client, and rejects conflicting client with 409 details', () => {
  let nowMs = 10_000;
  const locks = createTabLockManager({ ttlMs: 60_000, now: () => nowMs });

  const first = locks.acquire(11, 'session-a', { createdByAgent: true });
  assert.equal(first.tabId, 11);
  assert.equal(first.ownerClientId, 'session-a');
  assert.equal(first.createdByAgent, true);
  assert.equal(Date.parse(first.expiresAt), 70_000);

  // Renewing by same client preserves createdByAgent and extends expiresAt
  nowMs = 20_000;
  const renewed = locks.acquire(11, 'session-a', { createdByAgent: false });
  assert.equal(renewed.createdByAgent, true);
  assert.equal(renewed.acquiredAt, first.acquiredAt);
  assert.equal(Date.parse(renewed.expiresAt), 80_000);

  // Different client gets TAB_LOCKED_BY_OTHER_SESSION with owner details
  assert.throws(
    () => locks.acquire(11, 'session-b'),
    (err) =>
      err.errorCode === 'TAB_LOCKED_BY_OTHER_SESSION' &&
      err.details?.tabId === 11 &&
      err.details?.ownerClientId === 'session-a' &&
      typeof err.details?.expiresAt === 'string',
  );
  assert.throws(
    () => locks.assertWritable(11, 'session-b'),
    (err) => err.errorCode === 'TAB_LOCKED_BY_OTHER_SESSION',
  );
  assert.throws(
    () => locks.release(11, 'session-b'),
    (err) => err.errorCode === 'TAB_LOCKED_BY_OTHER_SESSION',
  );

  // Lock views reflect ownership accurately
  assert.equal(locks.getLockView(11, 'session-a').ownedByCurrentClient, true);
  assert.equal(locks.getLockView(11, 'session-b').ownedByCurrentClient, false);
  assert.equal(locks.getLockView(11, 'session-b').locked, true);
});

test('expired leases are pruned automatically so another session can acquire the tab', () => {
  let nowMs = 5_000;
  const locks = createTabLockManager({ ttlMs: 1_000, now: () => nowMs });

  locks.acquire(22, 'session-a', { createdByAgent: true });
  assert.equal(locks.listLocks().length, 1);

  nowMs = 6_001;
  assert.equal(locks.listLocks().length, 0);
  assert.equal(locks.getLockView(22, 'session-a').locked, false);

  const next = locks.acquire(22, 'session-b');
  assert.equal(next.ownerClientId, 'session-b');
  assert.equal(next.createdByAgent, false);
});

test('releaseSession and onTabRemoved clean up leases without affecting other sessions', () => {
  const locks = createTabLockManager({ ttlMs: 60_000, now: () => 1_000 });

  locks.acquire(1, 'session-a', { createdByAgent: true });
  locks.acquire(2, 'session-a', { createdByAgent: false });
  locks.acquire(3, 'session-b', { createdByAgent: true });
  locks.acquire(4, 'session-b', { createdByAgent: true });

  const released = locks.releaseSession('session-a');
  assert.deepEqual(released.releasedTabIds.sort(), [1, 2]);
  assert.deepEqual(released.agentCreatedTabIds, [1]);
  assert.equal(locks.getLockView(1, 'session-a').locked, false);
  assert.equal(locks.getLockView(3, 'session-b').ownedByCurrentClient, true);

  locks.onTabRemoved(3);
  assert.equal(locks.getLockView(3, 'session-b').locked, false);
  assert.equal(locks.listLocks().length, 1);
  assert.equal(locks.listLocks()[0].tabId, 4);
});
