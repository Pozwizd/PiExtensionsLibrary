import { randomUUID } from 'node:crypto';
import {
  ACCESS_MODES,
  DEFAULT_WAIT_FOR_LOAD_TIMEOUT_MS,
  EXTENSION_CONNECT_TIMEOUT_MS,
  MAX_INTERACT_WAIT_TIMEOUT_MS,
  MAX_SETTLE_MS,
  MAX_WAIT_FOR_LOAD_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  WAIT_FOR_LOAD_TIMEOUT_BUFFER_MS,
  WS_CLOSE_CODES,
  WS_REQUEST_MAX_WAIT_MS,
} from '../extension/protocol/constants.js';
import { createProtocolError, extractErrorCode } from '../extension/protocol/errors.js';
import { oneLine } from '../extension/protocol/redaction.js';

function nowIso() {
  return new Date().toISOString();
}

function normalizeAccessMode(value, fallback = 'off') {
  return typeof value === 'string' && ACCESS_MODES.includes(value) ? value : fallback;
}

function normalizeCapabilities(value, fallback = []) {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim());
}

function normalizeOriginPolicySummary(value, fallback = null) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const mode = value.mode === 'allowlist' ? 'allowlist' : 'denylist';
  const protectedCount =
    Number.isInteger(value.protectedCount) && value.protectedCount >= 0 ? value.protectedCount : 0;
  const allowedCount =
    Number.isInteger(value.allowedCount) && value.allowedCount >= 0 ? value.allowedCount : 0;
  return { mode, protectedCount, allowedCount };
}

export class BrowserRegistry {
  constructor(options = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.extensionConnectTimeoutMs = options.extensionConnectTimeoutMs ?? EXTENSION_CONNECT_TIMEOUT_MS;
    this.maxRequestTimeoutMs = options.maxRequestTimeoutMs ?? WS_REQUEST_MAX_WAIT_MS;
    this.logger = options.logger ?? { log() {}, warn() {}, error() {} };
    this.browsers = new Map();
    this.pending = new Map();
    this.waiters = new Set();
  }

  register({
    browserId,
    socket,
    label,
    product,
    context,
    extensionId,
    extensionVersion,
    accessMode,
    enabled,
    capabilities,
    originPolicySummary,
  }) {
    const previous = this.browsers.get(browserId);
    if (previous?.socket && previous.socket !== socket) {
      this.failPendingForBrowser(browserId, 'EXTENSION_DISCONNECTED');
      this.logger.warn('closing previous socket for browser', browserId);
      try {
        previous.socket.close(WS_CLOSE_CODES.REPLACED, 'REPLACED');
      } catch {
        // Ignore close failures on stale sockets.
      }
    }

    const now = nowIso();
    let resolvedAccessMode = normalizeAccessMode(accessMode, '');
    if (!resolvedAccessMode) {
      resolvedAccessMode = enabled === true ? 'read-only' : 'off';
    }

    const connection = {
      browserId,
      socket,
      label: oneLine(String(label || product || 'Chromium'), 100) || 'Chromium',
      product: oneLine(String(product || 'Chromium'), 40) || 'Chromium',
      context: context === 'incognito' ? 'incognito' : 'regular',
      extensionId: String(extensionId || ''),
      extensionVersion: oneLine(String(extensionVersion || 'unknown'), 40) || 'unknown',
      accessMode: resolvedAccessMode,
      enabled: resolvedAccessMode !== 'off',
      capabilities: normalizeCapabilities(capabilities, []),
      originPolicySummary: normalizeOriginPolicySummary(originPolicySummary, null),
      connectedAt: now,
      lastSeenAt: now,
    };

    this.browsers.set(browserId, connection);
    this.#resolveWaiters(browserId);
    return connection;
  }

  unregister(browserId, socket, reason = 'EXTENSION_DISCONNECTED') {
    if (!browserId) return;
    const connection = this.browsers.get(browserId);
    if (connection?.socket !== socket) return;
    this.browsers.delete(browserId);
    this.failPendingForBrowser(browserId, reason);
  }

  isCurrentSocket(browserId, socket) {
    return !!browserId && this.browsers.get(browserId)?.socket === socket;
  }

  touch(browserId, socket) {
    const connection = this.browsers.get(browserId);
    if (!connection || connection.socket !== socket) return null;
    connection.lastSeenAt = nowIso();
    return connection;
  }

  updateState(browserId, socket, patch = {}) {
    const connection = this.browsers.get(browserId);
    if (!connection || connection.socket !== socket) return null;

    connection.lastSeenAt = nowIso();
    if (typeof patch.version === 'string' && patch.version.trim()) {
      connection.extensionVersion = oneLine(patch.version, 40) || connection.extensionVersion;
    }
    if (typeof patch.accessMode === 'string' && ACCESS_MODES.includes(patch.accessMode)) {
      connection.accessMode = patch.accessMode;
      connection.enabled = patch.accessMode !== 'off';
    } else if (typeof patch.enabled === 'boolean') {
      connection.enabled = patch.enabled;
      if (!patch.enabled) {
        connection.accessMode = 'off';
      } else if (connection.accessMode === 'off') {
        connection.accessMode = 'read-only';
      }
    }
    if (Array.isArray(patch.capabilities)) {
      connection.capabilities = normalizeCapabilities(patch.capabilities, connection.capabilities);
    }
    if (Object.hasOwn(patch, 'originPolicySummary')) {
      connection.originPolicySummary = normalizeOriginPolicySummary(
        patch.originPolicySummary,
        connection.originPolicySummary,
      );
    }
    return connection;
  }

  summary(connection) {
    return {
      browserId: connection.browserId,
      label: connection.label,
      product: connection.product,
      context: connection.context,
      extensionId: connection.extensionId,
      extensionVersion: connection.extensionVersion,
      accessMode: connection.accessMode,
      enabled: connection.accessMode !== 'off',
      capabilities: [...connection.capabilities],
      originPolicySummary: connection.originPolicySummary,
      connected: connection.socket?.readyState === 1,
      connectedAt: connection.connectedAt,
      lastSeenAt: connection.lastSeenAt,
    };
  }

  listConnected() {
    return [...this.browsers.values()]
      .filter((connection) => connection.socket?.readyState === 1)
      .sort((left, right) => left.label.localeCompare(right.label))
      .map((connection) => this.summary(connection));
  }

  getStatus() {
    const connectedBrowsers = this.listConnected();
    return {
      connected: connectedBrowsers.length > 0,
      enabled: connectedBrowsers.some((browser) => browser.enabled),
      browserCount: connectedBrowsers.length,
      browsers: connectedBrowsers,
    };
  }

  failPendingForBrowser(browserId, reason = 'EXTENSION_DISCONNECTED') {
    for (const [id, item] of this.pending.entries()) {
      if (item.browserId !== browserId) continue;
      clearTimeout(item.timer);
      item.reject(createProtocolError(reason, reason));
      this.pending.delete(id);
    }
  }

  resolveBrowser(browserId) {
    const normalized = String(browserId || '').trim();
    if (normalized) {
      const connection = this.browsers.get(normalized);
      if (!connection || connection.socket?.readyState !== 1) {
        throw createProtocolError('BROWSER_NOT_FOUND', 'BROWSER_NOT_FOUND', { browserId: normalized });
      }
      return connection;
    }

    const connected = [...this.browsers.values()].filter((connection) => connection.socket?.readyState === 1);
    if (connected.length === 0) {
      throw createProtocolError('EXTENSION_NOT_CONNECTED', 'EXTENSION_NOT_CONNECTED');
    }
    if (connected.length > 1) {
      throw createProtocolError('BROWSER_SELECTION_REQUIRED', 'BROWSER_SELECTION_REQUIRED', {
        browserCount: connected.length,
      });
    }
    return connected[0];
  }

  waitForBrowserConnection(browserId = '') {
    try {
      return Promise.resolve(this.resolveBrowser(browserId));
    } catch (error) {
      const code = error?.errorCode || extractErrorCode(error);
      if (code !== 'EXTENSION_NOT_CONNECTED' && code !== 'BROWSER_NOT_FOUND') {
        return Promise.reject(error);
      }
    }

    const targetBrowserId = String(browserId || '').trim();
    return new Promise((resolve, reject) => {
      const waiter = { browserId: targetBrowserId, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        const code = waiter.browserId ? 'BROWSER_NOT_FOUND' : 'EXTENSION_NOT_CONNECTED';
        reject(createProtocolError(code, code, waiter.browserId ? { browserId: waiter.browserId } : undefined));
      }, this.extensionConnectTimeoutMs);
      this.waiters.add(waiter);
    });
  }

  #resolveWaiters(browserId) {
    for (const waiter of this.waiters) {
      if (waiter.browserId && waiter.browserId !== browserId) continue;
      try {
        const connection = this.resolveBrowser(waiter.browserId || browserId);
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        waiter.resolve(connection);
      } catch {
        // Keep wildcard waiter pending if multiple browsers require explicit selection.
      }
    }
  }

  #computeTimeoutMs(type, payload, options) {
    if (Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0) {
      return Math.min(this.maxRequestTimeoutMs, Math.max(100, options.timeoutMs));
    }

    let timeoutMs = this.requestTimeoutMs;
    const rawSettle = Number(payload?.settleMs);
    const settleBudget =
      Number.isFinite(rawSettle) && rawSettle > 0 ? Math.min(rawSettle, MAX_SETTLE_MS) : 0;

    if (payload?.waitForLoad === true) {
      const rawWait = Number(payload.timeoutMs);
      const waitBudget =
        Number.isFinite(rawWait) && rawWait > 0
          ? Math.min(rawWait, MAX_WAIT_FOR_LOAD_TIMEOUT_MS)
          : DEFAULT_WAIT_FOR_LOAD_TIMEOUT_MS;
      timeoutMs = Math.max(timeoutMs, waitBudget + settleBudget + WAIT_FOR_LOAD_TIMEOUT_BUFFER_MS);
    } else if (type === 'INTERACT_PAGE') {
      const rawWait = Number(payload?.timeoutMs);
      const waitBudget =
        Number.isFinite(rawWait) && rawWait > 0
          ? Math.min(rawWait, MAX_INTERACT_WAIT_TIMEOUT_MS)
          : 0;
      if (waitBudget > 0 || settleBudget > 0) {
        timeoutMs = Math.max(timeoutMs, waitBudget + settleBudget + WAIT_FOR_LOAD_TIMEOUT_BUFFER_MS);
      }
    } else if (settleBudget > 0) {
      timeoutMs = Math.max(timeoutMs, this.requestTimeoutMs + settleBudget);
    }

    return Math.min(this.maxRequestTimeoutMs, timeoutMs);
  }

  async request(browserId, type, payload = {}, options = {}) {
    let connection = await this.waitForBrowserConnection(browserId);
    if (this.browsers.get(connection.browserId)?.socket !== connection.socket || connection.socket?.readyState !== 1) {
      connection = await this.waitForBrowserConnection(connection.browserId);
    }

    return this.requestOnConnection(connection, type, payload, options);
  }

  requestOnConnection(connection, type, payload = {}, options = {}) {
    const id = randomUUID();
    const timeoutMs = this.#computeTimeoutMs(type, payload, options);
    this.logger.log('requestFromExtension', { id, browserId: connection.browserId, type, timeoutMs });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.logger.warn('request timeout', { id, browserId: connection.browserId, type });
        reject(createProtocolError('EXTENSION_TIMEOUT', 'EXTENSION_TIMEOUT'));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, type, browserId: connection.browserId });

      try {
        connection.socket.send(JSON.stringify({ ...payload, id, type }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.logger.warn('request send failed', {
          id,
          browserId: connection.browserId,
          type,
          error: error?.message || String(error),
        });
        reject(createProtocolError('EXTENSION_DISCONNECTED', error?.message || 'EXTENSION_DISCONNECTED'));
      }
    });
  }

  async requestAllConnected(type, payload = {}, options = {}) {
    const connected = [...this.browsers.values()].filter((connection) => connection.socket?.readyState === 1);
    const settled = await Promise.allSettled(
      connected.map(async (connection) => {
        const response = await this.requestOnConnection(connection, type, payload, options);
        const { type: _type, id: _id, ok: _ok, ...rest } = response || {};
        return { browserId: connection.browserId, ok: true, ...rest };
      }),
    );

    return settled.map((result, index) => {
      const browserId = connected[index].browserId;
      if (result.status === 'fulfilled') return result.value;
      const err = result.reason;
      const errorCode = err?.errorCode || extractErrorCode(err);
      return {
        browserId,
        ok: false,
        error: err?.message || errorCode,
        errorCode,
      };
    });
  }

  handleResponse(browserId, message) {
    if (!message?.id) return false;
    const item = this.pending.get(message.id);
    if (!item || item.browserId !== browserId) {
      this.logger.warn('response for unknown or mismatched request', { browserId, id: message.id });
      return false;
    }

    clearTimeout(item.timer);
    this.pending.delete(message.id);

    if (message.ok) {
      item.resolve({ ...message, browserId });
    } else {
      const errorCode = message.errorCode || extractErrorCode(message.error);
      const errorMessage = typeof message.error === 'string' && message.error ? message.error : errorCode;
      const details =
        message.details && typeof message.details === 'object' && !Array.isArray(message.details)
          ? message.details
          : undefined;
      this.logger.warn('response error', { id: message.id, browserId, type: item.type, errorCode });
      item.reject(createProtocolError(errorCode, errorMessage, details));
    }
    return true;
  }

  clearAll(reason = 'BRIDGE_UNAVAILABLE') {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(createProtocolError(reason, reason));
    }
    this.waiters.clear();

    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer);
      item.reject(createProtocolError(reason, reason));
      this.pending.delete(id);
    }

    this.browsers.clear();
  }
}
