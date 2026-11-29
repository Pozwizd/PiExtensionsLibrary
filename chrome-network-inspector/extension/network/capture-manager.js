import { createProtocolError } from '../protocol/errors.js';
import { sanitizeUrl } from '../protocol/redaction.js';
import { STORAGE_KEYS, resolveAccessModeFromStorage } from '../core/settings-store.js';
import { createCdpEventHandler } from './cdp-event-handler.js';
import { recordSummary, serializeExchange } from './exchange-serializer.js';
import { clearAllPendingExtras } from './record-store.js';

const DEBUGGER_PROTOCOL_VERSION = '1.3';
const DEFAULT_MAX_REQUESTS = 500;
const MAX_REQUESTS_LIMIT = 2000;
const DEFAULT_MAX_BODY_BYTES = 512 * 1024;
const MAX_BODY_BYTES_LIMIT = 2 * 1024 * 1024;
const DEFAULT_CAPTURE_TTL_MS = 10 * 60 * 1000;
const MIN_CAPTURE_TTL_MS = 60 * 1000;
const MAX_CAPTURE_TTL_MS = 60 * 60 * 1000;
export const CAPTURE_EXPIRY_ALARM = 'agentNetworkCaptureExpiry';

function nowIso() {
  return new Date().toISOString();
}

function originOf(value) {
  try {
    return new URL(String(value || '')).origin;
  } catch {
    return '';
  }
}

function clampInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  return Number.isInteger(number) ? Math.min(maximum, Math.max(minimum, number)) : fallback;
}

function normalizeOwner(ownerClientId) {
  return typeof ownerClientId === 'string' ? ownerClientId.trim() : '';
}

function matchesStatusFilter(status, filter) {
  if (filter === undefined || filter === null || filter === '') return true;
  const raw = String(filter).trim().toLowerCase();
  if (!raw) return true;
  if (typeof status !== 'number') return false;
  if (/^[1-5]xx$/.test(raw)) {
    return Math.floor(status / 100) === Number(raw[0]);
  }
  const exact = Number(raw);
  return Number.isInteger(exact) ? status === exact : true;
}

export function createCaptureManager({
  chromeApi = globalThis.chrome,
  registerListeners = true,
  onStateChange = null,
} = {}) {
  const sessions = new Map();
  const startPromises = new Map();
  let startOrderCounter = 0;
  let stateChangeCallback = onStateChange;
  const emitStateChange = () => {
    stateChangeCallback?.();
  };

  const debuggerApi = chromeApi?.debugger;
  const alarmsApi = chromeApi?.alarms;
  const tabsApi = chromeApi?.tabs;
  const storageApi = chromeApi?.storage?.local;

  const cdpHandler = createCdpEventHandler({
    debuggerApi,
    getSessionByTabId: (tabId) => sessions.get(tabId) || null,
  });

  async function syncExpiryAlarm() {
    if (!alarmsApi) return;
    let earliest = Infinity;
    for (const session of sessions.values()) {
      if (session.active && Number.isFinite(session.expiresAtMs)) {
        earliest = Math.min(earliest, session.expiresAtMs);
      }
    }
    if (Number.isFinite(earliest)) {
      await alarmsApi.create(CAPTURE_EXPIRY_ALARM, { when: earliest }).catch(() => {});
    } else {
      await alarmsApi.clear(CAPTURE_EXPIRY_ALARM).catch(() => {});
    }
  }

  function assertSessionOwner(session, ownerClientId) {
    const requestedOwner = normalizeOwner(ownerClientId);
    if (requestedOwner && session?.ownerClientId && session.ownerClientId !== requestedOwner) {
      throw createProtocolError('NETWORK_CAPTURE_OWNED', 'NETWORK_CAPTURE_OWNED', {
        tabId: session.tabId,
      });
    }
  }

  function resolveSession(ownerClientId, tabId) {
    if (tabId !== undefined && tabId !== null) {
      return sessions.get(Number(tabId)) || null;
    }

    const owner = normalizeOwner(ownerClientId);
    const all = [...sessions.values()];
    if (all.length === 0) return null;

    const sortSessions = (list) =>
      list.sort((a, b) => {
        const aLive = a.active || a.starting ? 1 : 0;
        const bLive = b.active || b.starting ? 1 : 0;
        if (aLive !== bLive) return bLive - aLive;
        return b.startOrder - a.startOrder;
      });

    if (owner) {
      const owned = all.filter((session) => session.ownerClientId === owner);
      if (owned.length > 0) return sortSessions(owned)[0];
    }

    return sortSessions(all)[0] || null;
  }

  function formatSessionStatus(session, ownerClientId) {
    if (!session) {
      return {
        captureId: null,
        active: false,
        requestCount: 0,
        droppedRequests: 0,
        ownedByCurrentClient: false,
      };
    }

    const owner = normalizeOwner(ownerClientId);
    if (owner && session.ownerClientId && session.ownerClientId !== owner) {
      return {
        captureId: null,
        active: session.active,
        starting: session.starting === true,
        tabId: session.tabId,
        expiresAt: session.expiresAt,
        requestCount: 0,
        droppedRequests: 0,
        owned: true,
        ownedByCurrentClient: false,
      };
    }

    return {
      captureId: session.id,
      active: session.active,
      starting: session.starting === true,
      tabId: session.tabId,
      title: session.tabTitle,
      url: sanitizeUrl(session.tabUrl),
      startedAt: session.startedAt,
      expiresAt: session.expiresAt,
      ttlMs: session.ttlMs,
      stoppedAt: session.stoppedAt,
      detachReason: session.detachReason,
      detachError: session.detachError,
      requestCount: session.records.length,
      droppedRequests: session.droppedRequests,
      maxRequests: session.maxRequests,
      maxBodyBytes: session.maxBodyBytes,
      owned: !!session.ownerClientId,
      ownedByCurrentClient: !!owner && session.ownerClientId === owner,
    };
  }

  async function assertCaptureCanStart(session) {
    if (sessions.get(session.tabId) !== session || session.cancelled) {
      throw new Error(session.detachReason || 'CAPTURE_START_CANCELLED');
    }

    const [currentTab, access] = await Promise.all([
      tabsApi.get(session.tabId).catch(() => null),
      storageApi
        .get([STORAGE_KEYS.ACCESS_MODE, STORAGE_KEYS.LEGACY_ENABLED])
        .catch(() => ({})),
    ]);

    const accessMode = resolveAccessModeFromStorage(access);
    if (accessMode === 'off') {
      session.detachReason = 'access-disabled-during-start';
      throw createProtocolError('ACCESS_DISABLED', 'ACCESS_DISABLED');
    }
    if (!currentTab?.id) {
      session.detachReason = 'tab-unavailable-during-start';
      throw createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND');
    }
    if (originOf(currentTab.url) !== session.origin) {
      session.detachReason = 'cross-origin-navigation';
      throw new Error('CAPTURE_TARGET_CHANGED');
    }
  }

  async function stopSession(session, reason = 'manual') {
    if (!session) return;
    if (session.active || session.starting || session.attached) {
      session.cancelled = true;
      session.active = false;
      session.starting = false;
      session.stoppedAt = session.stoppedAt || nowIso();
      session.detachReason = reason;
      clearAllPendingExtras(session);
      if (session.attached) {
        try {
          await debuggerApi.detach(session.debuggee);
        } catch (error) {
          session.detachError = error?.message || String(error);
        }
        session.attached = false;
      }
      await syncExpiryAlarm();
      emitStateChange();
    }
  }

  async function startNetworkCaptureInternal(tab, options) {
    const debuggee = { tabId: tab.id };
    startOrderCounter += 1;
    const requestedTtl = options.captureTtlMs ?? options.ttlMs;
    const session = {
      id: crypto.randomUUID(),
      startOrder: startOrderCounter,
      sequence: 0,
      active: false,
      starting: true,
      attached: false,
      cancelled: false,
      tabId: tab.id,
      debuggee,
      tabTitle: tab.title || '',
      tabUrl: tab.url || '',
      origin: originOf(tab.url),
      startedAt: nowIso(),
      stoppedAt: null,
      expiresAt: null,
      expiresAtMs: null,
      detachReason: null,
      maxRequests: clampInteger(options.maxRequests, DEFAULT_MAX_REQUESTS, 10, MAX_REQUESTS_LIMIT),
      maxBodyBytes: clampInteger(options.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, 16 * 1024, MAX_BODY_BYTES_LIMIT),
      ttlMs: clampInteger(requestedTtl, DEFAULT_CAPTURE_TTL_MS, MIN_CAPTURE_TTL_MS, MAX_CAPTURE_TTL_MS),
      records: [],
      currentByCdpId: new Map(),
      pendingRequestExtras: new Map(),
      pendingResponseExtras: new Map(),
      droppedRequests: 0,
      ownerClientId: normalizeOwner(options.ownerClientId),
    };
    sessions.set(tab.id, session);

    try {
      await debuggerApi.attach(debuggee, DEBUGGER_PROTOCOL_VERSION);
      session.attached = true;
    } catch (error) {
      session.starting = false;
      session.stoppedAt = nowIso();
      session.detachReason = 'attach-failed';
      const message = error?.message || String(error);
      if (/another debugger|already attached|cannot attach/i.test(message)) {
        throw new Error(`DEBUGGER_ATTACH_FAILED:${message}`);
      }
      throw error;
    }

    try {
      await assertCaptureCanStart(session);
      await debuggerApi.sendCommand(debuggee, 'Network.enable', {
        maxTotalBufferSize: 50 * 1024 * 1024,
        maxResourceBufferSize: session.maxBodyBytes * 2,
        maxPostDataSize: session.maxBodyBytes,
      });
      await debuggerApi.sendCommand(debuggee, 'Network.setCacheDisabled', { cacheDisabled: false });
      await assertCaptureCanStart(session);
    } catch (error) {
      session.active = false;
      session.starting = false;
      session.stoppedAt = session.stoppedAt || nowIso();
      session.detachReason = session.detachReason || 'setup-failed';
      clearAllPendingExtras(session);
      if (session.attached) await debuggerApi.detach(debuggee).catch(() => {});
      session.attached = false;
      const message = error?.message || String(error);
      if (session.cancelled) throw new Error(session.detachReason || 'CAPTURE_START_CANCELLED');
      if (
        [
          'ACCESS_DISABLED',
          'TAB_NOT_FOUND',
          'CAPTURE_TARGET_CHANGED',
          'CAPTURE_START_CANCELLED',
          'cross-origin-navigation',
          'tab-closed',
        ].includes(message)
      ) {
        throw error;
      }
      throw new Error(`NETWORK_CAPTURE_SETUP_FAILED:${message}`);
    }

    if (sessions.get(tab.id) !== session || session.cancelled) {
      throw new Error(session.detachReason || 'CAPTURE_START_CANCELLED');
    }

    session.active = true;
    session.starting = false;
    session.expiresAtMs = Date.now() + session.ttlMs;
    session.expiresAt = new Date(session.expiresAtMs).toISOString();
    await syncExpiryAlarm();

    if (sessions.get(tab.id) !== session || !session.active || session.cancelled) {
      await syncExpiryAlarm();
      throw new Error(session.detachReason || 'CAPTURE_START_CANCELLED');
    }

    emitStateChange();
    return formatSessionStatus(session, options.ownerClientId);
  }

  async function startNetworkCapture(tab, options = {}) {
    if (!tab?.id) throw createProtocolError('NO_ACTIVE_TAB', 'NO_ACTIVE_TAB');

    const existing = sessions.get(tab.id);
    if (existing?.active || existing?.starting) {
      assertSessionOwner(existing, options.ownerClientId);
      await stopNetworkCapture('replaced', options.ownerClientId, tab.id);
    }

    const pendingStart = startPromises.get(tab.id);
    if (pendingStart) await pendingStart.catch(() => {});

    const promise = startNetworkCaptureInternal(tab, options);
    startPromises.set(tab.id, promise);
    try {
      return await promise;
    } finally {
      if (startPromises.get(tab.id) === promise) {
        startPromises.delete(tab.id);
      }
    }
  }

  async function stopNetworkCapture(reason = 'manual', ownerClientId, tabId) {
    const session = resolveSession(ownerClientId, tabId);
    if (!session) return formatSessionStatus(null, ownerClientId);
    assertSessionOwner(session, ownerClientId);
    await stopSession(session, reason);
    return formatSessionStatus(session, ownerClientId);
  }

  async function stopAllNetworkCaptures(reason = 'access-disabled') {
    const activeSessions = [...sessions.values()].filter(
      (session) => session.active || session.starting || session.attached,
    );
    await Promise.allSettled(activeSessions.map((session) => stopSession(session, reason)));
    await syncExpiryAlarm();
  }

  async function stopCapturesForClient(clientId, reason = 'session-released') {
    const owner = normalizeOwner(clientId);
    if (!owner) return;
    const owned = [...sessions.values()].filter(
      (session) => session.ownerClientId === owner && (session.active || session.starting || session.attached),
    );
    await Promise.allSettled(owned.map((session) => stopSession(session, reason)));
    await syncExpiryAlarm();
  }

  function networkCaptureStatus(ownerClientId, tabId) {
    const session = resolveSession(ownerClientId, tabId);
    return formatSessionStatus(session, ownerClientId);
  }

  function listNetworkRequests(options = {}, ownerClientId, tabId) {
    const session = resolveSession(ownerClientId, tabId);
    if (!session) {
      return {
        ...formatSessionStatus(null, ownerClientId),
        requests: [],
        returnedCount: 0,
        nextOffset: undefined,
      };
    }
    assertSessionOwner(session, ownerClientId);

    const offset = clampInteger(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = clampInteger(options.limit, 100, 1, 500);
    const filter = String(options.urlContains || '').toLowerCase();
    const method = String(options.method || '').toUpperCase();
    const resourceType = String(options.resourceType || '').toLowerCase();
    const statusFilter = options.status;

    const filtered = session.records.filter((record) => {
      if (filter && !record.request.url.toLowerCase().includes(filter)) return false;
      if (method && record.request.method.toUpperCase() !== method) return false;
      if (resourceType && String(record.resourceType || '').toLowerCase() !== resourceType) return false;
      if (!matchesStatusFilter(record.response?.status, statusFilter)) return false;
      return true;
    });

    const requests = filtered.slice(offset, offset + limit).map(recordSummary);
    return {
      ...formatSessionStatus(session, ownerClientId),
      filteredCount: filtered.length,
      offset,
      returnedCount: requests.length,
      nextOffset: offset + requests.length < filtered.length ? offset + requests.length : undefined,
      requests,
    };
  }

  async function getNetworkExchange(id, options = {}, ownerClientId, tabId) {
    const session = resolveSession(ownerClientId, tabId);
    if (!session) {
      throw createProtocolError('NETWORK_CAPTURE_NOT_ACTIVE', 'NETWORK_CAPTURE_NOT_ACTIVE');
    }
    assertSessionOwner(session, ownerClientId);

    const record = session.records.find((item) => item.id === id);
    if (!record) {
      throw createProtocolError('NETWORK_EXCHANGE_NOT_FOUND', 'NETWORK_EXCHANGE_NOT_FOUND');
    }

    const pendingBodies = [record.requestBodyPromise, record.responseBodyPromise].filter(Boolean);
    if (pendingBodies.length) {
      await Promise.race([
        Promise.allSettled(pendingBodies),
        new Promise((resolve) => setTimeout(resolve, 750)),
      ]);
    }

    return serializeExchange(record, formatSessionStatus(session, ownerClientId), options);
  }

  function hasActiveCapture() {
    for (const session of sessions.values()) {
      if (session.active || session.starting) return true;
    }
    return false;
  }

  function handleDebuggerDetach(source, reason) {
    const session = sessions.get(source?.tabId);
    if (!session) return;
    session.active = false;
    session.starting = false;
    session.attached = false;
    session.stoppedAt = session.stoppedAt || nowIso();
    session.detachReason = session.detachReason || reason || 'detached';
    clearAllPendingExtras(session);
    syncExpiryAlarm().catch(() => {});
    emitStateChange();
  }

  function handleAlarm(alarm) {
    if (alarm?.name !== CAPTURE_EXPIRY_ALARM) return;
    const now = Date.now();
    const expired = [...sessions.values()].filter(
      (session) => session.active && Number.isFinite(session.expiresAtMs) && session.expiresAtMs <= now + 500,
    );
    Promise.allSettled(expired.map((session) => stopSession(session, 'ttl-expired')))
      .then(() => syncExpiryAlarm())
      .catch(() => {});
  }

  function handleTabRemoved(tabId) {
    const session = sessions.get(tabId);
    if (!session || (!session.active && !session.starting)) return;
    stopSession(session, 'tab-closed').catch(() => {});
  }

  function handleTabUpdated(tabId, changeInfo) {
    const session = sessions.get(tabId);
    if (!session || (!session.active && !session.starting) || typeof changeInfo?.url !== 'string') return;
    const nextOrigin = originOf(changeInfo.url);
    if (nextOrigin && session.origin && nextOrigin !== session.origin) {
      stopSession(session, 'cross-origin-navigation').catch(() => {});
    }
  }

  if (registerListeners && chromeApi) {
    debuggerApi?.onEvent?.addListener?.(cdpHandler.handleEvent);
    debuggerApi?.onDetach?.addListener?.(handleDebuggerDetach);
    alarmsApi?.onAlarm?.addListener?.(handleAlarm);
    tabsApi?.onRemoved?.addListener?.(handleTabRemoved);
    tabsApi?.onUpdated?.addListener?.(handleTabUpdated);
  }

  return {
    startNetworkCapture,
    stopNetworkCapture,
    stopAllNetworkCaptures,
    stopCapturesForClient,
    networkCaptureStatus,
    listNetworkRequests,
    getNetworkExchange,
    hasActiveCapture,
    setOnStateChange: (fn) => {
      stateChangeCallback = typeof fn === 'function' ? fn : null;
    },
    getSessionByTabId: (tabId) => sessions.get(tabId) || null,
    _sessions: sessions,
  };
}
