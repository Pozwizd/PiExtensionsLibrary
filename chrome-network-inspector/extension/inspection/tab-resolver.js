import { createProtocolError } from '../protocol/errors.js';
import { sanitizeUrl } from '../protocol/redaction.js';

export function isUnsupportedUrl(url) {
  return (
    !url ||
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('chrome-search://') ||
    url.startsWith('devtools://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('view-source:')
  );
}

export function isNoisyAwsConsoleUrl(url) {
  const value = String(url || '');
  if (/\/lotus\/csp\//i.test(value)) return true;
  if (/\/iFrame\.html\?/i.test(value) && /packageName=.*aws-/i.test(value)) return true;
  if (/continuum\.console\.api\.aws/i.test(value)) return true;
  return false;
}

export function isAwsConsoleAppUrl(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname === 'console.aws.amazon.com' || hostname.endsWith('.console.aws.amazon.com');
  } catch {
    return false;
  }
}

export function isNoisyAwsConsoleFrame(frame) {
  const url = String(frame?.url || '');
  const text = String(frame?.text || '');
  if (isNoisyAwsConsoleUrl(url)) return true;
  if (text.startsWith('"use strict";') && text.includes('HttpIFrameScript')) return true;
  return false;
}

export function createTabResolver({
  tabsApi = globalThis.chrome?.tabs,
  permissionsGuard,
  lockManager = null,
  logger = { log() {}, warn() {}, error() {} },
} = {}) {
  async function getActiveTab() {
    const activeTabs = await tabsApi.query({ active: true, lastFocusedWindow: true });
    const activeTab = activeTabs[0] || null;

    if (!activeTab || !isNoisyAwsConsoleUrl(activeTab.url)) {
      return activeTab;
    }

    const candidates = await tabsApi.query({ lastFocusedWindow: true });
    const usableCandidate = candidates
      // Never fall back to an unrelated tab: an AWS helper may only resolve to
      // another actual AWS Console tab in the same focused window.
      .filter((tab) => tab?.id && isAwsConsoleAppUrl(tab.url) && !isNoisyAwsConsoleUrl(tab.url))
      .sort((a, b) => {
        if (a.active !== b.active) return a.active ? -1 : 1;
        return (b.lastAccessed || 0) - (a.lastAccessed || 0);
      })[0];

    if (!usableCandidate) {
      logger.warn('active tab is an AWS helper and no safe AWS Console tab was found', activeTab.url);
      throw createProtocolError('NO_READABLE_ACTIVE_TAB', 'NO_READABLE_ACTIVE_TAB');
    }

    logger.log('active tab looked like an AWS helper; using an AWS Console tab from the same window', {
      activeUrl: activeTab.url,
      selectedUrl: usableCandidate.url,
    });
    return usableCandidate;
  }

  async function getActiveTabInfo() {
    const tabs = await tabsApi.query({ active: true, lastFocusedWindow: true });
    const tab = tabs[0];
    return {
      id: tab?.id,
      windowId: tab?.windowId,
      title: tab?.title || '',
      url: sanitizeUrl(tab?.url || ''),
      supported: !!tab?.id && !isUnsupportedUrl(tab.url) && !isNoisyAwsConsoleUrl(tab.url),
    };
  }

  async function getReadableTab(tabId) {
    if (tabId === undefined || tabId === null) return getActiveTab();
    if (!Number.isInteger(tabId) || tabId < 0) {
      throw createProtocolError('INVALID_TAB_ID', 'INVALID_TAB_ID');
    }

    let tab;
    try {
      tab = await tabsApi.get(tabId);
    } catch {
      throw createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND');
    }
    if (!tab?.id) throw createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND');
    if (isUnsupportedUrl(tab.url) || isNoisyAwsConsoleUrl(tab.url)) {
      throw createProtocolError('UNSUPPORTED_PAGE', 'UNSUPPORTED_PAGE');
    }
    return tab;
  }

  async function requireReadableTab(tabId) {
    const settings = await permissionsGuard.assertReadAllowed();
    const tab = tabId === undefined || tabId === null
      ? await getActiveTab()
      : await getReadableTab(tabId);
    if (!tab?.id) throw createProtocolError('NO_ACTIVE_TAB', 'NO_ACTIVE_TAB');
    if (isUnsupportedUrl(tab.url) || isNoisyAwsConsoleUrl(tab.url)) {
      throw createProtocolError('UNSUPPORTED_PAGE', 'UNSUPPORTED_PAGE');
    }
    permissionsGuard.assertOriginAllowed(tab.url, settings.originPolicy);
    if (tab.discarded === true) {
      throw createProtocolError('TAB_DISCARDED', 'TAB_DISCARDED', {
        tabId: tab.id,
        title: tab.title || '',
        url: sanitizeUrl(tab.url || ''),
      });
    }
    return tab;
  }

  async function listReadableTabs({
    windowId,
    query,
    onlyOwned,
    clientId,
    lockManager: overrideLockManager,
  } = {}) {
    const settings = await permissionsGuard.assertReadAllowed();
    const effectiveLockManager = overrideLockManager || lockManager;

    const queryFilter = Number.isInteger(windowId) ? { windowId } : {};
    const tabs = await tabsApi.query(queryFilter);
    const normalizedQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';

    const filtered = tabs
      .filter((tab) => {
        if (!tab?.id) return false;
        if (isUnsupportedUrl(tab.url) || isNoisyAwsConsoleUrl(tab.url)) return false;
        if (!permissionsGuard.isOriginAllowed(tab.url, settings.originPolicy)) return false;
        if (normalizedQuery) {
          const title = String(tab.title || '').toLowerCase();
          const url = sanitizeUrl(tab.url || '').toLowerCase();
          if (!title.includes(normalizedQuery) && !url.includes(normalizedQuery)) return false;
        }
        if (onlyOwned === true) {
          const view = effectiveLockManager
            ? effectiveLockManager.getLockView(tab.id, clientId)
            : { ownedByCurrentClient: false };
          if (!view.ownedByCurrentClient) return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          Number(b.active) - Number(a.active) ||
          Number(b.lastAccessed || 0) - Number(a.lastAccessed || 0),
      )
      .slice(0, 200)
      .map((tab) => ({
        tabId: tab.id,
        windowId: tab.windowId,
        active: tab.active === true,
        pinned: tab.pinned === true,
        muted: tab.mutedInfo?.muted === true,
        audible: tab.audible === true,
        discarded: tab.discarded === true,
        readable: tab.discarded !== true,
        title: tab.title || '',
        url: sanitizeUrl(tab.url || ''),
        lastAccessed: Number(tab.lastAccessed || 0),
        lock: effectiveLockManager
          ? effectiveLockManager.getLockView(tab.id, clientId)
          : { locked: false, ownedByCurrentClient: false, createdByAgent: false },
      }));

    return { tabs: filtered };
  }

  return {
    getActiveTab,
    getActiveTabInfo,
    getReadableTab,
    requireReadableTab,
    listReadableTabs,
  };
}
