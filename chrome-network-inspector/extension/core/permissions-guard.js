import {
  AUDIT_LOG_MAX_ENTRIES,
  HARD_DENIED_SCHEMES,
  MAX_AGENT_TABS_PER_SESSION,
  MUTATION_RATE_LIMIT,
} from '../protocol/constants.js';
import {
  createProtocolError,
  extractErrorCode,
  httpStatusForErrorCode,
} from '../protocol/errors.js';
import {
  isLoopbackOrPrivateHost,
  matchesOriginList,
  sanitizeUrl,
} from '../protocol/redaction.js';
import { normalizeOriginPolicy } from './settings-store.js';

const DATA_IMAGE_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif)(?:;charset=[^;,]+)?(?:;base64)?,/i;
const DENIED_HTTP_STATUSES = new Set([403, 409, 429]);

export function createPermissionsGuard({
  getSettings,
  lockManager = null,
  now = () => Date.now(),
  rateLimit = MUTATION_RATE_LIMIT,
  maxAgentTabs = MAX_AGENT_TABS_PER_SESSION,
  maxAuditEntries = AUDIT_LOG_MAX_ENTRIES,
  cryptoObj = globalThis.crypto,
} = {}) {
  const actionTimestampsByClient = new Map();
  const auditEntries = [];

  async function loadSettings() {
    const raw = await getSettings();
    const accessMode = raw?.accessMode || (raw?.enabled ? 'read-only' : 'off');
    const originPolicy = normalizeOriginPolicy(raw?.originPolicy);
    return {
      accessMode,
      enabled: accessMode !== 'off',
      originPolicy,
    };
  }

  async function assertReadAllowed() {
    const settings = await loadSettings();
    if (settings.accessMode === 'off') {
      throw createProtocolError('ACCESS_DISABLED', 'ACCESS_DISABLED');
    }
    return settings;
  }

  async function assertControlAllowed() {
    const settings = await loadSettings();
    if (settings.accessMode === 'off') {
      throw createProtocolError('ACCESS_DISABLED', 'ACCESS_DISABLED');
    }
    if (settings.accessMode !== 'tab-control' && settings.accessMode !== 'full-control') {
      throw createProtocolError('CONTROL_MODE_REQUIRED', 'CONTROL_MODE_REQUIRED', {
        accessMode: settings.accessMode,
      });
    }
    return settings;
  }

  async function assertFullControlAllowed() {
    const settings = await loadSettings();
    if (settings.accessMode === 'off') {
      throw createProtocolError('ACCESS_DISABLED', 'ACCESS_DISABLED');
    }
    if (settings.accessMode !== 'full-control') {
      throw createProtocolError('FULL_CONTROL_MODE_REQUIRED', 'FULL_CONTROL_MODE_REQUIRED', {
        accessMode: settings.accessMode,
      });
    }
    return settings;
  }

  function isOriginAllowed(url, policy) {
    const normalized = normalizeOriginPolicy(policy);
    if (normalized.mode === 'allowlist') {
      return matchesOriginList(url, normalized.allowedOrigins);
    }
    return !matchesOriginList(url, normalized.protectedOrigins);
  }

  function assertOriginAllowed(url, policy) {
    const normalized = normalizeOriginPolicy(policy);
    let parsedOrigin = '';
    try {
      parsedOrigin = new URL(String(url || '')).origin;
    } catch {
      parsedOrigin = '';
    }

    if (normalized.mode === 'allowlist') {
      if (!matchesOriginList(url, normalized.allowedOrigins)) {
        throw createProtocolError('ORIGIN_BLOCKED', 'ORIGIN_BLOCKED', {
          mode: 'allowlist',
          origin: parsedOrigin,
        });
      }
      return;
    }

    if (matchesOriginList(url, normalized.protectedOrigins)) {
      throw createProtocolError('ORIGIN_BLOCKED', 'ORIGIN_BLOCKED', {
        mode: 'denylist',
        origin: parsedOrigin,
      });
    }
  }

  function assertUrlAllowedForNavigation(rawUrl, policy) {
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!trimmed) {
      throw createProtocolError('INVALID_URL', 'INVALID_URL');
    }

    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw createProtocolError('INVALID_URL', 'INVALID_URL');
    }

    const scheme = parsed.protocol.toLowerCase();
    if (HARD_DENIED_SCHEMES.includes(scheme) || (scheme !== 'http:' && scheme !== 'https:')) {
      throw createProtocolError('SCHEME_BLOCKED', 'SCHEME_BLOCKED', { scheme });
    }

    assertOriginAllowed(parsed.toString(), policy);
    return parsed.toString();
  }

  function assertRateLimit(clientId) {
    const owner = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : '';
    if (!owner) {
      throw createProtocolError('MISSING_CLIENT_ID', 'MISSING_CLIENT_ID');
    }

    const currentTime = now();
    const cutoff = currentTime - rateLimit.windowMs;
    const timestamps = (actionTimestampsByClient.get(owner) || []).filter((ts) => ts > cutoff);

    if (timestamps.length >= rateLimit.maxActions) {
      actionTimestampsByClient.set(owner, timestamps);
      const retryAfterMs = Math.max(0, timestamps[0] + rateLimit.windowMs - currentTime);
      throw createProtocolError('ACTION_RATE_LIMITED', 'ACTION_RATE_LIMITED', {
        clientId: owner,
        maxActions: rateLimit.maxActions,
        windowMs: rateLimit.windowMs,
        retryAfterMs,
      });
    }

    timestamps.push(currentTime);
    actionTimestampsByClient.set(owner, timestamps);
  }

  function assertAgentTabQuota(clientId, additionalCount = 1) {
    const owner = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : '';
    if (!owner) {
      throw createProtocolError('MISSING_CLIENT_ID', 'MISSING_CLIENT_ID');
    }

    const activeAgentTabs = lockManager ? lockManager.countAgentTabs(owner) : 0;
    if (activeAgentTabs + additionalCount > maxAgentTabs) {
      throw createProtocolError('AGENT_TAB_QUOTA_EXCEEDED', 'AGENT_TAB_QUOTA_EXCEEDED', {
        clientId: owner,
        activeAgentTabs,
        maxAgentTabs,
        limit: maxAgentTabs,
      });
    }
  }

  function assertTabCloseAllowed(tab, clientId, { force = false } = {}) {
    if (!tab || !Number.isInteger(tab.id)) {
      throw createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND');
    }
    const owner = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : '';
    if (!owner) {
      throw createProtocolError('MISSING_CLIENT_ID', 'MISSING_CLIENT_ID');
    }

    if (lockManager) {
      lockManager.assertWritable(tab.id, owner);
    }

    if (force === true) return;

    const lease = lockManager ? lockManager.getLease(tab.id) : null;
    const createdByAgent = Boolean(lease && lease.createdByAgent && lease.ownerClientId === owner);
    const baseDetails = {
      tabId: tab.id,
      title: tab.title || '',
      url: sanitizeUrl(tab.url || ''),
      pinned: tab.pinned === true,
      createdByAgent,
    };

    if (tab.pinned === true) {
      throw createProtocolError('TAB_CLOSE_PROTECTED', 'TAB_CLOSE_PROTECTED', {
        ...baseDetails,
        reason: 'pinned',
      });
    }

    if (!createdByAgent) {
      throw createProtocolError('TAB_CLOSE_PROTECTED', 'TAB_CLOSE_PROTECTED', {
        ...baseDetails,
        reason: 'not-agent-created',
      });
    }
  }

  function assertImageFetchAllowed(imageUrl, tabUrl = '') {
    const raw = typeof imageUrl === 'string' ? imageUrl.trim() : '';
    if (!raw) {
      throw createProtocolError('SSRF_BLOCKED', 'SSRF_BLOCKED', { reason: 'empty-url' });
    }

    if (raw.toLowerCase().startsWith('data:')) {
      if (DATA_IMAGE_URL_RE.test(raw)) return;
      throw createProtocolError('SSRF_BLOCKED', 'SSRF_BLOCKED', { reason: 'non-image-data-url' });
    }

    let imgParsed;
    try {
      imgParsed = new URL(raw);
    } catch {
      throw createProtocolError('SSRF_BLOCKED', 'SSRF_BLOCKED', { reason: 'invalid-image-url' });
    }

    const scheme = imgParsed.protocol.toLowerCase();
    if (scheme !== 'http:' && scheme !== 'https:') {
      throw createProtocolError('SSRF_BLOCKED', 'SSRF_BLOCKED', { scheme });
    }

    if (isLoopbackOrPrivateHost(imgParsed.hostname)) {
      let tabParsed = null;
      try {
        tabParsed = new URL(String(tabUrl || ''));
      } catch {
        tabParsed = null;
      }

      const tabScheme = tabParsed?.protocol?.toLowerCase();
      const sameOriginLocal =
        tabParsed &&
        (tabScheme === 'http:' || tabScheme === 'https:') &&
        isLoopbackOrPrivateHost(tabParsed.hostname) &&
        tabParsed.origin === imgParsed.origin;

      if (!sameOriginLocal) {
        throw createProtocolError('SSRF_BLOCKED', 'SSRF_BLOCKED', {
          hostname: imgParsed.hostname,
        });
      }
    }
  }

  function classifyErrorOutcome(error) {
    const code = error?.errorCode || extractErrorCode(error);
    const status = httpStatusForErrorCode(code);
    return DENIED_HTTP_STATUSES.has(status) ? 'denied' : 'error';
  }

  function recordAudit({ clientId = 'unknown', action, target, outcome = 'ok', errorCode } = {}) {
    const cleanTarget = target && typeof target === 'object'
      ? {
          ...(Number.isInteger(target.tabId) ? { tabId: target.tabId } : {}),
          ...(Number.isInteger(target.windowId) ? { windowId: target.windowId } : {}),
          ...(typeof target.url === 'string' && target.url
            ? { url: sanitizeUrl(target.url, false) }
            : {}),
        }
      : undefined;

    const entry = {
      id: cryptoObj?.randomUUID ? cryptoObj.randomUUID() : `${now()}-${auditEntries.length}`,
      timestamp: new Date(now()).toISOString(),
      clientId: String(clientId || 'unknown'),
      action: String(action || ''),
      ...(cleanTarget && Object.keys(cleanTarget).length > 0 ? { target: cleanTarget } : {}),
      outcome,
      ...(errorCode ? { errorCode: String(errorCode) } : {}),
    };

    auditEntries.push(entry);
    while (auditEntries.length > maxAuditEntries) {
      auditEntries.shift();
    }
    return entry;
  }

  function getAuditLog(limit = maxAuditEntries) {
    const count = Number.isInteger(limit) && limit > 0 ? Math.min(limit, maxAuditEntries) : maxAuditEntries;
    return auditEntries.slice(-count);
  }

  return {
    assertReadAllowed,
    assertControlAllowed,
    assertFullControlAllowed,
    isOriginAllowed,
    assertOriginAllowed,
    assertUrlAllowedForNavigation,
    assertRateLimit,
    assertAgentTabQuota,
    assertTabCloseAllowed,
    assertImageFetchAllowed,
    classifyErrorOutcome,
    recordAudit,
    getAuditLog,
  };
}
