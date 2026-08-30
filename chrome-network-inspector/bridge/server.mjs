import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { WebSocketServer } from 'ws';

function readPort(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

const WS_PORT = readPort(process.env.CHROME_AGENT_WS_PORT, 17373);
const HTTP_PORT = readPort(process.env.CHROME_AGENT_HTTP_PORT, 17374);
const REQUEST_TIMEOUT_MS = 20000;
const HEARTBEAT_MS = 15000;
const AUTH_TIMEOUT_MS = 5000;
const EXTENSION_CONNECT_TIMEOUT_MS = 10000;
const MAX_WS_PAYLOAD_BYTES = 1024 * 1024;
const BRIDGE_PROTOCOL_VERSION = 4;
const TOKEN_FILE = process.env.CHROME_AGENT_BRIDGE_TOKEN_FILE || join(homedir(), '.pi', 'agent', 'chrome-network-inspector', 'bridge-token');
const EXPECTED_EXTENSION_ORIGIN = String(process.env.CHROME_AGENT_EXTENSION_ORIGIN || '').replace(/\/$/, '');

function loadBridgeToken() {
  const configured = String(process.env.CHROME_AGENT_BRIDGE_TOKEN || '').trim();
  if (configured.length >= 32 && configured.length <= 512) return configured;
  if (configured) throw new Error('CHROME_AGENT_BRIDGE_TOKEN must contain between 32 and 512 characters.');

  if (existsSync(TOKEN_FILE)) {
    const existing = readFileSync(TOKEN_FILE, 'utf8').trim();
    if (existing.length >= 32 && existing.length <= 512) return existing;
    throw new Error(`Bridge token file is invalid: ${TOKEN_FILE}`);
  }

  const generated = randomBytes(32).toString('hex');
  try {
    mkdirSync(dirname(TOKEN_FILE), { recursive: true, mode: 0o700 });
    writeFileSync(TOKEN_FILE, `${generated}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return generated;
  } catch (error) {
    if (error?.code === 'EEXIST') {
      const existing = readFileSync(TOKEN_FILE, 'utf8').trim();
      if (existing.length >= 32 && existing.length <= 512) return existing;
    }
    throw error;
  }
}

const BRIDGE_TOKEN = loadBridgeToken();

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left || ''), 'utf8');
  const rightBuffer = Buffer.from(String(right || ''), 'utf8');
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function allowedExtensionOrigin(origin) {
  const normalized = String(origin || '').replace(/\/$/, '');
  if (EXPECTED_EXTENSION_ORIGIN) return safeEqual(normalized, EXPECTED_EXTENSION_ORIGIN);
  return /^chrome-extension:\/\/[a-p]{32}$/.test(normalized);
}

const browsers = new Map();
const pending = new Map();
const browserConnectionWaiters = new Set();

function ts() {
  return new Date().toISOString();
}

function log(...args) {
  // Keep stdout unused so detached and diagnostic launches have predictable output.
  console.error(`[bridge ${ts()}]`, ...args);
}

function warn(...args) {
  console.warn(`[bridge ${ts()}]`, ...args);
}

function errorLog(...args) {
  console.error(`[bridge ${ts()}]`, ...args);
}

function safeDisplay(value, maxLength = 100) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function extensionPayload(response) {
  const { type: _type, id: _id, ok: _ok, ...payload } = response || {};
  return payload;
}

function queryBoolean(url, name, fallback = false) {
  const value = url.searchParams.get(name);
  if (value === null) return fallback;
  return value === 'true' || value === '1';
}

function browserSummary(connection) {
  return {
    browserId: connection.browserId,
    label: connection.label,
    product: connection.product,
    context: connection.context,
    extensionId: connection.extensionId,
    extensionVersion: connection.extensionVersion,
    enabled: connection.enabled === true,
    connected: connection.socket?.readyState === 1,
    connectedAt: connection.connectedAt,
    lastSeenAt: connection.lastSeenAt
  };
}

function connectedBrowserList() {
  return [...browsers.values()]
    .filter((connection) => connection.socket?.readyState === 1)
    .sort((left, right) => left.label.localeCompare(right.label))
    .map(browserSummary);
}

function connectionStatus() {
  const connectedBrowsers = connectedBrowserList();
  return {
    connected: connectedBrowsers.length > 0,
    enabled: connectedBrowsers.some((browser) => browser.enabled),
    browserCount: connectedBrowsers.length,
    browsers: connectedBrowsers
  };
}

function failPendingForBrowser(browserId, reason) {
  for (const [id, item] of pending.entries()) {
    if (item.browserId !== browserId) continue;
    clearTimeout(item.timer);
    item.reject(new Error(reason));
    pending.delete(id);
  }
  log('failPendingForBrowser', { browserId, reason });
}

function resolveBrowser(browserId) {
  const normalized = String(browserId || '').trim();
  if (normalized) {
    const connection = browsers.get(normalized);
    if (!connection || connection.socket?.readyState !== 1) throw new Error('BROWSER_NOT_CONNECTED');
    return connection;
  }

  const connected = [...browsers.values()].filter((connection) => connection.socket?.readyState === 1);
  if (connected.length === 0) throw new Error('EXTENSION_NOT_CONNECTED');
  if (connected.length > 1) throw new Error('BROWSER_SELECTION_REQUIRED');
  return connected[0];
}

function waitForBrowserConnection(browserId) {
  try {
    return Promise.resolve(resolveBrowser(browserId));
  } catch (error) {
    if (!['EXTENSION_NOT_CONNECTED', 'BROWSER_NOT_CONNECTED'].includes(error?.message)) return Promise.reject(error);
  }

  return new Promise((resolve, reject) => {
    const waiter = { browserId: String(browserId || ''), resolve, reject, timer: null };
    waiter.timer = setTimeout(() => {
      browserConnectionWaiters.delete(waiter);
      reject(new Error(waiter.browserId ? 'BROWSER_NOT_CONNECTED' : 'EXTENSION_NOT_CONNECTED'));
    }, EXTENSION_CONNECT_TIMEOUT_MS);
    browserConnectionWaiters.add(waiter);
  });
}

function resolveBrowserConnectionWaiters(browserId) {
  for (const waiter of browserConnectionWaiters) {
    if (waiter.browserId && waiter.browserId !== browserId) continue;
    try {
      const connection = resolveBrowser(waiter.browserId || browserId);
      clearTimeout(waiter.timer);
      waiter.resolve(connection);
      browserConnectionWaiters.delete(waiter);
    } catch {
      // A wildcard waiter remains pending when multiple browsers require selection.
    }
  }
}

async function requestFromExtension(browserId, type, payload = {}) {
  let connection = await waitForBrowserConnection(browserId);
  if (browsers.get(connection.browserId)?.socket !== connection.socket || connection.socket?.readyState !== 1) {
    connection = await waitForBrowserConnection(connection.browserId);
  }
  const id = randomUUID();
  log('requestFromExtension', { id, browserId: connection.browserId, type });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      warn('request timeout', { id, browserId: connection.browserId, type });
      reject(new Error('EXTENSION_TIMEOUT'));
    }, REQUEST_TIMEOUT_MS);

    pending.set(id, { resolve, reject, timer, type, browserId: connection.browserId });

    try {
      connection.socket.send(JSON.stringify({ id, type, ...payload }));
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      warn('request send failed', { id, browserId: connection.browserId, type, error: error?.message || String(error) });
      reject(error);
    }
  });
}

const wss = new WebSocketServer({
  host: '127.0.0.1',
  port: WS_PORT,
  path: '/extension',
  maxPayload: MAX_WS_PAYLOAD_BYTES,
  perMessageDeflate: false
});

wss.on('error', (error) => {
  if (error?.code === 'EADDRINUSE') {
    errorLog(`Cannot start: ws://127.0.0.1:${WS_PORT} is already in use. Another bridge instance is probably running.`);
  } else {
    errorLog('WebSocket server error', error?.message || String(error));
  }
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 25);
});

wss.on('listening', () => {
  log(`WebSocket listening ws://127.0.0.1:${WS_PORT}/extension`);
  log(`Bridge protocol v${BRIDGE_PROTOCOL_VERSION}; pairing token file: ${TOKEN_FILE}`);
});

wss.on('connection', (socket, req) => {
  const origin = String(req?.headers?.origin || '').replace(/\/$/, '');
  log('extension WS candidate', {
    remoteAddress: safeDisplay(req?.socket?.remoteAddress || 'unknown', 80),
    origin: safeDisplay(origin || '(missing)', 160)
  });

  if (!allowedExtensionOrigin(origin)) {
    warn('rejected extension WS origin', safeDisplay(origin || '(missing)', 160));
    socket.close(4003, 'ORIGIN_NOT_ALLOWED');
    return;
  }

  let authenticated = false;
  let browserId = '';
  let heartbeatTimer = null;
  let closed = false;
  let lastPongAt = Date.now();
  const authTimer = setTimeout(() => {
    if (!authenticated) socket.close(4003, 'AUTH_TIMEOUT');
  }, AUTH_TIMEOUT_MS);

  const closeSocket = (code, reason) => {
    if (closed) return;
    closed = true;
    clearTimeout(authTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    const connection = browserId ? browsers.get(browserId) : null;
    if (connection?.socket === socket) {
      browsers.delete(browserId);
      warn('browser WS disconnected', { browserId, code, reason: String(reason || '') });
      failPendingForBrowser(browserId, 'EXTENSION_DISCONNECTED');
    }
  };

  socket.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      warn('invalid JSON from extension');
      socket.close(4002, 'INVALID_JSON');
      return;
    }

    if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
      socket.close(4002, 'INVALID_MESSAGE');
      return;
    }

    if (!authenticated) {
      const extensionId = String(message.extensionId || '');
      const expectedOrigin = extensionId ? `chrome-extension://${extensionId}` : '';
      const browser = message.browser && typeof message.browser === 'object' ? message.browser : {};
      const candidateBrowserId = String(browser.browserId || '').trim();
      if (
        message.type !== 'AUTH' ||
        message.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
        !safeEqual(message.token, BRIDGE_TOKEN) ||
        !safeEqual(origin, expectedOrigin) ||
        !/^[a-f\d-]{36}:(regular|incognito)$/i.test(candidateBrowserId)
      ) {
        warn('extension WS authentication failed', {
          origin: safeDisplay(origin, 160),
          candidateBrowserId: safeDisplay(candidateBrowserId, 100)
        });
        socket.send(JSON.stringify({ type: 'AUTH_ERROR', error: 'AUTH_FAILED' }));
        socket.close(4003, 'AUTH_FAILED');
        return;
      }

      authenticated = true;
      browserId = candidateBrowserId;
      clearTimeout(authTimer);
      const previous = browsers.get(browserId);
      if (previous?.socket && previous.socket !== socket) {
        failPendingForBrowser(browserId, 'EXTENSION_DISCONNECTED');
        warn('closing previous socket for browser', browserId);
        try {
          previous.socket.close(4000, 'REPLACED');
        } catch {
          // ignore
        }
      }

      const now = ts();
      const connection = {
        browserId,
        socket,
        enabled: false,
        label: safeDisplay(browser.label || browser.product || 'Chromium', 100) || 'Chromium',
        product: safeDisplay(browser.product || 'Chromium', 40) || 'Chromium',
        context: browser.context === 'incognito' ? 'incognito' : 'regular',
        extensionId,
        extensionVersion: safeDisplay(message.version || 'unknown', 40),
        connectedAt: now,
        lastSeenAt: now
      };
      browsers.set(browserId, connection);
      resolveBrowserConnectionWaiters(browserId);
      socket.send(JSON.stringify({ type: 'AUTH_OK', protocolVersion: BRIDGE_PROTOCOL_VERSION, browserId }));
      socket.send(JSON.stringify({ type: 'GET_STATE' }));
      log('browser WS authenticated', browserSummary(connection));

      heartbeatTimer = setInterval(() => {
        try {
          if (Date.now() - lastPongAt > HEARTBEAT_MS * 3) {
            warn('browser heartbeat timed out', browserId);
            socket.terminate();
            return;
          }
          if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'PING', ts: Date.now() }));
        } catch (error) {
          warn('heartbeat send failed', { browserId, error: error?.message || String(error) });
        }
      }, HEARTBEAT_MS);
      return;
    }

    const connection = browsers.get(browserId);
    if (connection?.socket !== socket) return;
    connection.lastSeenAt = ts();
    if (message.type === 'HELLO') {
      log('browser HELLO', { browserId, version: message.version || 'unknown' });
      return;
    }
    if (message.type === 'PONG') {
      lastPongAt = Date.now();
      return;
    }
    if (message.type === 'STATE') {
      connection.enabled = !!message.enabled;
      log('browser STATE', { browserId, enabled: connection.enabled });
      return;
    }
    if (message.type === 'RESPONSE' && message.id) {
      const item = pending.get(message.id);
      if (!item || item.browserId !== browserId) {
        warn('response for unknown or mismatched request', { browserId, id: message.id });
        return;
      }

      clearTimeout(item.timer);
      pending.delete(message.id);
      if (message.ok) {
        log('response ok', { id: message.id, browserId, type: item.type, textLength: message.text?.length || 0 });
        item.resolve({ ...message, browserId });
      } else {
        warn('response error', { id: message.id, browserId, type: item.type, error: message.error || 'EXTENSION_ERROR' });
        item.reject(new Error(message.error || 'EXTENSION_ERROR'));
      }
    }
  });

  socket.on('close', closeSocket);
  socket.on('error', (error) => {
    warn('extension WS error', { browserId, error: error?.message || String(error) });
    closeSocket(1011, error?.message || 'socket error');
  });
});

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');

  const respondJson = (statusCode, payload, extraHeaders = {}) => {
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders
    });
    res.end(JSON.stringify(payload));
  };

  const authorization = String(req.headers.authorization || '');
  const browserId = url.searchParams.get('browserId') || '';
  const clientId = String(req.headers['x-pi-client-id'] || '').trim().slice(0, 128);
  if (!safeEqual(authorization, `Bearer ${BRIDGE_TOKEN}`)) {
    warn('HTTP authentication failed', { method: req.method, path: url.pathname });
    return respondJson(401, { ok: false, error: 'BRIDGE_AUTH_REQUIRED' }, { 'www-authenticate': 'Bearer' });
  }

  if ((url.pathname.startsWith('/network/') || url.pathname === '/tab/text') && !clientId) {
    return respondJson(400, { ok: false, error: 'PI_CLIENT_ID_REQUIRED' });
  }

  const rawTargetTabId = url.searchParams.get('tabId');
  const targetTabId = rawTargetTabId === null ? undefined : Number(rawTargetTabId);
  if (targetTabId !== undefined && (!Number.isInteger(targetTabId) || targetTabId < 0)) {
    return respondJson(400, { ok: false, error: 'INVALID_TAB_ID' });
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    const payload = {
      ok: true,
      bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION,
      authentication: 'bearer',
      ...connectionStatus()
    };
    log('HTTP /status', payload);
    return respondJson(200, payload);
  }

  if (req.method === 'GET' && url.pathname === '/browsers') {
    log('HTTP /browsers');
    if (connectedBrowserList().length === 0) {
      await waitForBrowserConnection('').catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return respondJson(200, { ok: true, browsers: connectedBrowserList() });
  }

  if (req.method === 'GET' && url.pathname === '/tabs') {
    log('HTTP /tabs');
    try {
      const response = await requestFromExtension(browserId, 'GET_TABS');
      return respondJson(200, { ok: true, ...extensionPayload(response) });
    } catch (error) {
      warn('HTTP /tabs failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/tab/text') {
    const rawTabId = url.searchParams.get('tabId');
    const tabId = rawTabId === null ? undefined : Number(rawTabId);
    const snapshotId = url.searchParams.get('snapshotId') || undefined;
    const offset = Number(url.searchParams.get('offset')) || 0;
    const maxChars = Number(url.searchParams.get('maxChars')) || 40000;
    if (tabId !== undefined && (!Number.isInteger(tabId) || tabId < 0)) {
      return respondJson(400, { ok: false, error: 'INVALID_TAB_ID' });
    }
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(maxChars) || maxChars < 1000 || maxChars > 100000) {
      return respondJson(400, { ok: false, error: 'INVALID_TEXT_RANGE' });
    }
    log('HTTP /tab/text', { tabId, snapshotId: snapshotId ? '[provided]' : undefined, offset, maxChars });
    try {
      const response = await requestFromExtension(browserId, 'GET_TAB_TEXT', { tabId, snapshotId, offset, maxChars, clientId });
      return respondJson(200, { ok: true, ...extensionPayload(response) });
    } catch (error) {
      warn('HTTP /tab/text failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/get_active_tab_text') {
    log('HTTP /get_active_tab_text');
    try {
      const response = await requestFromExtension(browserId, 'GET_ACTIVE_TAB_TEXT', { tabId: targetTabId });
      return respondJson(200, {
        ok: true,
        browserId: response.browserId,
        url: response.url,
        title: response.title,
        text: response.text,
        textMode: response.textMode,
        truncated: response.truncated,
        truncationReasons: response.truncationReasons,
        extraction: response.extraction,
        stats: response.stats,
        frameCount: response.frameCount,
        usefulFrameCount: response.usefulFrameCount,
        skippedNoisyFrameCount: response.skippedNoisyFrameCount
      });
    } catch (error) {
      warn('HTTP /get_active_tab_text failed', error?.message || String(error));
      return respondJson(503, {
        ok: false,
        error: error?.message || String(error)
      });
    }
  }

  if (req.method === 'GET' && url.pathname === '/get_active_tab_images') {
    log('HTTP /get_active_tab_images');
    try {
      const response = await requestFromExtension(browserId, 'GET_ACTIVE_TAB_IMAGES', { tabId: targetTabId });
      return respondJson(200, {
        ok: true,
        browserId: response.browserId,
        url: response.url,
        title: response.title,
        images: response.images,
        imageCount: response.imageCount,
        returnedImageCount: response.returnedImageCount,
        frameCount: response.frameCount,
        truncated: response.truncated
      });
    } catch (error) {
      warn('HTTP /get_active_tab_images failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/get_active_tab_image') {
    const frameId = Number(url.searchParams.get('frameId'));
    const index = Number(url.searchParams.get('index'));
    if (!Number.isInteger(frameId) || frameId < 0 || !Number.isInteger(index) || index < 0) {
      return respondJson(400, { ok: false, error: 'INVALID_IMAGE_SELECTOR' });
    }
    log('HTTP /get_active_tab_image', { frameId, index });
    try {
      const response = await requestFromExtension(browserId, 'GET_ACTIVE_TAB_IMAGE', { frameId, index, tabId: targetTabId });
      return respondJson(200, {
        ok: true,
        browserId: response.browserId,
        url: response.url,
        title: response.title,
        frameId: response.frameId,
        index: response.index,
        alt: response.alt,
        width: response.width,
        height: response.height,
        mimeType: response.mimeType,
        byteLength: response.byteLength,
        data: response.data
      });
    } catch (error) {
      warn('HTTP /get_active_tab_image failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/capture_active_tab') {
    log('HTTP /capture_active_tab');
    try {
      const response = await requestFromExtension(browserId, 'CAPTURE_ACTIVE_TAB', { tabId: targetTabId });
      return respondJson(200, {
        ok: true,
        browserId: response.browserId,
        url: response.url,
        title: response.title,
        mimeType: response.mimeType,
        byteLength: response.byteLength,
        data: response.data
      });
    } catch (error) {
      warn('HTTP /capture_active_tab failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/network/start') {
    const options = {
      maxRequests: Number(url.searchParams.get('maxRequests')) || undefined,
      maxBodyBytes: Number(url.searchParams.get('maxBodyBytes')) || undefined,
      captureTtlMs: Number(url.searchParams.get('captureTtlMs')) || undefined
    };
    log('HTTP /network/start', options);
    try {
      const response = await requestFromExtension(browserId, 'START_NETWORK_CAPTURE', { options, clientId, tabId: targetTabId });
      return respondJson(200, { ok: true, ...extensionPayload(response) });
    } catch (error) {
      warn('HTTP /network/start failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/network/status') {
    log('HTTP /network/status');
    try {
      const response = await requestFromExtension(browserId, 'GET_NETWORK_CAPTURE_STATUS', { clientId });
      return respondJson(200, { ok: true, ...extensionPayload(response) });
    } catch (error) {
      warn('HTTP /network/status failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/network/requests') {
    const options = {
      offset: Number(url.searchParams.get('offset')) || 0,
      limit: Number(url.searchParams.get('limit')) || 100,
      urlContains: url.searchParams.get('urlContains') || '',
      method: url.searchParams.get('method') || ''
    };
    log('HTTP /network/requests', options);
    try {
      const response = await requestFromExtension(browserId, 'GET_NETWORK_REQUESTS', { options, clientId });
      return respondJson(200, { ok: true, ...extensionPayload(response) });
    } catch (error) {
      warn('HTTP /network/requests failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/network/exchange') {
    const requestId = url.searchParams.get('id') || '';
    if (!requestId) return respondJson(400, { ok: false, error: 'NETWORK_REQUEST_ID_REQUIRED' });
    const options = {
      includeSensitive: queryBoolean(url, 'includeSensitive'),
      includeBodies: queryBoolean(url, 'includeBodies', true)
    };
    log('HTTP /network/exchange', { requestId, ...options });
    try {
      const response = await requestFromExtension(browserId, 'GET_NETWORK_EXCHANGE', { requestId, options, clientId });
      return respondJson(200, { ok: true, ...extensionPayload(response) });
    } catch (error) {
      warn('HTTP /network/exchange failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/network/stop') {
    log('HTTP /network/stop');
    try {
      const response = await requestFromExtension(browserId, 'STOP_NETWORK_CAPTURE', { clientId });
      return respondJson(200, { ok: true, ...extensionPayload(response) });
    } catch (error) {
      warn('HTTP /network/stop failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  warn('HTTP 404', req.method, url.pathname);
  return respondJson(404, { ok: false, error: 'NOT_FOUND' });
});

httpServer.on('error', (error) => {
  if (error?.code === 'EADDRINUSE') {
    errorLog(`Cannot start: http://127.0.0.1:${HTTP_PORT} is already in use. Another bridge instance is probably running.`);
  } else {
    errorLog('HTTP server error', error?.message || String(error));
  }
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 25);
});

httpServer.listen(HTTP_PORT, '127.0.0.1', () => {
  log(`HTTP listening http://127.0.0.1:${HTTP_PORT}`);
});
