import {
  AUTH_TIMEOUT_MS,
  BRIDGE_PROTOCOL_VERSION,
  CAPABILITIES,
  DEFAULT_HTTP_PORT,
  DEFAULT_WS_PORT,
  MAX_WS_PAYLOAD_BYTES,
  WS_CLOSE_CODES,
} from '../protocol/constants.js';

export const RECONNECT_ALARM = 'agentBridgeReconnect';
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 5000;
const DEFAULT_BRIDGE_WS_URL = `ws://127.0.0.1:${DEFAULT_WS_PORT}/extension`;
const DEFAULT_BRIDGE_HTTP_STATUS_URL = `http://127.0.0.1:${DEFAULT_HTTP_PORT}/status`;

export function createBridgeClient({
  settingsStore,
  dispatcher,
  badgeStatus = null,
  chromeApi = globalThis.chrome,
  WebSocketCtor = globalThis.WebSocket,
  fetchFn = globalThis.fetch,
  wsUrl = DEFAULT_BRIDGE_WS_URL,
  httpStatusUrl = DEFAULT_BRIDGE_HTTP_STATUS_URL,
  logger = { log() {}, warn() {}, error() {} },
} = {}) {
  let socket = null;
  let authenticated = false;
  let connectionState = 'disconnected';
  let lastError = null;
  let reconnectDelayMs = RECONNECT_BASE_MS;
  let reconnectTimer = null;

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function sendOnSocket(targetSocket, payload) {
    if (!targetSocket || targetSocket !== socket || targetSocket.readyState !== WebSocketCtor.OPEN) {
      return false;
    }
    targetSocket.send(JSON.stringify(payload));
    return true;
  }

  async function buildStateMessage() {
    const [settings, pairingToken] = await Promise.all([
      settingsStore.getSettings(),
      settingsStore.getPairingToken(),
    ]);
    return {
      type: 'STATE',
      accessMode: settings.accessMode,
      enabled: settings.enabled,
      capabilities: [...CAPABILITIES],
      originPolicySummary: settings.originPolicySummary,
      connectionState,
      authenticated,
      paired: !!pairingToken,
      lastError,
    };
  }

  async function broadcastState() {
    if (!authenticated || !socket || socket.readyState !== WebSocketCtor.OPEN) return false;
    const payload = await buildStateMessage();
    return sendOnSocket(socket, payload);
  }

  async function getStatus() {
    const [settings, pairingToken] = await Promise.all([
      settingsStore.getSettings(),
      settingsStore.getPairingToken(),
    ]);
    return {
      connected: authenticated && !!socket && socket.readyState === WebSocketCtor.OPEN,
      authenticated,
      paired: !!pairingToken,
      connectionState,
      lastError,
      accessMode: settings.accessMode,
      enabled: settings.enabled,
      originPolicySummary: settings.originPolicySummary,
    };
  }

  function getConnectionState() {
    return connectionState;
  }

  async function probeBridge(token) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    try {
      const response = await fetchFn(httpStatusUrl, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.status === 401) throw new Error('PAIRING_TOKEN_REJECTED');
      if (!response.ok) return false;
      const status = await response.json().catch(() => null);
      if (status?.bridgeProtocolVersion !== BRIDGE_PROTOCOL_VERSION) {
        throw new Error('BRIDGE_UPDATE_REQUIRED');
      }
      return true;
    } catch (error) {
      if (error?.message === 'PAIRING_TOKEN_REJECTED' || error?.message === 'BRIDGE_UPDATE_REQUIRED') {
        throw error;
      }
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  function closeSocket(reason = 'manual_close') {
    clearReconnectTimer();
    chromeApi?.alarms?.clear?.(RECONNECT_ALARM).catch(() => {});

    const currentSocket = socket;
    socket = null;
    authenticated = false;
    connectionState =
      reason === 'disabled' ? 'disabled' : reason === 'unpaired' ? 'unpaired' : 'disconnected';

    if (currentSocket) {
      try {
        currentSocket.close();
      } catch (error) {
        logger.warn('closeSocket error', error?.message || String(error));
      }
    }

    badgeStatus?.update?.({ connectionState }).catch(() => {});
    logger.log('bridge socket closed', reason);
  }

  async function scheduleReconnect() {
    const enabled = await settingsStore.getEnabled();
    if (!enabled) {
      logger.log('scheduleReconnect skipped: disabled');
      return;
    }

    clearReconnectTimer();
    const jitter = 0.85 + Math.random() * 0.3;
    const delay = Math.round(reconnectDelayMs * jitter);
    logger.log('scheduleReconnect', `${delay}ms`);

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      ensureConnection().catch((error) => {
        logger.error('ensureConnection failed in reconnect', error?.message || String(error));
      });
    }, delay);

    await chromeApi?.alarms?.create?.(RECONNECT_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_MS);
  }

  async function ensureConnection() {
    const settings = await settingsStore.getSettings();
    logger.log('ensureConnection', {
      accessMode: settings.accessMode,
      state: connectionState,
      socketState: socket?.readyState ?? null,
    });

    if (!settings.enabled) {
      closeSocket('disabled');
      reconnectDelayMs = RECONNECT_BASE_MS;
      lastError = null;
      return;
    }

    const pairingToken = await settingsStore.getPairingToken();
    if (!pairingToken) {
      closeSocket('unpaired');
      lastError = 'Pairing token is required';
      return;
    }

    if (
      socket &&
      (socket.readyState === WebSocketCtor.OPEN || socket.readyState === WebSocketCtor.CONNECTING)
    ) {
      return;
    }
    if (connectionState === 'probing') return;

    clearReconnectTimer();
    connectionState = 'probing';
    await badgeStatus?.update?.({ accessMode: settings.accessMode, connectionState }).catch(() => {});

    try {
      if (!(await probeBridge(pairingToken))) {
        connectionState = 'disconnected';
        lastError = 'Local bridge is not running';
        await badgeStatus?.update?.({ accessMode: settings.accessMode, connectionState }).catch(() => {});
        await scheduleReconnect();
        return;
      }
    } catch (error) {
      connectionState = error?.message === 'PAIRING_TOKEN_REJECTED' ? 'auth-failed' : 'update-required';
      lastError = error?.message || String(error);
      await badgeStatus?.update?.({ accessMode: settings.accessMode, connectionState }).catch(() => {});
      return;
    }

    let candidate;
    try {
      candidate = new WebSocketCtor(wsUrl);
      socket = candidate;
      connectionState = 'connecting';
      lastError = null;
      badgeStatus?.update?.({ accessMode: settings.accessMode, connectionState }).catch(() => {});
      logger.log('bridge socket connecting', wsUrl);
    } catch (error) {
      connectionState = 'disconnected';
      lastError = error?.message || String(error);
      logger.error('bridge socket create failed', lastError);
      await scheduleReconnect();
      return;
    }

    let authTimer = null;

    candidate.addEventListener('open', async () => {
      if (candidate !== socket) return;
      authenticated = false;
      connectionState = 'authenticating';
      lastError = null;
      await badgeStatus?.update?.({ connectionState }).catch(() => {});
      logger.log('bridge socket open; authenticating');

      const [browser, currentSettings] = await Promise.all([
        settingsStore.getBrowserIdentity(),
        settingsStore.getSettings(),
      ]);

      sendOnSocket(candidate, {
        type: 'AUTH',
        token: pairingToken,
        extensionId: chromeApi?.runtime?.id || '',
        version: chromeApi?.runtime?.getManifest?.().version || '1.0.0',
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        browser,
        accessMode: currentSettings.accessMode,
        enabled: currentSettings.enabled,
        capabilities: [...CAPABILITIES],
        originPolicySummary: currentSettings.originPolicySummary,
      });

      authTimer = setTimeout(() => {
        if (candidate === socket && !authenticated) {
          lastError = 'Bridge authentication timed out';
          candidate.close(WS_CLOSE_CODES.AUTH_FAILED, 'AUTH_TIMEOUT');
        }
      }, AUTH_TIMEOUT_MS);
    });

    candidate.addEventListener('message', async (event) => {
      if (candidate !== socket) return;
      try {
        if (typeof event.data !== 'string' || event.data.length > MAX_WS_PAYLOAD_BYTES) {
          throw new Error('INVALID_MESSAGE_SIZE');
        }
        const message = JSON.parse(event.data);
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
          throw new Error('INVALID_MESSAGE');
        }

        if (message.type === 'AUTH_OK') {
          if (message.protocolVersion !== BRIDGE_PROTOCOL_VERSION) {
            connectionState = 'update-required';
            lastError = 'BRIDGE_UPDATE_REQUIRED';
            candidate.close(WS_CLOSE_CODES.BRIDGE_UPDATE_REQUIRED, 'BRIDGE_UPDATE_REQUIRED');
            return;
          }
          if (authTimer) {
            clearTimeout(authTimer);
            authTimer = null;
          }
          authenticated = true;
          reconnectDelayMs = RECONNECT_BASE_MS;
          connectionState = 'connected';
          lastError = null;
          await chromeApi?.alarms?.clear?.(RECONNECT_ALARM).catch(() => {});
          await badgeStatus?.update?.({ connectionState }).catch(() => {});
          logger.log('bridge authenticated');

          const [browser, currentSettings] = await Promise.all([
            settingsStore.getBrowserIdentity(),
            settingsStore.getSettings(),
          ]);

          sendOnSocket(candidate, {
            type: 'HELLO',
            role: 'extension',
            version: chromeApi?.runtime?.getManifest?.().version || '1.0.0',
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            browser,
            accessMode: currentSettings.accessMode,
            capabilities: [...CAPABILITIES],
            originPolicySummary: currentSettings.originPolicySummary,
          });
          sendOnSocket(candidate, await buildStateMessage());
          return;
        }

        if (message.type === 'AUTH_ERROR') {
          connectionState =
            message.errorCode === 'BRIDGE_UPDATE_REQUIRED' ? 'update-required' : 'auth-failed';
          lastError = message.error || 'AUTH_FAILED';
          candidate.close(WS_CLOSE_CODES.AUTH_FAILED, 'AUTH_FAILED');
          return;
        }

        if (!authenticated) throw new Error('MESSAGE_BEFORE_AUTH');

        if (message.type === 'GET_STATE') {
          sendOnSocket(candidate, await buildStateMessage());
          return;
        }

        if (message.type === 'PING') {
          sendOnSocket(candidate, { type: 'PONG', ts: Date.now() });
          return;
        }

        if (typeof message.id === 'string' && message.id) {
          const response = await dispatcher.dispatch(message, { source: 'ws' });
          sendOnSocket(candidate, { type: 'RESPONSE', id: message.id, ...response });
        }
      } catch (error) {
        logger.warn('bridge malformed message', error?.message || String(error));
      }
    });

    candidate.addEventListener('error', () => {
      if (candidate !== socket) return;
      authenticated = false;
      lastError = 'WebSocket connection error';
      connectionState = 'disconnected';
      badgeStatus?.update?.({ connectionState }).catch(() => {});
      try {
        candidate.close();
      } catch {
        // close event owns reconnection
      }
    });

    candidate.addEventListener('close', async (event) => {
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (candidate !== socket) return;
      socket = null;
      authenticated = false;
      if (event.code === WS_CLOSE_CODES.AUTH_FAILED) {
        connectionState = 'auth-failed';
      } else if (event.code === WS_CLOSE_CODES.BRIDGE_UPDATE_REQUIRED) {
        connectionState = 'update-required';
      } else if (!['auth-failed', 'update-required'].includes(connectionState)) {
        connectionState = 'disconnected';
      }
      lastError = event.reason || lastError || `WebSocket closed (${event.code})`;
      await badgeStatus?.update?.({ connectionState }).catch(() => {});
      logger.warn('bridge disconnected', lastError);
      if (!['auth-failed', 'update-required'].includes(connectionState)) {
        await scheduleReconnect();
      }
    });
  }

  function handleAlarm(alarm) {
    if (alarm?.name !== RECONNECT_ALARM) return;
    ensureConnection().catch((error) => {
      logger.error('ensureConnection from alarm failed', error?.message || String(error));
    });
  }

  return {
    ensureConnection,
    closeSocket,
    broadcastState,
    getStatus,
    getConnectionState,
    handleAlarm,
  };
}
