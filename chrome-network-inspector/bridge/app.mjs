import {
  AUTH_TIMEOUT_MS,
  DEFAULT_HTTP_PORT,
  DEFAULT_WS_PORT,
  EXTENSION_CONNECT_TIMEOUT_MS,
  HEARTBEAT_MS,
  MAX_HTTP_BODY_BYTES,
  MAX_WS_PAYLOAD_BYTES,
  REQUEST_TIMEOUT_MS,
} from '../extension/protocol/constants.js';
import { DEFAULT_TOKEN_FILE, loadOrCreateBridgeToken } from './auth.mjs';
import { BrowserRegistry } from './browser-registry.mjs';
import { createHttpRouter } from './http-router.mjs';
import { createWsGateway } from './ws-gateway.mjs';

function createDefaultLogger() {
  const ts = () => new Date().toISOString();
  return {
    // Keep stdout unused so detached and diagnostic launches have predictable output.
    log: (...args) => console.error(`[bridge ${ts()}]`, ...args),
    warn: (...args) => console.warn(`[bridge ${ts()}]`, ...args),
    error: (...args) => console.error(`[bridge ${ts()}]`, ...args),
  };
}

export function createBridgeServer(config = {}) {
  const host = config.host ?? '127.0.0.1';
  const configuredWsPort = config.wsPort ?? DEFAULT_WS_PORT;
  const configuredHttpPort = config.httpPort ?? DEFAULT_HTTP_PORT;
  const expectedExtensionOrigin = String(config.expectedExtensionOrigin || '').replace(/\/$/, '');
  const logger = config.logger ?? createDefaultLogger();
  const onShutdown = typeof config.onShutdown === 'function' ? config.onShutdown : () => close();

  const registry = new BrowserRegistry({
    requestTimeoutMs: config.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
    extensionConnectTimeoutMs: config.extensionConnectTimeoutMs ?? EXTENSION_CONNECT_TIMEOUT_MS,
    maxRequestTimeoutMs: config.maxRequestTimeoutMs,
    logger,
  });

  let wsGateway = null;
  let httpRouter = null;
  let resolvedToken = null;
  let resolvedTokenFile = config.tokenFile || DEFAULT_TOKEN_FILE;
  let started = false;
  let boundWsPort = configuredWsPort;
  let boundHttpPort = configuredHttpPort;

  async function start() {
    if (started) {
      return {
        host,
        wsPort: boundWsPort,
        httpPort: boundHttpPort,
        tokenFile: resolvedTokenFile,
      };
    }

    const loaded = loadOrCreateBridgeToken({
      token: config.token,
      tokenFile: config.tokenFile,
    });
    resolvedToken = loaded.token;
    resolvedTokenFile = loaded.tokenFile;

    wsGateway = createWsGateway({
      host,
      port: configuredWsPort,
      token: resolvedToken,
      expectedExtensionOrigin,
      registry,
      heartbeatMs: config.heartbeatMs ?? HEARTBEAT_MS,
      authTimeoutMs: config.authTimeoutMs ?? AUTH_TIMEOUT_MS,
      maxPayloadBytes: config.maxWsPayloadBytes ?? MAX_WS_PAYLOAD_BYTES,
      logger,
    });

    httpRouter = createHttpRouter({
      host,
      port: configuredHttpPort,
      token: resolvedToken,
      expectedExtensionOrigin,
      registry,
      maxHttpBodyBytes: config.maxHttpBodyBytes ?? MAX_HTTP_BODY_BYTES,
      requestShutdown: () => {
        void Promise.resolve(onShutdown()).catch(() => {});
      },
      logger,
    });

    try {
      const wsInfo = await wsGateway.start();
      boundWsPort = wsInfo.port;
      const httpInfo = await httpRouter.start();
      boundHttpPort = httpInfo.port;
      started = true;
      return {
        host,
        wsPort: boundWsPort,
        httpPort: boundHttpPort,
        tokenFile: resolvedTokenFile,
      };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async function close() {
    started = false;
    registry.clearAll('BRIDGE_UNAVAILABLE');
    const ws = wsGateway;
    const http = httpRouter;
    wsGateway = null;
    httpRouter = null;
    await Promise.allSettled([ws ? ws.close() : Promise.resolve(), http ? http.close() : Promise.resolve()]);
  }

  return {
    start,
    close,
    registry,
    get httpPort() {
      return boundHttpPort;
    },
    get wsPort() {
      return boundWsPort;
    },
    get token() {
      return resolvedToken;
    },
    get tokenFile() {
      return resolvedTokenFile;
    },
  };
}
