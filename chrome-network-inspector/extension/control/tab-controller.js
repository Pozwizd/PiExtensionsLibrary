import { createProtocolError, extractErrorCode } from '../protocol/errors.js';
import { sanitizeUrl } from '../protocol/redaction.js';
import { createTabLoadWaiter, waitForTabLoad, waitSettle } from './wait-for-load.js';

function requireClientId(clientId) {
  const normalized = typeof clientId === 'string' ? clientId.trim() : '';
  if (!normalized) {
    throw createProtocolError('MISSING_CLIENT_ID', 'MISSING_CLIENT_ID');
  }
  return normalized;
}

function requireExplicitTabId(tabId) {
  if (tabId === undefined || tabId === null) {
    throw createProtocolError('EXPLICIT_TAB_ID_REQUIRED', 'EXPLICIT_TAB_ID_REQUIRED');
  }
  const parsed = Number(tabId);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw createProtocolError('INVALID_TAB_ID', 'INVALID_TAB_ID');
  }
  return parsed;
}

function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

export function createTabController({
  tabsApi = globalThis.chrome?.tabs,
  windowsApi = globalThis.chrome?.windows,
  tabGroupsApi = globalThis.chrome?.tabGroups,
  permissionsGuard,
  lockManager,
  snapshotStore = null,
  onReleaseSession = null,
  onActivityChange = null,
} = {}) {
  async function getExistingTab(tabId) {
    let tab;
    try {
      tab = await tabsApi.get(tabId);
    } catch {
      throw createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND');
    }
    if (!tab?.id) throw createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND');
    return tab;
  }

  function formatTab(tab, clientId) {
    return {
      tabId: tab.id,
      windowId: tab.windowId,
      active: tab.active === true,
      pinned: tab.pinned === true,
      muted: tab.mutedInfo?.muted === true,
      status: tab.status || 'complete',
      title: tab.title || '',
      url: sanitizeUrl(tab.url || tab.pendingUrl || ''),
      lock: lockManager.getLockView(tab.id, clientId),
    };
  }

  async function tryGroupTab(tab, clientId, groupOption) {
    if (groupOption === false) return undefined;
    const title = typeof groupOption === 'string' && groupOption.trim()
      ? groupOption.trim().slice(0, 60)
      : `Pi · ${clientId.slice(0, 12)}`;

    try {
      if (typeof tabsApi?.group === 'function') {
        let existingGroupId;
        if (typeof tabGroupsApi?.query === 'function') {
          const groups = await tabGroupsApi.query({ windowId: tab.windowId, title });
          existingGroupId = groups?.[0]?.id;
        }
        const groupId = existingGroupId !== undefined
          ? await tabsApi.group({ tabIds: tab.id, groupId: existingGroupId })
          : await tabsApi.group({
              tabIds: tab.id,
              ...(tab.windowId !== undefined ? { createProperties: { windowId: tab.windowId } } : {}),
            });
        if (existingGroupId === undefined && typeof tabGroupsApi?.update === 'function') {
          await tabGroupsApi.update(groupId, { title, color: 'blue' });
        }
        return groupId;
      }

      if (typeof tabGroupsApi?.group === 'function') {
        return await tabGroupsApi.group({
          tabIds: [tab.id],
          title,
          windowId: tab.windowId,
        });
      }
    } catch {
      // Grouping is best-effort and must not fail openTab.
    }
    return undefined;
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

  async function openTab({
    clientId,
    url,
    windowId,
    active = false,
    pinned,
    index,
    waitForLoad = false,
    timeoutMs,
    settleMs,
    group,
  } = {}) {
    return runAudited('OPEN_TAB', { clientId, target: { windowId, url } }, async () => {
      const owner = requireClientId(clientId);
      const settings = await permissionsGuard.assertControlAllowed();
      permissionsGuard.assertRateLimit(owner);
      permissionsGuard.assertAgentTabQuota(owner, 1);
      const validatedUrl = permissionsGuard.assertUrlAllowedForNavigation(url, settings.originPolicy);

      const createProps = {
        url: validatedUrl,
        active: active === true,
      };
      if (windowId !== undefined) createProps.windowId = windowId;
      if (pinned !== undefined) createProps.pinned = pinned === true;
      if (index !== undefined) createProps.index = index;

      const created = await tabsApi.create(createProps);
      if (!created?.id) throw createProtocolError('INTERNAL_ERROR', 'TAB_CREATE_FAILED');

      lockManager.acquire(created.id, owner, { createdByAgent: true });
      const groupId = await tryGroupTab(created, owner, group);

      let finalTab = created;
      if (waitForLoad === true) {
        finalTab = await waitForTabLoad(tabsApi, created.id, timeoutMs);
      }
      finalTab = await waitSettle(tabsApi, created.id, settleMs, finalTab);

      const tab = formatTab(finalTab, owner);
      return {
        auditTarget: { tabId: tab.tabId, windowId: tab.windowId, url: validatedUrl },
        payload: {
          ...tab,
          ...(groupId !== undefined ? { groupId } : {}),
        },
      };
    });
  }

  async function navigateTab({ clientId, tabId, url, waitForLoad = false, timeoutMs, settleMs } = {}) {
    return runAudited('NAVIGATE_TAB', { clientId, target: { tabId, url } }, async () => {
      const owner = requireClientId(clientId);
      const id = requireExplicitTabId(tabId);
      const settings = await permissionsGuard.assertControlAllowed();
      permissionsGuard.assertRateLimit(owner);

      const existing = await getExistingTab(id);
      lockManager.assertWritable(id, owner);
      if (isHttpUrl(existing.url)) {
        permissionsGuard.assertOriginAllowed(existing.url, settings.originPolicy);
      }
      const validatedUrl = permissionsGuard.assertUrlAllowedForNavigation(url, settings.originPolicy);

      const waiter = waitForLoad === true ? createTabLoadWaiter(tabsApi, id, timeoutMs) : null;
      let updated;
      try {
        updated = await tabsApi.update(id, { url: validatedUrl });
      } catch (error) {
        waiter?.cancel();
        throw error;
      }

      lockManager.acquire(id, owner);
      snapshotStore?.deleteByTabId?.(id);

      let finalTab = waiter ? await waiter.promise : updated || (await getExistingTab(id));
      finalTab = await waitSettle(tabsApi, id, settleMs, finalTab);
      const tab = formatTab(finalTab, owner);
      return {
        auditTarget: { tabId: id, windowId: tab.windowId, url: validatedUrl },
        payload: { ...tab },
      };
    });
  }

  async function reloadTab({ clientId, tabId, bypassCache = false, waitForLoad = false, timeoutMs, settleMs } = {}) {
    return runAudited('RELOAD_TAB', { clientId, target: { tabId } }, async () => {
      const owner = requireClientId(clientId);
      const id = requireExplicitTabId(tabId);
      const settings = await permissionsGuard.assertControlAllowed();
      permissionsGuard.assertRateLimit(owner);

      const existing = await getExistingTab(id);
      lockManager.assertWritable(id, owner);
      if (isHttpUrl(existing.url)) {
        permissionsGuard.assertOriginAllowed(existing.url, settings.originPolicy);
      }

      const waiter = waitForLoad === true ? createTabLoadWaiter(tabsApi, id, timeoutMs) : null;
      try {
        await tabsApi.reload(id, { bypassCache: bypassCache === true });
      } catch (error) {
        waiter?.cancel();
        throw error;
      }

      lockManager.acquire(id, owner);
      snapshotStore?.deleteByTabId?.(id);

      let finalTab = waiter ? await waiter.promise : await getExistingTab(id);
      finalTab = await waitSettle(tabsApi, id, settleMs, finalTab);
      const tab = formatTab(finalTab, owner);
      return {
        auditTarget: { tabId: id, windowId: tab.windowId, url: finalTab.url },
        payload: { ...tab },
      };
    });
  }

  async function tabHistory({ clientId, tabId, direction, waitForLoad = false, timeoutMs, settleMs } = {}) {
    return runAudited('TAB_HISTORY', { clientId, target: { tabId } }, async () => {
      const owner = requireClientId(clientId);
      const id = requireExplicitTabId(tabId);
      if (direction !== 'back' && direction !== 'forward') {
        throw createProtocolError('INVALID_ACTION', 'INVALID_ACTION');
      }
      const settings = await permissionsGuard.assertControlAllowed();
      permissionsGuard.assertRateLimit(owner);

      const existing = await getExistingTab(id);
      lockManager.assertWritable(id, owner);
      if (isHttpUrl(existing.url)) {
        permissionsGuard.assertOriginAllowed(existing.url, settings.originPolicy);
      }

      const waiter = waitForLoad === true ? createTabLoadWaiter(tabsApi, id, timeoutMs) : null;
      try {
        if (direction === 'back') {
          await tabsApi.goBack(id);
        } else {
          await tabsApi.goForward(id);
        }
      } catch (error) {
        waiter?.cancel();
        throw error;
      }

      lockManager.acquire(id, owner);
      snapshotStore?.deleteByTabId?.(id);

      let finalTab = waiter ? await waiter.promise : await getExistingTab(id);
      finalTab = await waitSettle(tabsApi, id, settleMs, finalTab);
      const tab = formatTab(finalTab, owner);
      return {
        auditTarget: { tabId: id, windowId: tab.windowId, url: finalTab.url },
        payload: { ...tab, direction },
      };
    });
  }

  async function activateTab({ clientId, tabId, focusWindow = false } = {}) {
    return runAudited('ACTIVATE_TAB', { clientId, target: { tabId } }, async () => {
      const owner = requireClientId(clientId);
      const id = requireExplicitTabId(tabId);
      await permissionsGuard.assertControlAllowed();
      permissionsGuard.assertRateLimit(owner);

      const existing = await getExistingTab(id);
      lockManager.assertWritable(id, owner);

      const updated = (await tabsApi.update(id, { active: true })) || (await getExistingTab(id));
      if (focusWindow === true && updated.windowId !== undefined && typeof windowsApi?.update === 'function') {
        await windowsApi.update(updated.windowId, { focused: true });
      }

      lockManager.acquire(id, owner);
      const tab = formatTab(updated, owner);
      return {
        auditTarget: { tabId: id, windowId: tab.windowId, url: existing.url },
        payload: { ...tab },
      };
    });
  }

  async function updateTab({ clientId, tabId, pinned, muted } = {}) {
    return runAudited('UPDATE_TAB', { clientId, target: { tabId } }, async () => {
      const owner = requireClientId(clientId);
      const id = requireExplicitTabId(tabId);
      if (pinned === undefined && muted === undefined) {
        throw createProtocolError('INVALID_REQUEST', 'INVALID_REQUEST');
      }
      await permissionsGuard.assertControlAllowed();
      permissionsGuard.assertRateLimit(owner);

      const existing = await getExistingTab(id);
      lockManager.assertWritable(id, owner);

      const patch = {};
      if (pinned !== undefined) patch.pinned = pinned === true;
      if (muted !== undefined) patch.muted = muted === true;

      const updated = (await tabsApi.update(id, patch)) || (await getExistingTab(id));
      lockManager.acquire(id, owner);
      const tab = formatTab(updated, owner);
      return {
        auditTarget: { tabId: id, windowId: tab.windowId, url: existing.url },
        payload: { ...tab },
      };
    });
  }

  async function closeTab({ clientId, tabId, force = false } = {}) {
    return runAudited('CLOSE_TAB', { clientId, target: { tabId } }, async () => {
      const owner = requireClientId(clientId);
      const id = requireExplicitTabId(tabId);
      await permissionsGuard.assertControlAllowed();
      permissionsGuard.assertRateLimit(owner);

      const existing = await getExistingTab(id);
      permissionsGuard.assertTabCloseAllowed(existing, owner, { force: force === true });

      await tabsApi.remove(id);
      lockManager.forceRelease(id);
      snapshotStore?.deleteByTabId?.(id);

      return {
        auditTarget: { tabId: id, windowId: existing.windowId, url: existing.url },
        payload: { closed: true, tabId: id, windowId: existing.windowId },
      };
    });
  }

  async function lockTab({ clientId, tabId, ttlMs } = {}) {
    return runAudited('LOCK_TAB', { clientId, target: { tabId } }, async () => {
      const owner = requireClientId(clientId);
      const id = requireExplicitTabId(tabId);
      await permissionsGuard.assertControlAllowed();
      permissionsGuard.assertRateLimit(owner);

      const existing = await getExistingTab(id);
      const lease = lockManager.acquire(id, owner, { ttlMs });
      return {
        auditTarget: { tabId: id, windowId: existing.windowId, url: existing.url },
        payload: {
          tabId: id,
          lease,
          lock: lockManager.getLockView(id, owner),
        },
      };
    });
  }

  async function unlockTab({ clientId, tabId } = {}) {
    return runAudited('UNLOCK_TAB', { clientId, target: { tabId } }, async () => {
      const owner = requireClientId(clientId);
      const id = requireExplicitTabId(tabId);
      await permissionsGuard.assertReadAllowed();

      const result = lockManager.release(id, owner);
      return {
        auditTarget: { tabId: id },
        payload: {
          ...result,
          lock: lockManager.getLockView(id, owner),
        },
      };
    });
  }

  async function releaseSession({ clientId, reason = 'manual', closeOwnedTabs = false } = {}) {
    return runAudited('RELEASE_SESSION', { clientId }, async () => {
      const owner = requireClientId(clientId);
      if (closeOwnedTabs === true) {
        await permissionsGuard.assertControlAllowed();
      }

      const { releasedTabIds, agentCreatedTabIds } = lockManager.releaseSession(owner);
      const closedTabIds = [];

      if (closeOwnedTabs === true) {
        for (const id of agentCreatedTabIds) {
          try {
            await tabsApi.remove(id);
            closedTabIds.push(id);
            snapshotStore?.deleteByTabId?.(id);
          } catch {
            // Tab may already have been closed by the user.
          }
        }
      }

      if (typeof onReleaseSession === 'function') {
        await onReleaseSession(owner, reason);
      }

      return {
        payload: {
          clientId: owner,
          reason,
          releasedTabIds,
          closedTabIds,
        },
      };
    });
  }

  return {
    openTab,
    navigateTab,
    reloadTab,
    tabHistory,
    activateTab,
    updateTab,
    closeTab,
    lockTab,
    unlockTab,
    releaseSession,
  };
}
