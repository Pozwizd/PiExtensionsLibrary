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
const BRIDGE_PROTOCOL_VERSION = 3;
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

let extensionSocket = null;
let extensionEnabled = false;
const pending = new Map();
const extensionConnectionWaiters = new Set();

function ts() {
  return new Date().toISOString();
}

function log(...args) {
  // stdout is reserved for the MCP stdio protocol.
  console.error(`[bridge ${ts()}]`, ...args);
}

function warn(...args) {
  console.warn(`[bridge ${ts()}]`, ...args);
}

function errorLog(...args) {
  console.error(`[bridge ${ts()}]`, ...args);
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

function connectionStatus() {
  return {
    connected: !!extensionSocket && extensionSocket.readyState === 1,
    enabled: extensionEnabled
  };
}

function failPendingAll(reason) {
  for (const [id, item] of pending.entries()) {
    clearTimeout(item.timer);
    item.reject(new Error(reason));
    pending.delete(id);
  }
  log('failPendingAll', reason);
}

function waitForExtensionConnection() {
  if (extensionSocket?.readyState === 1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null };
    waiter.timer = setTimeout(() => {
      extensionConnectionWaiters.delete(waiter);
      reject(new Error('EXTENSION_NOT_CONNECTED'));
    }, EXTENSION_CONNECT_TIMEOUT_MS);
    extensionConnectionWaiters.add(waiter);
  });
}

function resolveExtensionConnectionWaiters() {
  for (const waiter of extensionConnectionWaiters) {
    clearTimeout(waiter.timer);
    waiter.resolve();
    extensionConnectionWaiters.delete(waiter);
  }
}

function sendToExtension(message) {
  if (!extensionSocket || extensionSocket.readyState !== 1) {
    throw new Error('EXTENSION_NOT_CONNECTED');
  }

  extensionSocket.send(JSON.stringify(message));
}

async function requestFromExtension(type, payload = {}) {
  await waitForExtensionConnection();
  const id = randomUUID();
  log('requestFromExtension', { id, type });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      warn('request timeout', { id, type });
      reject(new Error('EXTENSION_TIMEOUT'));
    }, REQUEST_TIMEOUT_MS);

    pending.set(id, { resolve, reject, timer, type });

    try {
      sendToExtension({ id, type, ...payload });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      warn('request send failed', { id, type, error: error?.message || String(error) });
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
  log('extension WS candidate', { remoteAddress: req?.socket?.remoteAddress || 'unknown', origin: origin || '(missing)' });

  if (!allowedExtensionOrigin(origin)) {
    warn('rejected extension WS origin', origin || '(missing)');
    socket.close(4003, 'ORIGIN_NOT_ALLOWED');
    return;
  }

  let authenticated = false;
  let heartbeatTimer = null;
  let lastPongAt = Date.now();
  const authTimer = setTimeout(() => {
    if (!authenticated) socket.close(4003, 'AUTH_TIMEOUT');
  }, AUTH_TIMEOUT_MS);

  const closeSocket = (code, reason) => {
    clearTimeout(authTimer);
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (extensionSocket === socket) {
      warn('extension WS disconnected', { code, reason: String(reason || '') });
      extensionSocket = null;
      extensionEnabled = false;
      failPendingAll('EXTENSION_DISCONNECTED');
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
      if (
        message.type !== 'AUTH' ||
        !safeEqual(message.token, BRIDGE_TOKEN) ||
        !safeEqual(origin, expectedOrigin)
      ) {
        warn('extension WS authentication failed', { origin });
        socket.send(JSON.stringify({ type: 'AUTH_ERROR', error: 'AUTH_FAILED' }));
        socket.close(4003, 'AUTH_FAILED');
        return;
      }

      authenticated = true;
      clearTimeout(authTimer);
      if (extensionSocket && extensionSocket !== socket) {
        failPendingAll('EXTENSION_DISCONNECTED');
        warn('closing previous authenticated extension WS connection');
        try {
          extensionSocket.close(4000, 'REPLACED');
        } catch {
          // ignore
        }
      }
      extensionSocket = socket;
      extensionEnabled = false;
      resolveExtensionConnectionWaiters();
      socket.send(JSON.stringify({ type: 'AUTH_OK', protocolVersion: BRIDGE_PROTOCOL_VERSION }));
      socket.send(JSON.stringify({ type: 'GET_STATE' }));
      log('extension WS authenticated', { extensionId, version: message.version || 'unknown' });

      heartbeatTimer = setInterval(() => {
        try {
          if (Date.now() - lastPongAt > HEARTBEAT_MS * 3) {
            warn('extension heartbeat timed out');
            socket.terminate();
            return;
          }
          if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'PING', ts: Date.now() }));
        } catch (error) {
          warn('heartbeat send failed', error?.message || String(error));
        }
      }, HEARTBEAT_MS);
      return;
    }

    if (socket !== extensionSocket) return;
    if (message.type === 'HELLO') {
      log('extension HELLO', message.version || 'unknown');
      return;
    }
    if (message.type === 'PONG') {
      lastPongAt = Date.now();
      return;
    }
    if (message.type === 'STATE') {
      extensionEnabled = !!message.enabled;
      log('extension STATE', { enabled: extensionEnabled });
      return;
    }
    if (message.type === 'RESPONSE' && message.id) {
      const item = pending.get(message.id);
      if (!item) {
        warn('response for unknown request', message.id);
        return;
      }

      clearTimeout(item.timer);
      pending.delete(message.id);
      if (message.ok) {
        log('response ok', { id: message.id, type: item.type, textLength: message.text?.length || 0 });
        item.resolve(message);
      } else {
        warn('response error', { id: message.id, type: item.type, error: message.error || 'EXTENSION_ERROR' });
        item.reject(new Error(message.error || 'EXTENSION_ERROR'));
      }
    }
  });

  socket.on('close', closeSocket);
  socket.on('error', (error) => {
    warn('extension WS error', error?.message || String(error));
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
  if (!safeEqual(authorization, `Bearer ${BRIDGE_TOKEN}`)) {
    warn('HTTP authentication failed', { method: req.method, path: url.pathname });
    return respondJson(401, { ok: false, error: 'BRIDGE_AUTH_REQUIRED' }, { 'www-authenticate': 'Bearer' });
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

  if (req.method === 'GET' && url.pathname === '/tabs') {
    log('HTTP /tabs');
    try {
      const response = await requestFromExtension('GET_TABS');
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
      const response = await requestFromExtension('GET_TAB_TEXT', { tabId, snapshotId, offset, maxChars });
      return respondJson(200, { ok: true, ...extensionPayload(response) });
    } catch (error) {
      warn('HTTP /tab/text failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/get_active_tab_text') {
    log('HTTP /get_active_tab_text');
    try {
      const response = await requestFromExtension('GET_ACTIVE_TAB_TEXT');
      return respondJson(200, {
        ok: true,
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
      const response = await requestFromExtension('GET_ACTIVE_TAB_IMAGES');
      return respondJson(200, {
        ok: true,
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
      const response = await requestFromExtension('GET_ACTIVE_TAB_IMAGE', { frameId, index });
      return respondJson(200, {
        ok: true,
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
      const response = await requestFromExtension('CAPTURE_ACTIVE_TAB');
      return respondJson(200, {
        ok: true,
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
      const response = await requestFromExtension('START_NETWORK_CAPTURE', { options });
      return respondJson(200, { ok: true, ...extensionPayload(response) });
    } catch (error) {
      warn('HTTP /network/start failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/network/status') {
    log('HTTP /network/status');
    try {
      const response = await requestFromExtension('GET_NETWORK_CAPTURE_STATUS');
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
      const response = await requestFromExtension('GET_NETWORK_REQUESTS', { options });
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
      const response = await requestFromExtension('GET_NETWORK_EXCHANGE', { requestId, options });
      return respondJson(200, { ok: true, ...extensionPayload(response) });
    } catch (error) {
      warn('HTTP /network/exchange failed', error?.message || String(error));
      return respondJson(503, { ok: false, error: error?.message || String(error) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/network/stop') {
    log('HTTP /network/stop');
    try {
      const response = await requestFromExtension('STOP_NETWORK_CAPTURE');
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
