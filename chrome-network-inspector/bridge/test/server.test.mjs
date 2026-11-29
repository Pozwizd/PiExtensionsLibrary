import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import {
  BRIDGE_PROTOCOL_VERSION,
  CAPABILITIES,
  MAX_HTTP_BODY_BYTES,
  MAX_WS_PAYLOAD_BYTES,
} from '../../extension/protocol/constants.js';
import {
  extractErrorCode,
  httpStatusForErrorCode,
} from '../../extension/protocol/errors.js';
import {
  isLoopbackOrPrivateHost,
  matchesOriginList,
  normalizeOriginPattern,
  oneLine,
  sanitizeUrl,
} from '../../extension/protocol/redaction.js';
import { createBridgeServer } from '../app.mjs';

const SERVER_PATH = new URL('../server.mjs', import.meta.url);
const TOKEN = 'test-token-'.padEnd(64, 'a');
const EXTENSION_ID = 'a'.repeat(32);
const ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const BROWSER_A = '11111111-1111-4111-8111-111111111111:regular';
const BROWSER_B = '22222222-2222-4222-8222-222222222222:incognito';
const SILENT_LOGGER = { log() {}, warn() {}, error() {} };

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  server.close();
  await once(server, 'close');
  return port;
}

async function waitForStatus(url, headers, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { headers });
      if (response.status > 0) return response;
    } catch {
      // Server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('bridge start timeout');
}

function waitForWsMessage(socket, type, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`WebSocket message timeout: ${type}`));
    }, timeoutMs);
    const onMessage = (raw) => {
      const message = JSON.parse(String(raw));
      if (message.type !== type) return;
      cleanup();
      resolve(message);
    };
    const onClose = (code, reason) => {
      cleanup();
      reject(new Error(`WebSocket closed before ${type}: ${code} ${String(reason)}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('close', onClose);
    };
    socket.on('message', onMessage);
    socket.on('close', onClose);
  });
}

function waitForWsClose(socket, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket close timeout')), timeoutMs);
    socket.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: String(reason) });
    });
  });
}

async function startInProcessBridge(t, overrides = {}) {
  const bridge = createBridgeServer({
    wsPort: 0,
    httpPort: 0,
    token: TOKEN,
    expectedExtensionOrigin: ORIGIN,
    extensionConnectTimeoutMs: 500,
    requestTimeoutMs: 1500,
    logger: SILENT_LOGGER,
    ...overrides,
  });
  await bridge.start();
  t.after(async () => {
    await bridge.close();
  });
  return bridge;
}

async function connectMockBrowser(t, wsPort, {
  browserId = BROWSER_A,
  label = 'Browser A',
  product = 'Chrome',
  context = 'regular',
  accessMode = 'tab-control',
  capabilities = [...CAPABILITIES],
  originPolicySummary = { mode: 'denylist', protectedCount: 2, allowedCount: 0 },
  onRequest = null,
} = {}) {
  const received = [];
  const socket = new WebSocket(`ws://127.0.0.1:${wsPort}/extension`, {
    origin: ORIGIN,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });
  t.after(() => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
    }
  });

  socket.on('message', (raw) => {
    const message = JSON.parse(String(raw));
    if (message.type === 'GET_STATE') {
      socket.send(
        JSON.stringify({
          type: 'STATE',
          accessMode,
          enabled: accessMode !== 'off',
          capabilities,
          originPolicySummary,
        }),
      );
      return;
    }
    if (message.type === 'PING') {
      socket.send(JSON.stringify({ type: 'PONG', ts: Date.now() }));
      return;
    }
    if (message.id && onRequest) {
      received.push(message);
      const reply = onRequest(message);
      if (reply === undefined) return;
      Promise.resolve(reply).then((resolved) => {
        if (resolved === undefined || socket.readyState !== WebSocket.OPEN) return;
        socket.send(JSON.stringify({ type: 'RESPONSE', id: message.id, ...resolved }));
      });
    }
  });

  await once(socket, 'open');
  const authOkPromise = waitForWsMessage(socket, 'AUTH_OK');
  socket.send(
    JSON.stringify({
      type: 'AUTH',
      token: TOKEN,
      extensionId: EXTENSION_ID,
      version: '2.0.0',
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      browser: { browserId, label, product, context },
      accessMode,
      capabilities,
      originPolicySummary,
    }),
  );
  const authOk = await authOkPromise;
  socket.send(
    JSON.stringify({
      type: 'HELLO',
      role: 'extension',
      version: '2.0.0',
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      accessMode,
      capabilities,
      originPolicySummary,
    }),
  );
  return { socket, authOk, received };
}

test('protocol layer exports v5 constants, error mapping, redaction, SSRF and origin matchers', () => {
  assert.equal(BRIDGE_PROTOCOL_VERSION, 5);
  assert.equal(MAX_WS_PAYLOAD_BYTES, 20 * 1024 * 1024);
  assert.equal(MAX_HTTP_BODY_BYTES, 256 * 1024);

  assert.equal(httpStatusForErrorCode('ACCESS_DISABLED'), 403);
  assert.equal(httpStatusForErrorCode('TAB_DISCARDED'), 409);
  assert.equal(httpStatusForErrorCode('TAB_LOCKED_BY_OTHER_SESSION'), 409);
  assert.equal(httpStatusForErrorCode('SNAPSHOT_EXPIRED'), 410);
  assert.equal(httpStatusForErrorCode('ACTION_RATE_LIMITED'), 429);
  assert.equal(httpStatusForErrorCode('SCREENSHOT_READBACK_FAILED'), 409);
  assert.equal(httpStatusForErrorCode('SCREENSHOT_CAPTURE_FAILED'), 503);
  assert.equal(httpStatusForErrorCode('PAGE_LOAD_TIMEOUT'), 504);
  assert.equal(httpStatusForErrorCode('UNSUPPORTED_IMAGE_TYPE:image/svg+xml'), 415);
  assert.equal(httpStatusForErrorCode('IMAGE_FETCH_HTTP_404'), 502);
  assert.equal(extractErrorCode(new Error('UNSUPPORTED_IMAGE_TYPE:image/svg+xml')), 'UNSUPPORTED_IMAGE_TYPE');
  assert.equal(extractErrorCode({ errorCode: 'TAB_NOT_FOUND', message: 'missing' }), 'TAB_NOT_FOUND');

  const redacted = sanitizeUrl('https://user:secretpass@example.com/login?passwd=abc&password=def&token=xyz&ok=1#frag');
  assert.doesNotMatch(redacted, /secretpass|abc|def|xyz|frag/);
  assert.match(redacted, /ok=1/);
  assert.equal(oneLine('Safe\u001b[31m red\u0007\nnext', 100), 'Safe[31m rednext');

  for (const host of [
    'localhost',
    'sub.localhost',
    '127.0.0.1',
    '127.42.0.9',
    '10.0.0.1',
    '172.16.5.4',
    '172.31.255.254',
    '192.168.1.10',
    '169.254.169.254',
    '0.0.0.0',
    '::1',
    '[::1]',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '[::ffff:7f00:1]',
    'service.local',
    'api.corp.internal',
  ]) {
    assert.equal(isLoopbackOrPrivateHost(host), true, `expected private/loopback: ${host}`);
  }
  for (const host of ['example.com', '8.8.8.8', '172.32.0.1', '192.169.1.1', '2606:4700::1']) {
    assert.equal(isLoopbackOrPrivateHost(host), false, `expected public: ${host}`);
  }

  assert.equal(normalizeOriginPattern('HTTPS://Bank.Example.com:443/path'), 'https://bank.example.com');
  assert.equal(normalizeOriginPattern('https://*.Corp.Internal'), 'https://*.corp.internal');
  assert.equal(normalizeOriginPattern('*.corp.internal'), '*.corp.internal');
  assert.equal(normalizeOriginPattern('localhost:3000'), 'localhost:3000');
  assert.equal(normalizeOriginPattern('localhost'), 'localhost');
  assert.equal(normalizeOriginPattern('javascript:alert(1)'), null);

  const patterns = ['https://bank.example.com', 'https://*.corp.internal', '*.staging.test', 'localhost:3000'];
  assert.equal(matchesOriginList('https://bank.example.com/account', patterns), true);
  assert.equal(matchesOriginList('http://bank.example.com/account', patterns), false);
  assert.equal(matchesOriginList('https://bank.example.com:8443/account', patterns), false);
  assert.equal(matchesOriginList('https://app.corp.internal/dashboard', patterns), true);
  assert.equal(matchesOriginList('https://evilcorp.internal/dashboard', patterns), false);
  assert.equal(matchesOriginList('http://api.staging.test:8080/v1', patterns), true);
  assert.equal(matchesOriginList('http://localhost:3000/home', patterns), true);
  assert.equal(matchesOriginList('http://localhost:4000/home', patterns), false);
});

test('bridge enforces Protocol v5 auth, version mismatch, origin verification and reports browser metadata', async (t) => {
  const bridge = await startInProcessBridge(t);
  const baseUrl = `http://127.0.0.1:${bridge.httpPort}`;
  const authHeaders = { authorization: `Bearer ${TOKEN}` };

  const unauth = await fetch(`${baseUrl}/status`);
  assert.equal(unauth.status, 401);
  assert.equal((await unauth.json()).errorCode, 'UNAUTHORIZED');

  const badOriginHttp = await fetch(`${baseUrl}/status`, {
    headers: { ...authHeaders, origin: 'https://evil.example' },
  });
  assert.equal(badOriginHttp.status, 403);
  assert.equal((await badOriginHttp.json()).errorCode, 'ORIGIN_NOT_ALLOWED');

  const statusRes = await fetch(`${baseUrl}/status`, { headers: authHeaders });
  assert.equal(statusRes.status, 200);
  const initialStatus = await statusRes.json();
  assert.equal(initialStatus.bridgeProtocolVersion, 5);
  assert.deepEqual(initialStatus.bridgeCapabilities, [...CAPABILITIES]);
  assert.ok(initialStatus.bridgeCapabilities.includes('dom-interaction-v1'));
  assert.equal(initialStatus.connected, false);

  // Wrong WS origin
  const wrongOrigin = new WebSocket(`ws://127.0.0.1:${bridge.wsPort}/extension`, {
    origin: 'https://example.com',
  });
  await once(wrongOrigin, 'open');
  assert.equal((await waitForWsClose(wrongOrigin)).code, 4003);

  // Wrong token
  const wrongToken = new WebSocket(`ws://127.0.0.1:${bridge.wsPort}/extension`, { origin: ORIGIN });
  await once(wrongToken, 'open');
  wrongToken.send(
    JSON.stringify({
      type: 'AUTH',
      token: 'x'.repeat(64),
      extensionId: EXTENSION_ID,
      protocolVersion: 5,
      browser: { browserId: BROWSER_A, label: 'Browser A', product: 'Chrome', context: 'regular' },
    }),
  );
  assert.equal((await waitForWsMessage(wrongToken, 'AUTH_ERROR')).error, 'AUTH_FAILED');
  assert.equal((await waitForWsClose(wrongToken)).code, 4003);

  // Protocol v4 mismatch -> 4004 BRIDGE_UPDATE_REQUIRED
  const oldVersion = new WebSocket(`ws://127.0.0.1:${bridge.wsPort}/extension`, { origin: ORIGIN });
  await once(oldVersion, 'open');
  oldVersion.send(
    JSON.stringify({
      type: 'AUTH',
      token: TOKEN,
      extensionId: EXTENSION_ID,
      protocolVersion: 4,
      browser: { browserId: BROWSER_A, label: 'Old Extension', product: 'Chrome', context: 'regular' },
    }),
  );
  const mismatchError = await waitForWsMessage(oldVersion, 'AUTH_ERROR');
  assert.equal(mismatchError.error, 'BRIDGE_UPDATE_REQUIRED');
  assert.equal(mismatchError.bridgeProtocolVersion, 5);
  const mismatchClose = await waitForWsClose(oldVersion);
  assert.equal(mismatchClose.code, 4004);
  assert.equal(mismatchClose.reason, 'BRIDGE_UPDATE_REQUIRED');

  // Valid Protocol v5 auth with full-control & dom-interaction-v1
  const { authOk } = await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    label: 'Browser \u001b[31mA',
    accessMode: 'full-control',
  });
  assert.equal(authOk.protocolVersion, 5);
  assert.equal(authOk.bridgeProtocolVersion, 5);
  assert.equal(authOk.browserId, BROWSER_A);

  const connectedStatus = await (await fetch(`${baseUrl}/status`, { headers: authHeaders })).json();
  assert.equal(connectedStatus.connected, true);
  assert.equal(connectedStatus.enabled, true);
  assert.equal(connectedStatus.browsers[0].accessMode, 'full-control');
  assert.ok(connectedStatus.browsers[0].capabilities.includes('dom-interaction-v1'));
  assert.equal(connectedStatus.browserCount, 1);
  assert.deepEqual(connectedStatus.browsers[0].capabilities, [...CAPABILITIES]);
  assert.deepEqual(connectedStatus.browsers[0].originPolicySummary, {
    mode: 'denylist',
    protectedCount: 2,
    allowedCount: 0,
  });
  assert.doesNotMatch(connectedStatus.browsers[0].label, /[\u0000-\u001f\u007f-\u009f]/);
});

test('bridge supports multi-browser routing, 20 MiB WS payloads, body validation and clientId enforcement', async (t) => {
  const bridge = await startInProcessBridge(t);
  const baseUrl = `http://127.0.0.1:${bridge.httpPort}`;
  const authHeaders = { authorization: `Bearer ${TOKEN}` };
  const largeBase64 = 'A'.repeat(3 * 1024 * 1024); // 3 MiB > old 1 MiB limit

  const mockA = await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    label: 'Browser A',
    product: 'Chrome',
    context: 'regular',
    onRequest(msg) {
      if (msg.type === 'GET_TABS') {
        return { ok: true, tabs: [{ tabId: 1, title: 'A Tab', url: 'https://a.example/' }], filters: msg };
      }
      if (msg.type === 'CAPTURE_ACTIVE_TAB') {
        return {
          ok: true,
          url: 'https://a.example/',
          title: 'Large Screenshot',
          mimeType: 'image/png',
          byteLength: largeBase64.length,
          data: largeBase64,
        };
      }
      return { ok: true, echo: msg };
    },
  });

  const mockB = await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_B,
    label: 'Browser B',
    product: 'Edge',
    context: 'incognito',
    onRequest(msg) {
      if (msg.type === 'GET_TABS') {
        return { ok: true, tabs: [{ tabId: 2, title: 'B Tab', url: 'https://b.example/' }] };
      }
      return { ok: true, browser: 'B', echo: msg };
    },
  });

  // Ambiguous routing without browserId -> 409 BROWSER_SELECTION_REQUIRED
  const ambiguous = await fetch(`${baseUrl}/tabs`, { headers: authHeaders });
  assert.equal(ambiguous.status, 409);
  assert.equal((await ambiguous.json()).errorCode, 'BROWSER_SELECTION_REQUIRED');

  // Unknown explicit browserId -> 404 BROWSER_NOT_FOUND
  const missingBrowser = await fetch(
    `${baseUrl}/tabs?browserId=${encodeURIComponent('99999999-9999-4999-8999-999999999999:regular')}`,
    { headers: authHeaders },
  );
  assert.equal(missingBrowser.status, 404);
  assert.equal((await missingBrowser.json()).errorCode, 'BROWSER_NOT_FOUND');

  // Query param routing + filter forwarding
  const tabsA = await fetch(
    `${baseUrl}/tabs?browserId=${encodeURIComponent(BROWSER_A)}&windowId=5&query=docs&onlyOwned=true`,
    { headers: { ...authHeaders, 'x-pi-client-id': 'pi-session-1' } },
  );
  assert.equal(tabsA.status, 200);
  const tabsAJson = await tabsA.json();
  assert.equal(tabsAJson.tabs[0].title, 'A Tab');
  assert.equal(tabsAJson.filters.windowId, 5);
  assert.equal(tabsAJson.filters.query, 'docs');
  assert.equal(tabsAJson.filters.onlyOwned, true);
  assert.equal(tabsAJson.filters.clientId, 'pi-session-1');

  // Large (> 2 MiB) WS payload transfer succeeds without closing WS
  const largeShot = await fetch(
    `${baseUrl}/tab/screenshot?browserId=${encodeURIComponent(BROWSER_A)}&tabId=1`,
    { headers: authHeaders },
  );
  assert.equal(largeShot.status, 200);
  const largeShotJson = await largeShot.json();
  assert.equal(largeShotJson.data.length, largeBase64.length);
  assert.equal(mockA.socket.readyState, WebSocket.OPEN);

  // Body browserId routing to Browser B
  const openOnB = await fetch(`${baseUrl}/tabs/open`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'content-type': 'application/json',
      'x-pi-client-id': 'pi-session-1',
    },
    body: JSON.stringify({ browserId: BROWSER_B, url: 'https://b.example/new' }),
  });
  assert.equal(openOnB.status, 200);
  const openOnBJson = await openOnB.json();
  assert.equal(openOnBJson.browser, 'B');
  assert.equal(openOnBJson.echo.type, 'OPEN_TAB');
  assert.equal(mockB.received.at(-1).url, 'https://b.example/new');

  // 400 INVALID_JSON on malformed body
  const invalidJson = await fetch(`${baseUrl}/tabs/open`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json', 'x-pi-client-id': 'pi-session-1' },
    body: '{"url": ',
  });
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).errorCode, 'INVALID_JSON');

  // 413 PAYLOAD_TOO_LARGE on > 256 KiB POST body
  const oversized = await fetch(`${baseUrl}/tabs/open`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json', 'x-pi-client-id': 'pi-session-1' },
    body: JSON.stringify({ browserId: BROWSER_A, url: `https://example.com/${'a'.repeat(MAX_HTTP_BODY_BYTES + 1024)}` }),
  });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).errorCode, 'PAYLOAD_TOO_LARGE');

  // 400 MISSING_CLIENT_ID enforcement across protected routes
  for (const [method, path, body] of [
    ['GET', `/tab/text?browserId=${encodeURIComponent(BROWSER_A)}`, undefined],
    ['GET', `/network/status?browserId=${encodeURIComponent(BROWSER_A)}`, undefined],
    ['POST', `/tabs/open?browserId=${encodeURIComponent(BROWSER_A)}`, JSON.stringify({ url: 'https://example.com' })],
    ['GET', `/windows?browserId=${encodeURIComponent(BROWSER_A)}`, undefined],
    ['POST', `/session/release`, JSON.stringify({})],
  ]) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...authHeaders, ...(body ? { 'content-type': 'application/json' } : {}) },
      body,
    });
    assert.equal(res.status, 400, `expected 400 MISSING_CLIENT_ID on ${method} ${path}`);
    assert.equal((await res.json()).errorCode, 'MISSING_CLIENT_ID');
  }
});

test('bridge maps extension semantic error codes to proper HTTP status codes', async (t) => {
  const bridge = await startInProcessBridge(t, { requestTimeoutMs: 250 });
  const baseUrl = `http://127.0.0.1:${bridge.httpPort}`;
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    'x-pi-client-id': 'pi-session-err',
    'content-type': 'application/json',
  };

  let nextError = null;
  let hangNext = false;

  await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    onRequest() {
      if (hangNext) {
        hangNext = false;
        return undefined; // trigger EXTENSION_TIMEOUT
      }
      if (nextError) {
        const err = nextError;
        nextError = null;
        return { ok: false, ...err };
      }
      return { ok: true };
    },
  });

  const cases = [
    [{ error: 'ACCESS_DISABLED', errorCode: 'ACCESS_DISABLED' }, 403],
    [{ error: 'CONTROL_MODE_REQUIRED', errorCode: 'CONTROL_MODE_REQUIRED' }, 403],
    [{ error: 'FULL_CONTROL_MODE_REQUIRED', errorCode: 'FULL_CONTROL_MODE_REQUIRED' }, 403],
    [{ error: 'SENSITIVE_FIELD_BLOCKED', errorCode: 'SENSITIVE_FIELD_BLOCKED' }, 403],
    [{ error: 'ORIGIN_BLOCKED', errorCode: 'ORIGIN_BLOCKED' }, 403],
    [{ error: 'TAB_CLOSE_PROTECTED', errorCode: 'TAB_CLOSE_PROTECTED' }, 403],
    [{ error: 'TAB_NOT_FOUND', errorCode: 'TAB_NOT_FOUND' }, 404],
    [{ error: 'WINDOW_NOT_FOUND', errorCode: 'WINDOW_NOT_FOUND' }, 404],
    [{ error: 'ELEMENT_NOT_FOUND', errorCode: 'ELEMENT_NOT_FOUND' }, 404],
    [
      {
        error: 'TAB_LOCKED_BY_OTHER_SESSION',
        errorCode: 'TAB_LOCKED_BY_OTHER_SESSION',
        details: { ownerClientId: 'other-session', expiresAt: '2026-11-22T15:00:00Z' },
      },
      409,
    ],
    [{ error: 'ELEMENT_NOT_INTERACTABLE', errorCode: 'ELEMENT_NOT_INTERACTABLE' }, 409],
    [{ error: 'STALE_ELEMENT_REF', errorCode: 'STALE_ELEMENT_REF' }, 409],
    [{ error: 'AGENT_TAB_QUOTA_EXCEEDED', errorCode: 'AGENT_TAB_QUOTA_EXCEEDED' }, 409],
    [{ error: 'SNAPSHOT_EXPIRED', errorCode: 'SNAPSHOT_EXPIRED' }, 410],
    [{ error: 'UNSUPPORTED_IMAGE_TYPE:image/svg+xml' }, 415],
    [{ error: 'ACTION_RATE_LIMITED', errorCode: 'ACTION_RATE_LIMITED' }, 429],
    [{ error: 'PAGE_LOAD_TIMEOUT', errorCode: 'PAGE_LOAD_TIMEOUT' }, 504],
    [{ error: 'WAIT_CONDITION_TIMEOUT', errorCode: 'WAIT_CONDITION_TIMEOUT' }, 504],
  ];

  for (const [errPayload, expectedStatus] of cases) {
    nextError = errPayload;
    const res = await fetch(`${baseUrl}/tabs/navigate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tabId: 10, url: 'https://example.com' }),
    });
    assert.equal(res.status, expectedStatus, `expected ${expectedStatus} for ${errPayload.error}`);
    const body = await res.json();
    assert.equal(body.ok, false);
    if (errPayload.details) {
      assert.deepEqual(body.details, errPayload.details);
    }
  }

  // Timeout -> 504 EXTENSION_TIMEOUT
  hangNext = true;
  const timedOut = await fetch(`${baseUrl}/tabs/reload`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ tabId: 10 }),
  });
  assert.equal(timedOut.status, 504);
  assert.equal((await timedOut.json()).errorCode, 'EXTENSION_TIMEOUT');
});

test('bridge routes all Tier 1 control, network and session release endpoints', async (t) => {
  const bridge = await startInProcessBridge(t);
  const baseUrl = `http://127.0.0.1:${bridge.httpPort}`;
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    'x-pi-client-id': 'pi-session-ctrl',
    'content-type': 'application/json',
  };

  const mockA = await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    label: 'Browser A',
    onRequest(msg) {
      return { ok: true, handledType: msg.type, payload: msg };
    },
  });

  const controlChecks = [
    ['POST', '/tabs/open', { url: 'https://example.com', active: false, waitForLoad: true, timeoutMs: 2000, settleMs: 600 }, 'OPEN_TAB'],
    ['POST', '/tabs/navigate', { tabId: 12, url: 'https://example.org', waitForLoad: true, settleMs: 500 }, 'NAVIGATE_TAB'],
    ['POST', '/tabs/reload', { tabId: 12, bypassCache: true, settleMs: 400 }, 'RELOAD_TAB'],
    ['POST', '/tabs/history', { tabId: 12, direction: 'back', settleMs: 300 }, 'TAB_HISTORY'],
    ['POST', '/tabs/activate', { tabId: 12, focusWindow: true }, 'ACTIVATE_TAB'],
    ['POST', '/tabs/update', { tabId: 12, pinned: true, muted: false }, 'UPDATE_TAB'],
    ['POST', '/tabs/close', { tabId: 12, force: false }, 'CLOSE_TAB'],
    ['POST', '/tabs/lock', { tabId: 12, ttlMs: 60000 }, 'LOCK_TAB'],
    ['POST', '/tabs/unlock', { tabId: 12 }, 'UNLOCK_TAB'],
    ['POST', '/tab/interact', { tabId: 12, action: 'click', ref: '@e3', snapshotId: 'snap-1', settleMs: 250 }, 'INTERACT_PAGE'],
    ['GET', '/windows?populate=true', undefined, 'LIST_WINDOWS'],
    ['POST', '/windows/open', { url: 'https://example.com', type: 'normal', focused: false, settleMs: 300 }, 'OPEN_WINDOW'],
    ['POST', '/windows/focus', { windowId: 3, focused: true }, 'FOCUS_WINDOW'],
    ['POST', '/windows/close', { windowId: 3, force: false }, 'CLOSE_WINDOW'],
    ['POST', '/network/start', { tabId: 12, ttlMs: 120000, maxRequests: 200, includeBodies: true, sensitive: false }, 'START_NETWORK_CAPTURE'],
    ['GET', '/network/status?tabId=12', undefined, 'GET_NETWORK_CAPTURE_STATUS'],
    ['GET', '/network/requests?tabId=12&method=POST&urlContains=api', undefined, 'GET_NETWORK_REQUESTS'],
    ['GET', '/network/exchange?tabId=12&requestId=req-1&sensitive=true&includeBodies=true', undefined, 'GET_NETWORK_EXCHANGE'],
    ['POST', '/network/stop', { tabId: 12, reason: 'done' }, 'STOP_NETWORK_CAPTURE'],
  ];

  for (const [method, path, body, expectedType] of controlChecks) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 200, `${method} ${path} should return 200`);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.handledType, expectedType);
    assert.equal(json.payload.clientId, 'pi-session-ctrl');
    if (body?.settleMs !== undefined) {
      assert.equal(json.payload.settleMs, body.settleMs);
    }
  }

  // Validation error checks
  const missingTabId = await fetch(`${baseUrl}/tabs/close`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(missingTabId.status, 400);
  assert.equal((await missingTabId.json()).errorCode, 'EXPLICIT_TAB_ID_REQUIRED');

  const badDirection = await fetch(`${baseUrl}/tabs/history`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ tabId: 12, direction: 'sideways' }),
  });
  assert.equal(badDirection.status, 400);
  assert.equal((await badDirection.json()).errorCode, 'INVALID_ACTION');

  const badInteractAction = await fetch(`${baseUrl}/tab/interact`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ tabId: 12, action: 'eval' }),
  });
  assert.equal(badInteractAction.status, 400);
  assert.equal((await badInteractAction.json()).errorCode, 'INVALID_ACTION');

  const badSettle = await fetch(`${baseUrl}/tabs/navigate`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ tabId: 12, url: 'https://example.com', settleMs: 99_999 }),
  });
  assert.equal(badSettle.status, 400);
  assert.equal((await badSettle.json()).errorCode, 'INVALID_REQUEST');

  // Connect second browser and verify /session/release fans out to both when browserId omitted
  const mockB = await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_B,
    label: 'Browser B',
    onRequest(msg) {
      return { ok: true, handledType: msg.type, releasedCount: 1 };
    },
  });

  const fanOut = await fetch(`${baseUrl}/session/release`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ reason: 'session_shutdown' }),
  });
  assert.equal(fanOut.status, 200);
  const fanOutJson = await fanOut.json();
  assert.equal(fanOutJson.ok, true);
  assert.equal(fanOutJson.releasedBrowserCount, 2);
  assert.equal(mockA.received.at(-1).type, 'RELEASE_SESSION');
  assert.equal(mockB.received.at(-1).type, 'RELEASE_SESSION');

  // Explicit browserId on /session/release routes only to target browser
  const singleRelease = await fetch(`${baseUrl}/session/release`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ browserId: BROWSER_B, reason: 'manual' }),
  });
  assert.equal(singleRelease.status, 200);
  const singleJson = await singleRelease.json();
  assert.equal(singleJson.browserId, BROWSER_B);
  assert.equal(singleJson.handledType, 'RELEASE_SESSION');
});

test('CLI server.mjs smoke test starts, serves Protocol v5 status, keeps stdout clean', async (t) => {
  const wsPort = await freePort();
  const httpPort = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(SERVER_PATH)], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    windowsHide: true,
    env: {
      ...process.env,
      CHROME_AGENT_WS_PORT: String(wsPort),
      CHROME_AGENT_HTTP_PORT: String(httpPort),
      CHROME_AGENT_BRIDGE_TOKEN: TOKEN,
      CHROME_AGENT_EXTENSION_ORIGIN: ORIGIN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  t.after(() => {
    if (!child.killed) child.kill();
  });

  const statusUrl = `http://127.0.0.1:${httpPort}/status`;
  const unauthorized = await waitForStatus(statusUrl, {});
  assert.equal(unauthorized.status, 401);

  const authorized = await fetch(statusUrl, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(authorized.status, 200);
  const status = await authorized.json();
  assert.equal(status.ok, true);
  assert.equal(status.bridgeProtocolVersion, 5);
  assert.deepEqual(status.bridgeCapabilities, [...CAPABILITIES]);

  const unauthShutdown = await fetch(`http://127.0.0.1:${httpPort}/admin/shutdown`, { method: 'POST' });
  assert.equal(unauthShutdown.status, 401);

  const exitPromise = once(child, 'exit');
  const authShutdown = await fetch(`http://127.0.0.1:${httpPort}/admin/shutdown`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(authShutdown.status, 200);
  const shutdownJson = await authShutdown.json();
  assert.equal(shutdownJson.ok, true);
  assert.equal(shutdownJson.shuttingDown, true);
  const [exitCode] = await exitPromise;
  assert.equal(exitCode, 0);
  assert.equal(stdout, '', `CLI stdout should stay empty; stderr=${stderr}`);
});
