import { WebSocketServer } from 'ws';
import {
  AUTH_TIMEOUT_MS,
  BRIDGE_PROTOCOL_VERSION,
  HEARTBEAT_MS,
  MAX_WS_PAYLOAD_BYTES,
  WS_CLOSE_CODES,
} from '../extension/protocol/constants.js';
import { oneLine } from '../extension/protocol/redaction.js';
import { isAllowedExtensionOrigin, isValidBrowserId, safeEqual } from './auth.mjs';

export function createWsGateway({
  host = '127.0.0.1',
  port = 0,
  token,
  expectedExtensionOrigin = '',
  registry,
  heartbeatMs = HEARTBEAT_MS,
  authTimeoutMs = AUTH_TIMEOUT_MS,
  maxPayloadBytes = MAX_WS_PAYLOAD_BYTES,
  logger = { log() {}, warn() {}, error() {} },
}) {
  let wss = null;
  let boundPort = port;
  const openSockets = new Set();

  function attachConnectionHandlers(server) {
    server.on('connection', (socket, req) => {
      openSockets.add(socket);
      const origin = String(req?.headers?.origin || '').replace(/\/$/, '');
      logger.log('extension WS candidate', {
        remoteAddress: oneLine(String(req?.socket?.remoteAddress || 'unknown'), 80),
        origin: oneLine(origin || '(missing)', 160),
      });

      if (!isAllowedExtensionOrigin(origin, expectedExtensionOrigin)) {
        logger.warn('rejected extension WS origin', oneLine(origin || '(missing)', 160));
        socket.close(WS_CLOSE_CODES.AUTH_FAILED, 'ORIGIN_NOT_ALLOWED');
        return;
      }

      let authenticated = false;
      let browserId = '';
      let heartbeatTimer = null;
      let closed = false;
      let lastPongAt = Date.now();

      const authTimer = setTimeout(() => {
        if (!authenticated) {
          socket.close(WS_CLOSE_CODES.AUTH_FAILED, 'AUTH_TIMEOUT');
        }
      }, authTimeoutMs);

      const cleanupSocket = (code, reason) => {
        if (closed) return;
        closed = true;
        openSockets.delete(socket);
        clearTimeout(authTimer);
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (browserId && registry.isCurrentSocket(browserId, socket)) {
          logger.warn('browser WS disconnected', { browserId, code, reason: String(reason || '') });
          registry.unregister(browserId, socket, 'EXTENSION_DISCONNECTED');
        }
      };

      socket.on('message', (raw) => {
        let message;
        try {
          message = JSON.parse(String(raw));
        } catch {
          logger.warn('invalid JSON from extension');
          socket.close(WS_CLOSE_CODES.INVALID_MESSAGE, 'INVALID_JSON');
          return;
        }

        if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
          socket.close(WS_CLOSE_CODES.INVALID_MESSAGE, 'INVALID_MESSAGE');
          return;
        }

        if (!authenticated) {
          const extensionId = String(message.extensionId || '');
          const expectedOrigin = extensionId ? `chrome-extension://${extensionId}` : '';
          const browser = message.browser && typeof message.browser === 'object' ? message.browser : {};
          const candidateBrowserId = String(browser.browserId || '').trim();

          const credentialsOk =
            message.type === 'AUTH' &&
            safeEqual(message.token, token) &&
            safeEqual(origin, expectedOrigin) &&
            isValidBrowserId(candidateBrowserId);

          if (!credentialsOk) {
            logger.warn('extension WS authentication failed', {
              origin: oneLine(origin, 160),
              candidateBrowserId: oneLine(candidateBrowserId, 100),
            });
            socket.send(
              JSON.stringify({
                type: 'AUTH_ERROR',
                error: 'AUTH_FAILED',
                errorCode: 'UNAUTHORIZED',
              }),
            );
            socket.close(WS_CLOSE_CODES.AUTH_FAILED, 'AUTH_FAILED');
            return;
          }

          if (message.protocolVersion !== BRIDGE_PROTOCOL_VERSION) {
            logger.warn('extension WS protocol version mismatch', {
              received: message.protocolVersion,
              expected: BRIDGE_PROTOCOL_VERSION,
              browserId: candidateBrowserId,
            });
            socket.send(
              JSON.stringify({
                type: 'AUTH_ERROR',
                error: 'BRIDGE_UPDATE_REQUIRED',
                errorCode: 'BRIDGE_UPDATE_REQUIRED',
                bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION,
              }),
            );
            socket.close(WS_CLOSE_CODES.BRIDGE_UPDATE_REQUIRED, 'BRIDGE_UPDATE_REQUIRED');
            return;
          }

          authenticated = true;
          browserId = candidateBrowserId;
          clearTimeout(authTimer);

          const connection = registry.register({
            browserId,
            socket,
            label: browser.label || browser.product || 'Chromium',
            product: browser.product || 'Chromium',
            context: browser.context,
            extensionId,
            extensionVersion: message.version || 'unknown',
            accessMode: message.accessMode,
            enabled: message.enabled,
            capabilities: message.capabilities,
            originPolicySummary: message.originPolicySummary,
          });

          socket.send(
            JSON.stringify({
              type: 'AUTH_OK',
              protocolVersion: BRIDGE_PROTOCOL_VERSION,
              bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION,
              browserId,
            }),
          );
          socket.send(JSON.stringify({ type: 'GET_STATE' }));
          logger.log('browser WS authenticated', registry.summary(connection));

          heartbeatTimer = setInterval(() => {
            try {
              if (Date.now() - lastPongAt > heartbeatMs * 3) {
                logger.warn('browser heartbeat timed out', browserId);
                socket.terminate();
                return;
              }
              if (socket.readyState === 1) {
                socket.send(JSON.stringify({ type: 'PING', ts: Date.now() }));
              }
            } catch (error) {
              logger.warn('heartbeat send failed', { browserId, error: error?.message || String(error) });
            }
          }, heartbeatMs);
          if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
          return;
        }

        if (!registry.isCurrentSocket(browserId, socket)) return;
        registry.touch(browserId, socket);

        if (message.type === 'HELLO') {
          registry.updateState(browserId, socket, {
            version: message.version,
            accessMode: message.accessMode,
            capabilities: message.capabilities,
            originPolicySummary: message.originPolicySummary,
          });
          logger.log('browser HELLO', { browserId, version: message.version || 'unknown' });
          return;
        }

        if (message.type === 'PONG') {
          lastPongAt = Date.now();
          return;
        }

        if (message.type === 'PING') {
          if (socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'PONG', ts: Date.now() }));
          }
          return;
        }

        if (message.type === 'STATE') {
          const updated = registry.updateState(browserId, socket, message);
          logger.log('browser STATE', {
            browserId,
            accessMode: updated?.accessMode,
            enabled: updated?.enabled,
          });
          return;
        }

        if (message.type === 'RESPONSE' && message.id) {
          registry.handleResponse(browserId, message);
        }
      });

      socket.on('close', cleanupSocket);
      socket.on('error', (error) => {
        logger.warn('extension WS error', { browserId, error: error?.message || String(error) });
        cleanupSocket(1011, error?.message || 'socket error');
      });
    });
  }

  async function start() {
    if (wss) return { port: boundPort };

    return new Promise((resolve, reject) => {
      const server = new WebSocketServer({
        host,
        port,
        path: '/extension',
        maxPayload: maxPayloadBytes,
        perMessageDeflate: false,
      });

      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };

      const onListening = () => {
        server.off('error', onError);
        wss = server;
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : port;
        attachConnectionHandlers(server);
        server.on('error', (error) => {
          logger.error('WebSocket server error', error?.message || String(error));
        });
        resolve({ port: boundPort });
      };

      server.once('error', onError);
      server.once('listening', onListening);
    });
  }

  async function close() {
    if (!wss) return;
    const server = wss;
    wss = null;
    for (const socket of openSockets) {
      try {
        socket.terminate();
      } catch {
        // Ignore close errors during shutdown.
      }
    }
    openSockets.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return {
    start,
    close,
    get port() {
      return boundPort;
    },
  };
}
