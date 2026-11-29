export const ERROR_HTTP_STATUS = Object.freeze({
  // 400 Bad Request
  INVALID_REQUEST: 400,
  INVALID_JSON: 400,
  INVALID_URL: 400,
  INVALID_TAB_ID: 400,
  INVALID_WINDOW_ID: 400,
  INVALID_IMAGE_SELECTOR: 400,
  INVALID_ACTION: 400,
  EXPLICIT_TAB_ID_REQUIRED: 400,
  MISSING_CLIENT_ID: 400,
  PI_CLIENT_ID_REQUIRED: 400,
  INVALID_TEXT_RANGE: 400,
  NETWORK_REQUEST_ID_REQUIRED: 400,

  // 401 Unauthorized
  UNAUTHORIZED: 401,
  BRIDGE_AUTH_REQUIRED: 401,
  BRIDGE_AUTH_FAILED: 401,
  AUTH_FAILED: 401,

  // 403 Forbidden
  ACCESS_DISABLED: 403,
  CONTROL_MODE_REQUIRED: 403,
  FULL_CONTROL_MODE_REQUIRED: 403,
  SENSITIVE_FIELD_BLOCKED: 403,
  ORIGIN_BLOCKED: 403,
  SCHEME_BLOCKED: 403,
  TAB_CLOSE_PROTECTED: 403,
  SSRF_BLOCKED: 403,
  UNREADABLE_TAB_URL: 403,
  RESTRICTED_TAB_URL: 403,
  UNSUPPORTED_PAGE: 403,
  SNAPSHOT_NOT_OWNED: 403,
  ORIGIN_NOT_ALLOWED: 403,

  // 404 Not Found
  NOT_FOUND: 404,
  BROWSER_NOT_FOUND: 404,
  BROWSER_NOT_CONNECTED: 404,
  TAB_NOT_FOUND: 404,
  WINDOW_NOT_FOUND: 404,
  NO_ACTIVE_TAB: 404,
  NO_READABLE_TAB: 404,
  NO_READABLE_ACTIVE_TAB: 404,
  IMAGE_NOT_FOUND: 404,
  NETWORK_EXCHANGE_NOT_FOUND: 404,
  ELEMENT_NOT_FOUND: 404,

  // 409 Conflict
  BROWSER_SELECTION_REQUIRED: 409,
  TAB_DISCARDED: 409,
  TAB_LOCKED_BY_OTHER_SESSION: 409,
  NETWORK_CAPTURE_OWNED: 409,
  NETWORK_CAPTURE_NOT_ACTIVE: 409,
  SELECTED_TAB_NOT_ACTIVE: 409,
  SCREENSHOT_READBACK_FAILED: 409,
  AGENT_TAB_QUOTA_EXCEEDED: 409,
  BROWSER_UPDATE_REQUIRED: 409,
  BRIDGE_UPDATE_REQUIRED: 409,
  SNAPSHOT_TAB_MISMATCH: 409,
  ELEMENT_NOT_INTERACTABLE: 409,
  STALE_ELEMENT_REF: 409,

  // 410 Gone
  SNAPSHOT_EXPIRED: 410,
  SNAPSHOT_NOT_FOUND: 410,

  // 413 Payload Too Large
  PAYLOAD_TOO_LARGE: 413,
  IMAGE_TOO_LARGE: 413,

  // 415 Unsupported Media Type
  UNSUPPORTED_IMAGE_TYPE: 415,

  // 429 Too Many Requests
  ACTION_RATE_LIMITED: 429,

  // 503 Service Unavailable
  EXTENSION_NOT_CONNECTED: 503,
  BRIDGE_UNAVAILABLE: 503,
  EXTENSION_DISCONNECTED: 503,
  SCREENSHOT_CAPTURE_FAILED: 503,

  // 504 Gateway Timeout
  EXTENSION_TIMEOUT: 504,
  PAGE_LOAD_TIMEOUT: 504,
  WAIT_CONDITION_TIMEOUT: 504,
});

const CODE_TOKEN_RE = /^([A-Z][A-Z0-9_]{2,})(?:$|:|\s)/;

export function extractErrorCode(err) {
  if (!err) return 'INTERNAL_ERROR';

  const candidates = [];
  if (typeof err === 'string') {
    candidates.push(err);
  } else if (typeof err === 'object') {
    if (typeof err.errorCode === 'string') candidates.push(err.errorCode);
    if (typeof err.error === 'string') candidates.push(err.error);
    if (typeof err.message === 'string') candidates.push(err.message);
    if (typeof err.code === 'string') candidates.push(err.code);
  }

  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (Object.hasOwn(ERROR_HTTP_STATUS, trimmed)) return trimmed;
    const match = CODE_TOKEN_RE.exec(trimmed);
    if (match) return match[1];
  }

  return 'INTERNAL_ERROR';
}

export function httpStatusForErrorCode(code) {
  const raw = String(code || '').trim();
  if (!raw) return 500;

  if (Object.hasOwn(ERROR_HTTP_STATUS, raw)) {
    return ERROR_HTTP_STATUS[raw];
  }

  const colonIndex = raw.indexOf(':');
  if (colonIndex > 0) {
    const prefix = raw.slice(0, colonIndex);
    if (Object.hasOwn(ERROR_HTTP_STATUS, prefix)) {
      return ERROR_HTTP_STATUS[prefix];
    }
  }

  if (raw.startsWith('IMAGE_FETCH_HTTP_')) {
    return 502;
  }

  if (raw.startsWith('UNSUPPORTED_IMAGE_TYPE')) {
    return 415;
  }

  if (raw.startsWith('EXTENSION_') || raw.startsWith('BRIDGE_')) {
    return 503;
  }

  return 500;
}

export function createProtocolError(errorCode, message = errorCode, details = undefined) {
  const err = new Error(message || errorCode);
  err.errorCode = errorCode;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}
