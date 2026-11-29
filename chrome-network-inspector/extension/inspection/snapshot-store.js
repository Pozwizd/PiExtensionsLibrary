export class SnapshotStore {
  constructor({ ttlMs, maxTotal, maxPerClient, defaultOwner = 'extension-ui' }) {
    this.ttlMs = ttlMs;
    this.maxTotal = maxTotal;
    this.maxPerClient = maxPerClient;
    this.defaultOwner = defaultOwner;
    this.items = new Map();
  }

  cleanup(now = Date.now()) {
    for (const [snapshotId, snapshot] of this.items.entries()) {
      if (snapshot.expiresAtMs <= now) this.items.delete(snapshotId);
    }

    const idsByOwner = new Map();
    for (const [snapshotId, snapshot] of this.items.entries()) {
      const owner = snapshot.ownerClientId || this.defaultOwner;
      const ids = idsByOwner.get(owner) || [];
      ids.push(snapshotId);
      idsByOwner.set(owner, ids);
    }
    for (const ids of idsByOwner.values()) {
      const excess = Math.max(0, ids.length - this.maxPerClient);
      for (const snapshotId of ids.slice(0, excess)) this.items.delete(snapshotId);
    }
    while (this.items.size > this.maxTotal) this.items.delete(this.items.keys().next().value);
  }

  set(payload, ownerClientId, now = Date.now()) {
    this.cleanup(now);
    this.items.delete(payload.snapshotId);
    this.items.set(payload.snapshotId, {
      ...payload,
      ownerClientId: ownerClientId || this.defaultOwner,
      expiresAtMs: now + this.ttlMs,
    });
    this.cleanup(now);
  }

  get(snapshotId, now = Date.now()) {
    this.cleanup(now);
    return this.items.get(snapshotId);
  }

  deleteByTabId(tabId) {
    if (!Number.isInteger(tabId)) return 0;
    let removed = 0;
    for (const [snapshotId, snapshot] of this.items.entries()) {
      if (snapshot.tabId === tabId) {
        this.items.delete(snapshotId);
        removed += 1;
      }
    }
    return removed;
  }

  get size() {
    return this.items.size;
  }
}
