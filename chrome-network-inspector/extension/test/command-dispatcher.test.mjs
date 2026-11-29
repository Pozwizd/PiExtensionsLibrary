import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveBadgePresentation } from '../core/badge-status.js';
import { createCommandDispatcher } from '../core/command-dispatcher.js';
import { createPermissionsGuard } from '../core/permissions-guard.js';
import { createSettingsStore } from '../core/settings-store.js';
import { createTabLockManager } from '../core/tab-lock-manager.js';
import { createTabController } from '../control/tab-controller.js';
import { createWindowController } from '../control/window-controller.js';
import { createImageExtractor } from '../inspection/image-extractor.js';
import { createTabResolver } from '../inspection/tab-resolver.js';
import { BRIDGE_PROTOCOL_VERSION, CAPABILITIES, WS_CLOSE_CODES } from '../protocol/constants.js';
import { createBridgeClient } from '../transport/bridge-client.js';

function createMemoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    async get(keys) {
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (k in data) out[k] = data[k];
        return out;
      }
      return typeof keys === 'string' ? (keys in data ? { [keys]: data[keys] } : {}) : { ...data };
    },
    async set(patch) { Object.assign(data, patch); },
    async remove(key) { delete data[key]; },
  };
}

test('command dispatcher unifies WS and runtime messages, enforces protocol v5 errors, and blocks local-only commands over WS', async () => {
  const storage = createMemoryStorage();
  const settingsStore = createSettingsStore({ storage });
  const lockManager = createTabLockManager();
  const permissionsGuard = createPermissionsGuard({
    getSettings: () => settingsStore.getSettings(),
    lockManager,
  });

  const tabsMap = new Map([
    [
      1,
      {
        id: 1,
        windowId: 1,
        active: true,
        pinned: false,
        mutedInfo: { muted: true },
        title: 'Docs',
        url: 'https://docs.example.com/',
        status: 'complete',
      },
    ],
  ]);
  const tabsApi = {
    async query() { return [...tabsMap.values()]; },
    async get(id) {
      const t = tabsMap.get(id);
      if (!t) throw new Error('missing');
      return { ...t };
    },
    async create(props) {
      const id = 2;
      const tab = { id, windowId: 1, active: props.active === true, pinned: false, title: 'New', url: props.url, status: 'complete' };
      tabsMap.set(id, tab);
      return { ...tab };
    },
    async update(id, patch) {
      const tab = tabsMap.get(id);
      Object.assign(tab, patch);
      return { ...tab };
    },
    async remove(id) { tabsMap.delete(id); },
  };

  let broadcastCount = 0;
  const mockBridge = {
    async ensureConnection() {},
    async broadcastState() { broadcastCount += 1; },
    closeSocket() {},
    async getStatus() { return { connected: true, connectionState: 'connected' }; },
  };

  const tabResolver = createTabResolver({ tabsApi, permissionsGuard, lockManager });
  const imageExtractor = createImageExtractor({
    scriptingApi: {
      async executeScript() {
        return [{ result: { src: 'http://127.0.0.1:17374/status', alt: 'probe', naturalWidth: 1, naturalHeight: 1 } }];
      },
    },
    tabResolver,
    permissionsGuard,
    fetchFn: async () => {
      throw new Error('fetch must not be called when SSRF_BLOCKED');
    },
  });
  const tabController = createTabController({ tabsApi, permissionsGuard, lockManager });
  const windowController = createWindowController({
    windowsApi: { async getAll() { return [{ id: 1, focused: true, tabs: [...tabsMap.values()] }]; } },
    tabsApi,
    permissionsGuard,
    lockManager,
  });

  const dispatcher = createCommandDispatcher({
    settingsStore,
    permissionsGuard,
    lockManager,
    tabResolver,
    imageExtractor,
    tabController,
    windowController,
    getBridgeClient: () => mockBridge,
  });

  // WS cannot call local-only popup commands
  const wsEscalate = await dispatcher.dispatch(
    { type: 'SET_ACCESS_MODE', accessMode: 'tab-control' },
    { source: 'ws' },
  );
  assert.equal(wsEscalate.ok, false);
  assert.equal(wsEscalate.errorCode, 'INVALID_ACTION');

  // When mode is off, WS GET_TABS returns ACCESS_DISABLED
  const deniedTabs = await dispatcher.dispatch({ type: 'GET_TABS', clientId: 'pi-1' }, { source: 'ws' });
  assert.equal(deniedTabs.ok, false);
  assert.equal(deniedTabs.errorCode, 'ACCESS_DISABLED');

  // Popup enables read-only -> WS GET_TABS succeeds, WS OPEN_TAB returns CONTROL_MODE_REQUIRED
  const setReadOnly = await dispatcher.dispatch(
    { type: 'SET_ACCESS_MODE', accessMode: 'read-only' },
    { source: 'runtime' },
  );
  assert.equal(setReadOnly.ok, true);
  assert.equal(setReadOnly.accessMode, 'read-only');
  assert.ok(broadcastCount >= 1);

  const tabsResp = await dispatcher.dispatch({ type: 'GET_TABS', clientId: 'pi-1' }, { source: 'ws' });
  assert.equal(tabsResp.ok, true);
  assert.equal(tabsResp.tabs.length, 1);
  assert.equal(tabsResp.tabs[0].readable, true);
  assert.equal(tabsResp.tabs[0].muted, true);

  const openDenied = await dispatcher.dispatch(
    { type: 'OPEN_TAB', clientId: 'pi-1', url: 'https://example.com/' },
    { source: 'ws' },
  );
  assert.equal(openDenied.ok, false);
  assert.equal(openDenied.errorCode, 'CONTROL_MODE_REQUIRED');

  // SSRF image fetch via GET_ACTIVE_TAB_IMAGE is blocked cleanly with SSRF_BLOCKED
  const ssrfResp = await dispatcher.dispatch(
    { type: 'GET_ACTIVE_TAB_IMAGE', tabId: 1, frameId: 0, index: 0 },
    { source: 'ws' },
  );
  assert.equal(ssrfResp.ok, false);
  assert.equal(ssrfResp.errorCode, 'SSRF_BLOCKED');

  // Popup switches to tab-control -> WS OPEN_TAB succeeds and creates lock + audit entry
  await dispatcher.dispatch({ type: 'SET_ACCESS_MODE', accessMode: 'tab-control' }, { source: 'runtime' });
  const openOk = await dispatcher.dispatch(
    { type: 'OPEN_TAB', clientId: 'pi-1', url: 'https://example.com/opened' },
    { source: 'ws' },
  );
  assert.equal(openOk.ok, true);
  assert.equal(openOk.tabId, 2);

  // Popup inspects locks and audit log, then hits EMERGENCY_RESET_READ_ONLY
  const locksResp = await dispatcher.dispatch({ type: 'GET_LOCKS' }, { source: 'runtime' });
  assert.equal(locksResp.ok, true);
  assert.equal(locksResp.locks.length, 1);

  const auditResp = await dispatcher.dispatch({ type: 'GET_AUDIT_LOG' }, { source: 'runtime' });
  assert.equal(auditResp.ok, true);
  assert.ok(auditResp.entries.some((e) => e.action === 'OPEN_TAB' && e.outcome === 'ok'));

  const resetResp = await dispatcher.dispatch({ type: 'EMERGENCY_RESET_READ_ONLY' }, { source: 'runtime' });
  assert.equal(resetResp.ok, true);
  assert.equal(resetResp.accessMode, 'read-only');
  assert.deepEqual(resetResp.releasedTabIds, [2]);

  // All active tab locks are cleared by EMERGENCY_RESET_READ_ONLY
  const locksAfterReset = await dispatcher.dispatch({ type: 'GET_LOCKS' }, { source: 'runtime' });
  assert.equal(locksAfterReset.ok, true);
  assert.equal(locksAfterReset.locks.length, 0);

  // Re-acquiring and manually releasing via RELEASE_LOCK still works
  lockManager.acquire(2, 'pi-1');
  const releaseResp = await dispatcher.dispatch({ type: 'RELEASE_LOCK', tabId: 2 }, { source: 'runtime' });
  assert.equal(releaseResp.ok, true);
  assert.equal(releaseResp.released, true);
});

test('image extractor blocks SSRF via HTTP 30x redirect to loopback IP', async () => {
  const storage = createMemoryStorage();
  const settingsStore = createSettingsStore({ storage });
  await settingsStore.setAccessMode('read-only');
  const permissionsGuard = createPermissionsGuard({
    getSettings: () => settingsStore.getSettings(),
  });
  const tabResolver = createTabResolver({
    tabsApi: {
      async get() {
        return { id: 7, windowId: 1, active: true, title: 'External', url: 'https://evil.example/page' };
      },
    },
    permissionsGuard,
  });

  const imageExtractor = createImageExtractor({
    scriptingApi: {
      async executeScript() {
        return [{ result: { src: 'https://evil.example/redirect.png', alt: 'redir', naturalWidth: 10, naturalHeight: 10 } }];
      },
    },
    tabResolver,
    permissionsGuard,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      url: 'http://127.0.0.1:8080/secret.png',
      headers: new Headers({ 'content-type': 'image/png' }),
      async arrayBuffer() { return new Uint8Array([1, 2, 3]).buffer; },
    }),
  });

  await assert.rejects(
    imageExtractor.extractActiveTabImage(0, 0, 7),
    (err) => err.errorCode === 'SSRF_BLOCKED',
  );
});

test('badge status resolves OFF, RD, CTL, ACT, and ! cleanly', () => {
  assert.equal(resolveBadgePresentation({ accessMode: 'off', connectionState: 'disabled' }).text, 'OFF');
  assert.equal(resolveBadgePresentation({ accessMode: 'read-only', connectionState: 'disconnected' }).text, '!');
  assert.equal(resolveBadgePresentation({ accessMode: 'read-only', connectionState: 'connected' }).text, 'RD');
  assert.equal(resolveBadgePresentation({ accessMode: 'tab-control', connectionState: 'connected' }).text, 'CTL');
  assert.equal(
    resolveBadgePresentation({ accessMode: 'tab-control', connectionState: 'connected', active: true }).text,
    'ACT',
  );
});

test('bridge client performs protocol v5 AUTH/HELLO/STATE handshake and dispatches WS requests', async () => {
  const storage = createMemoryStorage();
  const settingsStore = createSettingsStore({
    storage,
    extensionApi: { inIncognitoContext: false },
    navigatorObj: { userAgent: 'Chrome/130.0.0.0' },
  });
  await settingsStore.setAccessMode('tab-control');
  await settingsStore.setPairingToken('a'.repeat(64));
  await settingsStore.setOriginPolicy({
    mode: 'denylist',
    protectedOrigins: ['bank.example.com'],
    allowedOrigins: [],
  });

  const sent = [];
  let activeSocket = null;
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.listeners = new Map();
      activeSocket = this;
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type, event) {
      for (const fn of this.listeners.get(type) || []) fn(event);
    }
    send(raw) { sent.push(JSON.parse(raw)); }
    close() { this.readyState = FakeWebSocket.CLOSED; }
  }

  const dispatched = [];
  const client = createBridgeClient({
    settingsStore,
    dispatcher: {
      async dispatch(msg, meta) {
        dispatched.push({ msg, meta });
        return { ok: true, pong: true };
      },
    },
    chromeApi: {
      runtime: { id: 'ext-id-1', getManifest: () => ({ version: '1.0.0' }) },
      alarms: { create: async () => {}, clear: async () => {} },
    },
    WebSocketCtor: FakeWebSocket,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      async json() { return { bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION }; },
    }),
  });

  await client.ensureConnection();
  assert.ok(activeSocket);

  activeSocket.emit('open', {});
  await new Promise((r) => setTimeout(r, 0));

  const authMsg = sent.find((m) => m.type === 'AUTH');
  assert.ok(authMsg);
  assert.equal(authMsg.protocolVersion, 5);
  assert.equal(authMsg.accessMode, 'tab-control');
  assert.equal(authMsg.enabled, true);
  assert.deepEqual(authMsg.capabilities, [...CAPABILITIES]);
  assert.deepEqual(authMsg.originPolicySummary, { mode: 'denylist', protectedCount: 1, allowedCount: 0 });

  activeSocket.emit('message', {
    data: JSON.stringify({ type: 'AUTH_OK', protocolVersion: 5, bridgeProtocolVersion: 5, browserId: authMsg.browser.browserId }),
  });
  await new Promise((r) => setTimeout(r, 0));

  const helloMsg = sent.find((m) => m.type === 'HELLO');
  const stateMsg = sent.find((m) => m.type === 'STATE');
  assert.ok(helloMsg);
  assert.equal(helloMsg.accessMode, 'tab-control');
  assert.ok(stateMsg);
  assert.equal(stateMsg.accessMode, 'tab-control');

  // Dispatch incoming WS request
  activeSocket.emit('message', {
    data: JSON.stringify({ id: 'req-42', type: 'LIST_WINDOWS', clientId: 'pi-1' }),
  });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].meta.source, 'ws');
  const responseMsg = sent.find((m) => m.type === 'RESPONSE' && m.id === 'req-42');
  assert.ok(responseMsg);
  assert.equal(responseMsg.ok, true);
  assert.equal(responseMsg.pong, true);

  client.closeSocket('test_done');
});

test('bridge client does not schedule reconnect on AUTH_FAILED or BRIDGE_UPDATE_REQUIRED close', async () => {
  const storage = createMemoryStorage();
  const settingsStore = createSettingsStore({ storage });
  await settingsStore.setAccessMode('read-only');
  await settingsStore.setPairingToken('b'.repeat(64));

  const createdAlarms = [];
  let activeSocket = null;
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor() {
      this.readyState = FakeWebSocket.OPEN;
      this.listeners = new Map();
      activeSocket = this;
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type, event) {
      for (const fn of this.listeners.get(type) || []) fn(event);
    }
    send() {}
    close(code, reason) {
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('close', { code, reason });
    }
  }

  const client = createBridgeClient({
    settingsStore,
    dispatcher: { async dispatch() { return { ok: true }; } },
    chromeApi: {
      runtime: { id: 'ext-id-2', getManifest: () => ({ version: '1.0.0' }) },
      alarms: {
        create: async (name) => { createdAlarms.push(name); },
        clear: async () => {},
      },
    },
    WebSocketCtor: FakeWebSocket,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      async json() { return { bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION }; },
    }),
  });

  await client.ensureConnection();
  activeSocket.emit('open', {});
  await new Promise((r) => setTimeout(r, 0));

  activeSocket.emit('message', {
    data: JSON.stringify({ type: 'AUTH_ERROR', error: 'AUTH_FAILED', errorCode: 'UNAUTHORIZED' }),
  });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(client.getConnectionState(), 'auth-failed');
  assert.equal(createdAlarms.length, 0);

  // Updating token resets state via closeSocket + ensureConnection and can reconnect
  client.closeSocket('pairing_changed');
  assert.equal(client.getConnectionState(), 'disconnected');
  await client.ensureConnection();
  assert.equal(client.getConnectionState(), 'connecting');

  // Closing with BRIDGE_UPDATE_REQUIRED also does not schedule reconnect
  activeSocket.close(WS_CLOSE_CODES.BRIDGE_UPDATE_REQUIRED, 'BRIDGE_UPDATE_REQUIRED');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(client.getConnectionState(), 'update-required');
  assert.equal(createdAlarms.length, 0);
});

test('full-control badge resolves to FULL (#ea580c) and dispatcher forwards settleMs and INTERACT_PAGE', async () => {
  const fullBadge = resolveBadgePresentation({
    accessMode: 'full-control',
    connectionState: 'connected',
    active: false,
  });
  assert.equal(fullBadge.text, 'FULL');
  assert.equal(fullBadge.color, '#ea580c');

  const storage = createMemoryStorage();
  const settingsStore = createSettingsStore({ storage });
  const calls = [];
  const noop = async () => ({});
  const dispatcher = createCommandDispatcher({
    settingsStore,
    permissionsGuard: createPermissionsGuard({
      getSettings: () => settingsStore.getSettings(),
    }),
    lockManager: createTabLockManager(),
    tabResolver: { requireReadableTab: noop, listReadableTabs: noop },
    textExtractor: { readTabText: noop },
    imageExtractor: { extractTabImages: noop },
    screenshotCapturer: { captureVisibleTab: noop },
    tabController: {
      openTab: async (args) => {
        calls.push(['openTab', args]);
        return { tabId: 10, settleMs: args.settleMs };
      },
      navigateTab: async (args) => {
        calls.push(['navigateTab', args]);
        return { tabId: args.tabId, settleMs: args.settleMs };
      },
      reloadTab: noop,
      tabHistory: noop,
      activateTab: noop,
      updateTab: noop,
      closeTab: noop,
      lockTab: noop,
      unlockTab: noop,
      releaseSession: noop,
    },
    windowController: {
      listWindows: noop,
      openWindow: noop,
      focusWindow: noop,
      closeWindow: noop,
    },
    pageController: {
      interact: async (args) => {
        calls.push(['interact', args]);
        return { action: args.action, tabId: args.tabId, ref: args.ref };
      },
    },
    networkManager: {},
  });

  const openRes = await dispatcher.dispatch({
    type: 'OPEN_TAB',
    clientId: 'c1',
    url: 'https://example.com',
    settleMs: 1500,
  });
  assert.equal(openRes.settleMs, 1500);

  const navRes = await dispatcher.dispatch({
    type: 'NAVIGATE_TAB',
    clientId: 'c1',
    tabId: 10,
    url: 'https://example.com/next',
    settleMs: 2000,
  });
  assert.equal(navRes.settleMs, 2000);

  const interactRes = await dispatcher.dispatch({
    type: 'INTERACT_PAGE',
    clientId: 'c1',
    tabId: 10,
    action: 'click',
    ref: '@e1',
    snapshotId: 'snap-1',
    settleMs: 500,
  });
  assert.equal(interactRes.action, 'click');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2][0], 'interact');
  assert.equal(calls[2][1].ref, '@e1');
  assert.equal(calls[2][1].settleMs, 500);
});
