import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

function readPort(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

const WS_PORT = readPort(process.env.CHROME_AGENT_WS_PORT, 17373);
const HTTP_PORT = readPort(process.env.CHROME_AGENT_HTTP_PORT, 17374);
const REQUEST_TIMEOUT_MS = 20000;
const HEARTBEAT_MS = 15000;

let extensionSocket = null;
let extensionEnabled = false;
const pending = new Map();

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

function textResult(text) {
  return { content: [{ type: 'text', text }] };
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

function sendToExtension(message) {
  if (!extensionSocket || extensionSocket.readyState !== 1) {
    throw new Error('EXTENSION_NOT_CONNECTED');
  }

  extensionSocket.send(JSON.stringify(message));
}

function requestFromExtension(type, payload = {}) {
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

const wss = new WebSocketServer({ host: '127.0.0.1', port: WS_PORT, path: '/extension' });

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
});

wss.on('connection', (socket, req) => {
  log('extension WS connected', req?.socket?.remoteAddress || 'unknown');
  let heartbeatTimer = null;

  if (extensionSocket && extensionSocket !== socket) {
    warn('closing previous extension WS connection');
    try {
      extensionSocket.close();
    } catch (_) {
      // ignore
    }
  }

  extensionSocket = socket;

  try {
    extensionSocket.send(JSON.stringify({ type: 'GET_STATE' }));
    log('sent GET_STATE to extension');
  } catch (error) {
    warn('failed to send GET_STATE', error?.message || String(error));
  }

  heartbeatTimer = setInterval(() => {
    try {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify({ type: 'PING', ts: Date.now() }));
      }
    } catch (error) {
      warn('heartbeat send failed', error?.message || String(error));
    }
  }, HEARTBEAT_MS);

  socket.on('message', (raw) => {
    let message;

    try {
      message = JSON.parse(String(raw));
    } catch {
      warn('invalid JSON from extension');
      return;
    }

    if (!message || typeof message !== 'object') {
      warn('ignored non-object extension message');
      return;
    }

    if (message.type === 'HELLO') {
      log('extension HELLO', message.version || 'unknown');
      return;
    }

    if (message.type === 'PONG') {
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

  const onClose = (event) => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    if (extensionSocket === socket) {
      warn('extension WS disconnected', event?.type || 'unknown');
      extensionSocket = null;
      extensionEnabled = false;
      failPendingAll('EXTENSION_DISCONNECTED');
    }
  };

  socket.on('close', onClose);
  socket.on('error', onClose);
});

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');

  const respondJson = (statusCode, payload) => {
    res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  if (req.method === 'GET' && url.pathname === '/status') {
    const payload = { ok: true, ...connectionStatus() };
    log('HTTP /status', payload);
    return respondJson(200, payload);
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
      maxBodyBytes: Number(url.searchParams.get('maxBodyBytes')) || undefined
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

const mcp = new Server(
  {
    name: 'chrome-agent-network-bridge',
    version: '0.4.0'
  },
  {
    capabilities: {
      tools: {}
    }
  }
);

mcp.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'get_active_tab_text',
        description: 'Get full plain text from the currently active Chrome tab.',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false
        }
      },
      {
        name: 'get_agent_access_status',
        description: 'Show whether extension is connected and enabled.',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false
        }
      }
    ]
  };
});

mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
  const toolName = request.params.name;
  log('MCP call', toolName);

  if (toolName === 'get_agent_access_status') {
    return textResult(JSON.stringify(connectionStatus(), null, 2));
  }

  if (toolName !== 'get_active_tab_text') {
    return textResult(`Unknown tool: ${toolName}`);
  }

  try {
    const response = await requestFromExtension('GET_ACTIVE_TAB_TEXT');

    return textResult(
      JSON.stringify(
        {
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
        },
        null,
        2
      )
    );
  } catch (error) {
    warn('MCP get_active_tab_text failed', error?.message || String(error));
    return textResult(
      JSON.stringify(
        {
          error: error?.message || String(error)
        },
        null,
        2
      )
    );
  }
});

const transport = new StdioServerTransport();
await mcp.connect(transport);
log('MCP stdio connected');
