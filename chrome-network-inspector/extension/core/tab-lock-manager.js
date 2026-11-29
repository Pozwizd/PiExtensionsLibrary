import { TAB_LEASE_TTL_MS } from '../protocol/constants.js';
import { createProtocolError } from '../protocol/errors.js';

function normalizeTabId(tabId) {
  if (tabId === undefined || tabId === null) {
    throw createProtocolError('EXPLICIT_TAB_ID_REQUIRED', 'EXPLICIT_TAB_ID_REQUIRED');
  }
  const parsed = Number(tabId);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw createProtocolError('INVALID_TAB_ID', 'INVALID_TAB_ID');
  }
  return parsed;
}

function normalizeClientId(clientId) {
  const normalized = typeof clientId === 'string' ? clientId.trim() : '';
  if (!normalized) {
    throw createProtocolError('MISSING_CLIENT_ID', 'MISSING_CLIENT_ID');
  }
  return normalized;
}

function toPublicLease(record) {
  return {
    tabId: record.tabId,
    ownerClientId: record.ownerClientId,
    createdByAgent: record.createdByAgent,
    acquiredAt: record.acquiredAt,
    expiresAt: record.expiresAt,
  };
}

export function createTabLockManager({
  ttlMs = TAB_LEASE_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const defaultTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : TAB_LEASE_TTL_MS;
  const leases = new Map();

  function prune(currentTime = now()) {
    for (const [tabId, record] of leases.entries()) {
      if (record.expiresAtMs <= currentTime) {
        leases.delete(tabId);
      }
    }
  }

  function acquire(tabId, clientId, options = {}) {
    const id = normalizeTabId(tabId);
    const owner = normalizeClientId(clientId);
    const currentTime = now();
    prune(currentTime);

    const existing = leases.get(id);
    if (existing && existing.ownerClientId !== owner) {
      throw createProtocolError('TAB_LOCKED_BY_OTHER_SESSION', 'TAB_LOCKED_BY_OTHER_SESSION', {
        tabId: id,
        ownerClientId: existing.ownerClientId,
        expiresAt: existing.expiresAt,
      });
    }

    const effectiveTtl = Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : defaultTtlMs;
    const expiresAtMs = currentTime + effectiveTtl;
    const record = {
      tabId: id,
      ownerClientId: owner,
      createdByAgent: Boolean(existing?.createdByAgent || options.createdByAgent),
      acquiredAt: existing?.acquiredAt || new Date(currentTime).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };

    leases.set(id, record);
    return toPublicLease(record);
  }

  function assertWritable(tabId, clientId) {
    const id = normalizeTabId(tabId);
    const owner = normalizeClientId(clientId);
    const currentTime = now();
    prune(currentTime);

    const existing = leases.get(id);
    if (!existing) return null;
    if (existing.ownerClientId !== owner) {
      throw createProtocolError('TAB_LOCKED_BY_OTHER_SESSION', 'TAB_LOCKED_BY_OTHER_SESSION', {
        tabId: id,
        ownerClientId: existing.ownerClientId,
        expiresAt: existing.expiresAt,
      });
    }

    const expiresAtMs = currentTime + defaultTtlMs;
    existing.expiresAtMs = expiresAtMs;
    existing.expiresAt = new Date(expiresAtMs).toISOString();
    return toPublicLease(existing);
  }

  function release(tabId, clientId) {
    const id = normalizeTabId(tabId);
    const owner = normalizeClientId(clientId);
    prune();

    const existing = leases.get(id);
    if (!existing) {
      return { released: false, tabId: id };
    }
    if (existing.ownerClientId !== owner) {
      throw createProtocolError('TAB_LOCKED_BY_OTHER_SESSION', 'TAB_LOCKED_BY_OTHER_SESSION', {
        tabId: id,
        ownerClientId: existing.ownerClientId,
        expiresAt: existing.expiresAt,
      });
    }
    leases.delete(id);
    return { released: true, tabId: id };
  }

  function forceRelease(tabId) {
    const id = normalizeTabId(tabId);
    prune();
    const released = leases.delete(id);
    return { released, tabId: id };
  }

  function onTabRemoved(tabId) {
    if (!Number.isInteger(tabId) || tabId < 0) return { released: false, tabId };
    prune();
    const released = leases.delete(tabId);
    return { released, tabId };
  }

  function releaseSession(clientId) {
    const owner = normalizeClientId(clientId);
    prune();

    const releasedTabIds = [];
    const agentCreatedTabIds = [];
    for (const [tabId, record] of leases.entries()) {
      if (record.ownerClientId !== owner) continue;
      releasedTabIds.push(tabId);
      if (record.createdByAgent) agentCreatedTabIds.push(tabId);
      leases.delete(tabId);
    }

    return { releasedTabIds, agentCreatedTabIds };
  }

  function getLease(tabId) {
    if (!Number.isInteger(tabId) || tabId < 0) return null;
    prune();
    const record = leases.get(tabId);
    return record ? toPublicLease(record) : null;
  }

  function countAgentTabs(clientId) {
    const owner = typeof clientId === 'string' ? clientId.trim() : '';
    if (!owner) return 0;
    prune();
    let count = 0;
    for (const record of leases.values()) {
      if (record.ownerClientId === owner && record.createdByAgent) {
        count += 1;
      }
    }
    return count;
  }

  function getLockView(tabId, currentClientId = '') {
    prune();
    const record = Number.isInteger(tabId) ? leases.get(tabId) : undefined;
    if (!record) {
      return {
        locked: false,
        ownedByCurrentClient: false,
        createdByAgent: false,
      };
    }
    const normalizedCurrent = typeof currentClientId === 'string' ? currentClientId.trim() : '';
    return {
      locked: true,
      ownedByCurrentClient: Boolean(normalizedCurrent && record.ownerClientId === normalizedCurrent),
      ownerClientId: record.ownerClientId,
      createdByAgent: record.createdByAgent,
      expiresAt: record.expiresAt,
    };
  }

  function listLocks() {
    prune();
    return [...leases.values()].map(toPublicLease);
  }

  return {
    acquire,
    assertWritable,
    release,
    forceRelease,
    onTabRemoved,
    releaseSession,
    getLease,
    countAgentTabs,
    getLockView,
    listLocks,
    prune,
  };
}
