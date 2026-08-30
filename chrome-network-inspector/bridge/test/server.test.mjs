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

test('bridge requires HTTP bearer auth and authenticates the extension WebSocket', async (t) => {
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
  assert.equal((await authorized.json()).bridgeProtocolVersion, 3);

  const wrongOrigin = new WebSocket(`ws://127.0.0.1:${wsPort}/extension`, { origin: 'https://example.com' });
  await once(wrongOrigin, 'open');
  const wrongOriginClose = await waitForWsClose(wrongOrigin);
  assert.equal(wrongOriginClose.code, 4003);

  const wrongToken = new WebSocket(`ws://127.0.0.1:${wsPort}/extension`, { origin: ORIGIN });
  await once(wrongToken, 'open');
  wrongToken.send(JSON.stringify({ type: 'AUTH', token: 'x'.repeat(64), extensionId: EXTENSION_ID }));
  const authError = await waitForWsMessage(wrongToken, 'AUTH_ERROR');
  assert.equal(authError.error, 'AUTH_FAILED');
  assert.equal((await waitForWsClose(wrongToken)).code, 4003);

  const tabsResponsePromise = fetch(`http://127.0.0.1:${httpPort}/tabs`, { headers: authHeaders });
  await new Promise((resolve) => setTimeout(resolve, 75));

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
  });
  await once(socket, 'open');
  const authOkPromise = waitForWsMessage(socket, 'AUTH_OK');
  socket.send(JSON.stringify({ type: 'AUTH', token: TOKEN, extensionId: EXTENSION_ID, version: 'test' }));
  const authOk = await authOkPromise;
  assert.equal(authOk.protocolVersion, 3);
  socket.send(JSON.stringify({ type: 'STATE', enabled: true }));

  const tabsResponse = await tabsResponsePromise;
  assert.equal(tabsResponse.status, 200);
  assert.equal((await tabsResponse.json()).tabs[0].title, 'Test tab');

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
  socket.close();
});
