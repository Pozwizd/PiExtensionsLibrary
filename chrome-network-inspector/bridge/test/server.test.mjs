import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const SERVER_PATH = new URL('../server.mjs', import.meta.url);
const TOKEN = 'test-token-'.padEnd(64, 'a');
const EXTENSION_ID = 'a'.repeat(32);
const ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const BROWSER_A = '11111111-1111-4111-8111-111111111111:regular';
const BROWSER_B = '22222222-2222-4222-8222-222222222222:regular';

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
    await new Promise((resolve) => setTimeout(resolve, 50));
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

test('bridge authenticates and routes multiple browser WebSockets independently', async (t) => {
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
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  t.after(() => {
    if (!child.killed) child.kill();
  });

  const statusUrl = `http://127.0.0.1:${httpPort}/status`;
  const authHeaders = { authorization: `Bearer ${TOKEN}` };
  const unauthorized = await waitForStatus(statusUrl, {});
  assert.equal(unauthorized.status, 401);

  const authorized = await fetch(statusUrl, { headers: authHeaders });
  assert.equal(authorized.status, 200);
  assert.equal((await authorized.json()).bridgeProtocolVersion, 4);

  const wrongOrigin = new WebSocket(`ws://127.0.0.1:${wsPort}/extension`, { origin: 'https://example.com' });
  await once(wrongOrigin, 'open');
  const wrongOriginClose = await waitForWsClose(wrongOrigin);
  assert.equal(wrongOriginClose.code, 4003);

  const wrongToken = new WebSocket(`ws://127.0.0.1:${wsPort}/extension`, { origin: ORIGIN });
  await once(wrongToken, 'open');
  wrongToken.send(JSON.stringify({
    type: 'AUTH',
    token: 'x'.repeat(64),
    extensionId: EXTENSION_ID,
    protocolVersion: 4,
    browser: { browserId: BROWSER_A, label: 'Browser A', product: 'Chrome', context: 'regular' },
  }));
  const authError = await waitForWsMessage(wrongToken, 'AUTH_ERROR');
  assert.equal(authError.error, 'AUTH_FAILED');
  assert.equal((await waitForWsClose(wrongToken)).code, 4003);

  const tabsResponsePromise = fetch(`http://127.0.0.1:${httpPort}/tabs`, { headers: authHeaders });
  await new Promise((resolve) => setTimeout(resolve, 75));

  let receivedSelectedTabId;
  let receivedClientId;
  let receivedSnapshotClientId;
  const socket = new WebSocket(`ws://127.0.0.1:${wsPort}/extension`, { origin: ORIGIN });
  socket.on('message', (raw) => {
    const message = JSON.parse(String(raw));
    if (message.type === 'GET_TABS' && message.id) {
      socket.send(JSON.stringify({
        type: 'RESPONSE',
        id: message.id,
        ok: true,
        tabs: [{ tabId: 1, windowId: 1, title: 'Test tab', url: 'https://example.com/' }],
      }));
    }
    if (message.type === 'GET_ACTIVE_TAB_IMAGES' && message.id) {
      receivedSelectedTabId = message.tabId;
      socket.send(JSON.stringify({ type: 'RESPONSE', id: message.id, ok: true, images: [], imageCount: 0 }));
    }
    if (message.type === 'GET_NETWORK_CAPTURE_STATUS' && message.id) {
      receivedClientId = message.clientId;
      socket.send(JSON.stringify({ type: 'RESPONSE', id: message.id, ok: true, active: false }));
    }
    if (message.type === 'GET_TAB_TEXT' && message.id) {
      receivedSnapshotClientId = message.clientId;
      socket.send(JSON.stringify({
        type: 'RESPONSE', id: message.id, ok: true, snapshotId: 'snapshot-a', tabId: message.tabId,
        text: 'page', sourceTextLength: 4, offset: 0,
      }));
    }
  });
  await once(socket, 'open');
  const authOkPromise = waitForWsMessage(socket, 'AUTH_OK');
  socket.send(JSON.stringify({
    type: 'AUTH',
    token: TOKEN,
    extensionId: EXTENSION_ID,
    version: 'test',
    protocolVersion: 4,
    browser: { browserId: BROWSER_A, label: 'Browser \u001b[31mA', product: 'Chrome', context: 'regular' },
  }));
  const authOk = await authOkPromise;
  assert.equal(authOk.protocolVersion, 4);
  assert.equal(authOk.browserId, BROWSER_A);
  socket.send(JSON.stringify({ type: 'STATE', enabled: true }));

  const tabsResponse = await tabsResponsePromise;
  assert.equal(tabsResponse.status, 200);
  assert.equal((await tabsResponse.json()).tabs[0].title, 'Test tab');

  const socketB = new WebSocket(`ws://127.0.0.1:${wsPort}/extension`, { origin: ORIGIN });
  socketB.on('message', (raw) => {
    const message = JSON.parse(String(raw));
    if (message.type === 'GET_TABS' && message.id) {
      socketB.send(JSON.stringify({
        type: 'RESPONSE',
        id: message.id,
        ok: true,
        tabs: [{ tabId: 2, windowId: 2, title: 'Second browser tab', url: 'https://second.example/' }],
      }));
    }
  });
  await once(socketB, 'open');
  const authOkBPromise = waitForWsMessage(socketB, 'AUTH_OK');
  socketB.send(JSON.stringify({
    type: 'AUTH',
    token: TOKEN,
    extensionId: EXTENSION_ID,
    version: 'test',
    protocolVersion: 4,
    browser: { browserId: BROWSER_B, label: 'Browser B', product: 'Edge', context: 'regular' },
  }));
  await authOkBPromise;
  socketB.send(JSON.stringify({ type: 'STATE', enabled: true }));

  const browsersResponse = await fetch(`http://127.0.0.1:${httpPort}/browsers`, { headers: authHeaders });
  assert.equal(browsersResponse.status, 200);
  const browserPayload = await browsersResponse.json();
  assert.deepEqual(browserPayload.browsers.map((item) => item.browserId).sort(), [BROWSER_A, BROWSER_B]);
  assert.doesNotMatch(browserPayload.browsers.find((item) => item.browserId === BROWSER_A).label, /[\u0000-\u001f\u007f-\u009f]/);

  const selectedText = await fetch(
    `http://127.0.0.1:${httpPort}/tab/text?browserId=${encodeURIComponent(BROWSER_A)}&tabId=1`,
    { headers: { ...authHeaders, 'x-pi-client-id': 'snapshot-session' } },
  );
  assert.equal(selectedText.status, 200);
  assert.equal(receivedSnapshotClientId, 'snapshot-session');

  const selectedImages = await fetch(
    `http://127.0.0.1:${httpPort}/get_active_tab_images?browserId=${encodeURIComponent(BROWSER_A)}&tabId=77`,
    { headers: authHeaders },
  );
  assert.equal(selectedImages.status, 200);
  assert.equal(receivedSelectedTabId, 77);

  const browserBTabs = await fetch(`http://127.0.0.1:${httpPort}/tabs?browserId=${encodeURIComponent(BROWSER_B)}`, { headers: authHeaders });
  assert.equal(browserBTabs.status, 200);
  assert.equal((await browserBTabs.json()).tabs[0].title, 'Second browser tab');

  const missingClientId = await fetch(`http://127.0.0.1:${httpPort}/network/status?browserId=${encodeURIComponent(BROWSER_A)}`, { headers: authHeaders });
  assert.equal(missingClientId.status, 400);
  assert.equal((await missingClientId.json()).error, 'PI_CLIENT_ID_REQUIRED');

  const captureStatus = await fetch(
    `http://127.0.0.1:${httpPort}/network/status?browserId=${encodeURIComponent(BROWSER_A)}`,
    { headers: { ...authHeaders, 'x-pi-client-id': 'pi-session-test' } },
  );
  assert.equal(captureStatus.status, 200);
  assert.equal(receivedClientId, 'pi-session-test');

  const ambiguousTabs = await fetch(`http://127.0.0.1:${httpPort}/tabs`, { headers: authHeaders });
  assert.equal(ambiguousTabs.status, 503);
  assert.equal((await ambiguousTabs.json()).error, 'BROWSER_SELECTION_REQUIRED');
  assert.equal(socket.readyState, WebSocket.OPEN);

  const connectedDeadline = Date.now() + 2000;
  let connectedStatus;
  while (Date.now() < connectedDeadline) {
    const response = await fetch(statusUrl, { headers: authHeaders });
    connectedStatus = await response.json();
    if (connectedStatus.connected && connectedStatus.enabled) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(connectedStatus?.connected, true, stderr);
  assert.equal(connectedStatus?.enabled, true, stderr);
  assert.equal(connectedStatus?.browserCount, 2, stderr);
  socket.close();
  socketB.close();
});
