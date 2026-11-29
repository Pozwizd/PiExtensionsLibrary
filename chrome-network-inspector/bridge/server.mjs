import {
  BRIDGE_PROTOCOL_VERSION,
  DEFAULT_HTTP_PORT,
  DEFAULT_WS_PORT,
} from '../extension/protocol/constants.js';
import { createBridgeServer } from './app.mjs';

function readPort(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

function ts() {
  return new Date().toISOString();
}

const logger = {
  // Keep stdout unused so detached and diagnostic launches have predictable output.
  log: (...args) => console.error(`[bridge ${ts()}]`, ...args),
  warn: (...args) => console.warn(`[bridge ${ts()}]`, ...args),
  error: (...args) => console.error(`[bridge ${ts()}]`, ...args),
};

const wsPort = readPort(process.env.CHROME_AGENT_WS_PORT, DEFAULT_WS_PORT);
const httpPort = readPort(process.env.CHROME_AGENT_HTTP_PORT, DEFAULT_HTTP_PORT);

const bridge = createBridgeServer({
  wsPort,
  httpPort,
  token: process.env.CHROME_AGENT_BRIDGE_TOKEN,
  tokenFile: process.env.CHROME_AGENT_BRIDGE_TOKEN_FILE,
  expectedExtensionOrigin: process.env.CHROME_AGENT_EXTENSION_ORIGIN,
  onShutdown: () => shutdown('HTTP_ADMIN_SHUTDOWN'),
  logger,
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.log(`Shutting down bridge (${signal})`);
  try {
    await bridge.close();
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

try {
  const info = await bridge.start();
  logger.log(`WebSocket listening ws://${info.host}:${info.wsPort}/extension`);
  logger.log(`HTTP listening http://${info.host}:${info.httpPort}`);
  logger.log(`Bridge protocol v${BRIDGE_PROTOCOL_VERSION}; pairing token file: ${info.tokenFile}`);
} catch (error) {
  if (error?.code === 'EADDRINUSE') {
    logger.error(
      `Cannot start: port already in use (ws:${wsPort}, http:${httpPort}). Another bridge instance is probably running.`,
    );
  } else {
    logger.error('Bridge startup failed', error?.message || String(error));
  }
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 25);
}
