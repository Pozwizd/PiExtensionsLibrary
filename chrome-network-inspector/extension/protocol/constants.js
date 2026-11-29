export const BRIDGE_PROTOCOL_VERSION = 5;

export const DEFAULT_WS_PORT = 17373;
export const DEFAULT_HTTP_PORT = 17374;

export const MAX_WS_PAYLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_HTTP_BODY_BYTES = 256 * 1024;

export const REQUEST_TIMEOUT_MS = 20_000;
export const HEARTBEAT_MS = 15_000;
export const AUTH_TIMEOUT_MS = 5_000;
export const EXTENSION_CONNECT_TIMEOUT_MS = 10_000;

export const WS_REQUEST_MAX_WAIT_MS = 60_000;
export const DEFAULT_WAIT_FOR_LOAD_TIMEOUT_MS = 15_000;
export const MAX_WAIT_FOR_LOAD_TIMEOUT_MS = 45_000;
export const WAIT_FOR_LOAD_TIMEOUT_BUFFER_MS = 5_000;
export const MAX_SETTLE_MS = 10_000;
export const DEFAULT_INTERACT_WAIT_TIMEOUT_MS = 10_000;
export const MAX_INTERACT_WAIT_TIMEOUT_MS = 30_000;

export const ACCESS_MODES = Object.freeze(['off', 'read-only', 'tab-control', 'full-control']);

export const CAPABILITIES = Object.freeze([
  'inspection-v1',
  'network-v1',
  'tab-control-v1',
  'window-control-v1',
  'tab-locks-v1',
  'dom-interaction-v1',
]);

export const TAB_LEASE_TTL_MS = 10 * 60 * 1000;
export const MAX_AGENT_TABS_PER_SESSION = 10;

export const MUTATION_RATE_LIMIT = Object.freeze({
  maxActions: 30,
  windowMs: 10_000,
});

export const AUDIT_LOG_MAX_ENTRIES = 50;

export const HARD_DENIED_SCHEMES = Object.freeze([
  'javascript:',
  'data:',
  'vbscript:',
  'blob:',
  'chrome:',
  'chrome-extension:',
  'chrome-search:',
  'devtools:',
  'edge:',
  'about:',
  'view-source:',
  'file:',
]);

export const MIN_TOKEN_LENGTH = 32;
export const MAX_TOKEN_LENGTH = 512;
export const MAX_CLIENT_ID_LENGTH = 128;

export const DEFAULT_TEXT_MAX_CHARS = 40_000;
export const MIN_TEXT_MAX_CHARS = 1_000;
export const MAX_TEXT_MAX_CHARS = 100_000;
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

export const WS_CLOSE_CODES = Object.freeze({
  REPLACED: 4000,
  INVALID_MESSAGE: 4002,
  AUTH_FAILED: 4003,
  BRIDGE_UPDATE_REQUIRED: 4004,
});
