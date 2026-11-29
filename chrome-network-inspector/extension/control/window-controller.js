import { createProtocolError, extractErrorCode } from '../protocol/errors.js';
import { sanitizeUrl } from '../protocol/redaction.js';
import { isNoisyAwsConsoleUrl, isUnsupportedUrl } from '../inspection/tab-resolver.js';
import { waitForTabLoad, waitSettle } from './wait-for-load.js';

function requireClientId(clientId) {
  const normalized = typeof clientId === 'string' ? clientId.trim() : '';
  if (!normalized) {
    throw createProtocolError('MISSING_CLIENT_ID', 'MISSING_CLIENT_ID');
  }
  return normalized;
}

function requireWindowId(windowId) {
  const parsed = Number(windowId);
  if (windowId === undefined || windowId === null || !Number.isInteger(parsed) || parsed < 0) {
    throw createProtocolError('INVALID_WINDOW_ID', 'INVALID_WINDOW_ID');
  }
  return parsed;
}

export function createWindowController({
  windowsApi = globalThis.chrome?.windows,
  tabsApi = globalThis.chrome?.tabs,
  permissionsGuard,
  lockManager,
  snapshotStore = null,
  onActivityChange = null,
} = {}) {
  function formatTab(tab, clientId, originPolicy) {
    const rawUrl = tab.url || tab.pendingUrl || '';
    const readable =
      Boolean(tab?.id) &&
      !isUnsupportedUrl(rawUrl) &&
      !isNoisyAwsConsoleUrl(rawUrl) &&
      permissionsGuard.isOriginAllowed(rawUrl, originPolicy);

    return {
      tabId: tab.id,
      windowId: tab.windowId,
      active: tab.active === true,
      pinned: tab.pinned === true,
      audible: tab.audible === true,
      discarded: tab.discarded === true,
      status: tab.status || 'complete',
      title: readable ? tab.title || '' : '',
      url: readable ? sanitizeUrl(rawUrl) : '',
      readable,
      lock: lockManager.getLockView(tab.id, clientId),
    };
  }

  function formatWindow(win, clientId, originPolicy, includeTabs = true) {
    const base = {
      windowId: win.id,
      focused: win.focused === true,
      incognito: win.incognito === true,
      type: win.type || 'normal',
      state: win.state || 'normal',
      width: win.width,
      height: win.height,
      left: win.left,
      top: win.top,
    };
    if (includeTabs && Array.isArray(win.tabs)) {
      base.tabs = win.tabs.map((tab) => formatTab(tab, clientId, originPolicy));
      base.tabCount = base.tabs.length;
    }
    return base;
  }

  async function runAudited(action, { clientId, target }, fn) {
    try {
      const result = await fn();
      permissionsGuard.recordAudit({
        clientId: clientId || 'unknown',
        action,
        target: result?.auditTarget || target,
        outcome: 'ok',
      });
      onActivityChange?.();
      return result?.payload ?? result;
    } catch (error) {
      const errorCode = error?.errorCode || extractErrorCode(error);
      permissionsGuard.recordAudit({
        clientId: clientId || 'unknown',
        action,
        target,
        outcome: permissionsGuard.classifyErrorOutcome(error),
        errorCode,
      });
      throw error;
    }
  }

  async function listWindows({ clientId, populate = true } = {}) {
    const settings = await permissionsGuard.assertReadAllowed();
    const shouldPopulate = populate !== false;
    const rawWindows = await windowsApi.getAll({ populate: shouldPopulate });
    return {
      windows: (rawWindows || []).map((win) =>
        formatWindow(win, clientId, settings.originPolicy, shouldPopulate),
      ),
    };
  }

  async function openWindow({
    clientId,
    url,
    urls,
    windowType,
    focused,
    incognito,
    state,
    width,
    height,
    left,
    top,
    waitForLoad = false,
    timeoutMs,
    settleMs,
  } = {}) {
    const requestedUrls = Array.isArray(urls)
      ? urls
      : url !== undefined
        ? [url]
        : [];

    return runAudited(
      'OPEN_WINDOW',
      { clientId, target: { url: requestedUrls[0] } },
      async () => {
        const owner = requireClientId(clientId);
        const settings = await permissionsGuard.assertControlAllowed();
        permissionsGuard.assertRateLimit(owner);

        const validatedUrls = requestedUrls.map((candidate) =>
          permissionsGuard.assertUrlAllowedForNavigation(candidate, settings.originPolicy),
        );
        permissionsGuard.assertAgentTabQuota(owner, Math.max(1, validatedUrls.length));

        const createData = {};
        if (validatedUrls.length === 1) createData.url = validatedUrls[0];
        else if (validatedUrls.length > 1) createData.url = validatedUrls;
        if (windowType !== undefined) createData.type = windowType;
        if (focused !== undefined) createData.focused = focused === true;
        if (incognito !== undefined) createData.incognito = incognito === true;
        if (state !== undefined) createData.state = state;
        if (width !== undefined) createData.width = width;
        if (height !== undefined) createData.height = height;
        if (left !== undefined) createData.left = left;
        if (top !== undefined) createData.top = top;

        const created = await windowsApi.create(createData);
        if (!created?.id) throw createProtocolError('INTERNAL_ERROR', 'WINDOW_CREATE_FAILED');

        let createdTabs = Array.isArray(created.tabs) ? created.tabs : [];
        if (createdTabs.length === 0 && typeof tabsApi?.query === 'function') {
          createdTabs = await tabsApi.query({ windowId: created.id });
        }

        for (const tab of createdTabs) {
          if (Number.isInteger(tab?.id)) {
            lockManager.acquire(tab.id, owner, { createdByAgent: true });
          }
        }

        if (waitForLoad === true && createdTabs.length > 0) {
          createdTabs = await Promise.all(
            createdTabs.map((tab) => waitForTabLoad(tabsApi, tab.id, timeoutMs)),
          );
        }
        if (createdTabs.length > 0) {
          createdTabs = await Promise.all(
            createdTabs.map((tab) => waitSettle(tabsApi, tab.id, settleMs, tab)),
          );
        }

        const formattedWindow = formatWindow(
          { ...created, tabs: createdTabs },
          owner,
          settings.originPolicy,
          true,
        );
        return {
          auditTarget: { windowId: created.id, url: validatedUrls[0] },
          payload: {
            windowId: created.id,
            window: formattedWindow,
            tabs: formattedWindow.tabs || [],
          },
        };
      },
    );
  }

  async function focusWindow({ clientId, windowId, focused = true } = {}) {
    return runAudited('FOCUS_WINDOW', { clientId, target: { windowId } }, async () => {
      const owner = requireClientId(clientId);
      const id = requireWindowId(windowId);
      await permissionsGuard.assertControlAllowed();
      permissionsGuard.assertRateLimit(owner);

      let existing;
      try {
        existing = await windowsApi.get(id);
      } catch {
        throw createProtocolError('WINDOW_NOT_FOUND', 'WINDOW_NOT_FOUND');
      }
      if (!existing?.id) throw createProtocolError('WINDOW_NOT_FOUND', 'WINDOW_NOT_FOUND');

      const updated = (await windowsApi.update(id, { focused: focused !== false })) || existing;
      return {
        auditTarget: { windowId: id },
        payload: {
          windowId: updated.id,
          focused: updated.focused === true,
          state: updated.state || 'normal',
        },
      };
    });
  }

  async function closeWindow({ clientId, windowId, force = false } = {}) {
    return runAudited('CLOSE_WINDOW', { clientId, target: { windowId } }, async () => {
      const owner = requireClientId(clientId);
      const id = requireWindowId(windowId);
      await permissionsGuard.assertControlAllowed();
      permissionsGuard.assertRateLimit(owner);

      let win;
      try {
        win = await windowsApi.get(id, { populate: true });
      } catch {
        throw createProtocolError('WINDOW_NOT_FOUND', 'WINDOW_NOT_FOUND');
      }
      if (!win?.id) throw createProtocolError('WINDOW_NOT_FOUND', 'WINDOW_NOT_FOUND');

      const tabs = Array.isArray(win.tabs) ? win.tabs : [];

      // Check multi-session locks across ALL tabs first so another session's lock
      // always fails with 409 TAB_LOCKED_BY_OTHER_SESSION before prompting to close protected tabs.
      for (const tab of tabs) {
        if (Number.isInteger(tab?.id)) {
          lockManager.assertWritable(tab.id, owner);
        }
      }

      if (force !== true) {
        const protectedTabs = [];
        for (const tab of tabs) {
          if (!Number.isInteger(tab?.id)) continue;
          const lease = lockManager.getLease(tab.id);
          const createdByOwner = Boolean(lease && lease.createdByAgent && lease.ownerClientId === owner);
          if (tab.pinned === true || !createdByOwner) {
            protectedTabs.push(tab);
          }
        }
        if (protectedTabs.length > 0) {
          throw createProtocolError('TAB_CLOSE_PROTECTED', 'TAB_CLOSE_PROTECTED', {
            windowId: id,
            tabCount: tabs.length,
            protectedTabCount: protectedTabs.length,
            protectedTabs: protectedTabs.map((t) => ({
              tabId: t.id,
              title: t.title || '',
              url: sanitizeUrl(t.url || ''),
              pinned: t.pinned === true,
            })),
          });
        }
      }

      await windowsApi.remove(id);

      const closedTabIds = [];
      for (const tab of tabs) {
        if (!Number.isInteger(tab?.id)) continue;
        closedTabIds.push(tab.id);
        lockManager.forceRelease(tab.id);
        snapshotStore?.deleteByTabId?.(tab.id);
      }

      return {
        auditTarget: { windowId: id },
        payload: {
          closed: true,
          windowId: id,
          closedTabIds,
        },
      };
    });
  }

  return {
    listWindows,
    openWindow,
    focusWindow,
    closeWindow,
  };
}
