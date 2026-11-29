import {
  ACCESS_MODES,
  MAX_TOKEN_LENGTH,
  MIN_TOKEN_LENGTH,
} from '../protocol/constants.js';
import { createProtocolError } from '../protocol/errors.js';
import { normalizeOriginPattern, oneLine } from '../protocol/redaction.js';

export const STORAGE_KEYS = Object.freeze({
  ACCESS_MODE: 'agentAccessMode',
  LEGACY_ENABLED: 'agentTextAccessEnabled',
  ORIGIN_POLICY: 'agentOriginPolicy',
  PAIRING_TOKEN: 'agentBridgePairingToken',
  BROWSER_INSTANCE_ID: 'agentBrowserInstanceId',
  BROWSER_LABEL: 'agentBrowserLabel',
});

export const DEFAULT_ACCESS_MODE = 'off';

export const DEFAULT_ORIGIN_POLICY = Object.freeze({
  mode: 'denylist',
  protectedOrigins: Object.freeze([]),
  allowedOrigins: Object.freeze([]),
});

function normalizeOriginList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    const normalized = normalizeOriginPattern(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

export function normalizeOriginPolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    return {
      mode: DEFAULT_ORIGIN_POLICY.mode,
      protectedOrigins: [],
      allowedOrigins: [],
    };
  }
  const mode = policy.mode === 'allowlist' ? 'allowlist' : 'denylist';
  return {
    mode,
    protectedOrigins: normalizeOriginList(policy.protectedOrigins),
    allowedOrigins: normalizeOriginList(policy.allowedOrigins),
  };
}

export function getOriginPolicySummary(policy) {
  const normalized = normalizeOriginPolicy(policy);
  return {
    mode: normalized.mode,
    protectedCount: normalized.protectedOrigins.length,
    allowedCount: normalized.allowedOrigins.length,
  };
}

function detectBrowserProduct(navigatorObj) {
  const userAgent = String(navigatorObj?.userAgent || '');
  if (/Edg\//.test(userAgent)) return 'Edge';
  if (/OPR\//.test(userAgent)) return 'Opera';
  if (/Vivaldi\//.test(userAgent)) return 'Vivaldi';
  if (/Chrome\//.test(userAgent)) return 'Chrome';
  return 'Chromium';
}

export function resolveAccessModeFromStorage(data = {}) {
  const rawMode = data[STORAGE_KEYS.ACCESS_MODE];
  if (typeof rawMode === 'string' && ACCESS_MODES.includes(rawMode)) {
    return rawMode;
  }
  if (data[STORAGE_KEYS.LEGACY_ENABLED] === true) {
    return 'read-only';
  }
  return DEFAULT_ACCESS_MODE;
}

export function createSettingsStore({
  storage = globalThis.chrome?.storage?.local,
  extensionApi = globalThis.chrome?.extension,
  navigatorObj = globalThis.navigator,
  cryptoObj = globalThis.crypto,
} = {}) {
  let browserIdentityPromise = null;

  async function getAccessMode() {
    const data = await storage.get([STORAGE_KEYS.ACCESS_MODE, STORAGE_KEYS.LEGACY_ENABLED]);
    return resolveAccessModeFromStorage(data);
  }

  async function setAccessMode(mode) {
    if (typeof mode !== 'string' || !ACCESS_MODES.includes(mode)) {
      throw createProtocolError('INVALID_REQUEST', 'INVALID_ACCESS_MODE', { mode });
    }
    await storage.set({
      [STORAGE_KEYS.ACCESS_MODE]: mode,
      [STORAGE_KEYS.LEGACY_ENABLED]: mode !== 'off',
    });
    return mode;
  }

  async function getEnabled() {
    return (await getAccessMode()) !== 'off';
  }

  async function setEnabled(enabled) {
    const normalized = !!enabled;
    if (!normalized) {
      await setAccessMode('off');
      return false;
    }
    const current = await getAccessMode();
    if (current === 'off') {
      await setAccessMode('read-only');
    } else {
      await storage.set({ [STORAGE_KEYS.LEGACY_ENABLED]: true });
    }
    return true;
  }

  async function getOriginPolicy() {
    const data = await storage.get(STORAGE_KEYS.ORIGIN_POLICY);
    return normalizeOriginPolicy(data[STORAGE_KEYS.ORIGIN_POLICY]);
  }

  async function setOriginPolicy(policy) {
    const normalized = normalizeOriginPolicy(policy);
    await storage.set({ [STORAGE_KEYS.ORIGIN_POLICY]: normalized });
    return normalized;
  }

  async function getSettings() {
    const data = await storage.get([
      STORAGE_KEYS.ACCESS_MODE,
      STORAGE_KEYS.LEGACY_ENABLED,
      STORAGE_KEYS.ORIGIN_POLICY,
    ]);
    const accessMode = resolveAccessModeFromStorage(data);
    const originPolicy = normalizeOriginPolicy(data[STORAGE_KEYS.ORIGIN_POLICY]);
    return {
      accessMode,
      enabled: accessMode !== 'off',
      originPolicy,
      originPolicySummary: getOriginPolicySummary(originPolicy),
    };
  }

  async function getPairingToken() {
    const data = await storage.get(STORAGE_KEYS.PAIRING_TOKEN);
    const token = typeof data[STORAGE_KEYS.PAIRING_TOKEN] === 'string'
      ? data[STORAGE_KEYS.PAIRING_TOKEN].trim()
      : '';
    return token.length >= MIN_TOKEN_LENGTH && token.length <= MAX_TOKEN_LENGTH ? token : '';
  }

  async function setPairingToken(value) {
    const token = String(value || '').trim();
    if (token && (token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH)) {
      throw createProtocolError('INVALID_REQUEST', 'INVALID_PAIRING_TOKEN');
    }
    if (token) {
      await storage.set({ [STORAGE_KEYS.PAIRING_TOKEN]: token });
    } else {
      await storage.remove(STORAGE_KEYS.PAIRING_TOKEN);
    }
    return !!token;
  }

  async function getBrowserIdentity() {
    if (browserIdentityPromise) return browserIdentityPromise;
    const promise = (async () => {
      const context = extensionApi?.inIncognitoContext ? 'incognito' : 'regular';
      const contextIdentityKey = `${STORAGE_KEYS.BROWSER_INSTANCE_ID}:${context}`;
      const stored = await storage.get([
        contextIdentityKey,
        STORAGE_KEYS.BROWSER_INSTANCE_ID,
        STORAGE_KEYS.BROWSER_LABEL,
      ]);

      let instanceId = typeof stored[contextIdentityKey] === 'string'
        ? stored[contextIdentityKey].trim()
        : '';
      if (
        !instanceId &&
        context === 'regular' &&
        typeof stored[STORAGE_KEYS.BROWSER_INSTANCE_ID] === 'string'
      ) {
        instanceId = stored[STORAGE_KEYS.BROWSER_INSTANCE_ID].trim();
      }
      if (!/^[a-f\d-]{36}$/i.test(instanceId)) {
        instanceId = cryptoObj.randomUUID();
      }
      if (stored[contextIdentityKey] !== instanceId) {
        await storage.set({ [contextIdentityKey]: instanceId });
      }

      const product = detectBrowserProduct(navigatorObj);
      const configuredLabel = typeof stored[STORAGE_KEYS.BROWSER_LABEL] === 'string'
        ? stored[STORAGE_KEYS.BROWSER_LABEL].trim()
        : '';
      const defaultLabel = `${product} — ${context === 'incognito' ? 'инкогнито' : 'основной профиль'}`;
      return {
        browserId: `${instanceId}:${context}`,
        installationId: instanceId,
        context,
        product,
        label: oneLine(configuredLabel, 100) || defaultLabel,
      };
    })();

    browserIdentityPromise = promise;
    try {
      return await promise;
    } finally {
      if (browserIdentityPromise === promise) browserIdentityPromise = null;
    }
  }

  async function setBrowserLabel(value) {
    const label = oneLine(String(value || ''), 100);
    if (label) {
      await storage.set({ [STORAGE_KEYS.BROWSER_LABEL]: label });
    } else {
      await storage.remove(STORAGE_KEYS.BROWSER_LABEL);
    }
    return getBrowserIdentity();
  }

  async function initializeDefaults() {
    await getBrowserIdentity();
    const data = await storage.get([
      STORAGE_KEYS.ACCESS_MODE,
      STORAGE_KEYS.LEGACY_ENABLED,
      STORAGE_KEYS.ORIGIN_POLICY,
    ]);
    const patch = {};
    const resolvedMode = resolveAccessModeFromStorage(data);

    if (data[STORAGE_KEYS.ACCESS_MODE] !== resolvedMode) {
      patch[STORAGE_KEYS.ACCESS_MODE] = resolvedMode;
    }
    const expectedEnabled = resolvedMode !== 'off';
    if (data[STORAGE_KEYS.LEGACY_ENABLED] !== expectedEnabled) {
      patch[STORAGE_KEYS.LEGACY_ENABLED] = expectedEnabled;
    }
    if (!data[STORAGE_KEYS.ORIGIN_POLICY] || typeof data[STORAGE_KEYS.ORIGIN_POLICY] !== 'object') {
      patch[STORAGE_KEYS.ORIGIN_POLICY] = normalizeOriginPolicy(null);
    }
    if (Object.keys(patch).length > 0) {
      await storage.set(patch);
    }
    return getSettings();
  }

  return {
    getAccessMode,
    setAccessMode,
    getEnabled,
    setEnabled,
    getOriginPolicy,
    setOriginPolicy,
    getOriginPolicySummary,
    getSettings,
    getPairingToken,
    setPairingToken,
    getBrowserIdentity,
    setBrowserLabel,
    initializeDefaults,
  };
}
