import { createProtocolError, extractErrorCode } from '../protocol/errors.js';

export const LOCAL_CLIENT_ID = 'extension-ui';

const LOCAL_ONLY_TYPES = new Set([
  'GET_SETTINGS',
  'GET_ENABLED',
  'SET_ACCESS_MODE',
  'SET_ENABLED',
  'SET_ORIGIN_POLICY',
  'GET_LOCKS',
  'RELEASE_LOCK',
  'GET_AUDIT_LOG',
  'EMERGENCY_RESET_READ_ONLY',
  'GET_PAIRING_STATUS',
  'SET_PAIRING_TOKEN',
  'GET_BROWSER_IDENTITY',
  'SET_BROWSER_LABEL',
  'GET_BRIDGE_STATUS',
  'GET_ACTIVE_TAB_INFO',
  'TEST_ACTIVE_TAB',
]);

function parseOptionalNumber(value) {
  if (value === undefined || value === null || value === '') return undefined;
  return Number(value);
}

export function formatErrorResponse(error) {
  const errorCode = error?.errorCode || extractErrorCode(error);
  const message = error?.message || errorCode;
  const response = {
    ok: false,
    error: message,
    errorCode,
  };
  if (error?.details && typeof error.details === 'object' && !Array.isArray(error.details)) {
    response.details = error.details;
  }
  return response;
}

export function createCommandDispatcher({
  settingsStore,
  permissionsGuard,
  lockManager,
  tabResolver,
  textExtractor,
  imageExtractor,
  screenshotCapturer,
  tabController,
  windowController,
  pageController = null,
  networkManager,
  getBridgeClient = () => null,
  badgeStatus = null,
  logger = { log() {}, warn() {}, error() {} },
} = {}) {
  async function syncAfterAccessChange(settings) {
    if (settings.accessMode === 'off') {
      await networkManager?.stopAllNetworkCaptures?.('access-disabled').catch(() => {});
    }
    const bridgeClient = getBridgeClient();
    if (bridgeClient) {
      await bridgeClient.ensureConnection();
      await bridgeClient.broadcastState();
    }
    await badgeStatus?.update?.({ accessMode: settings.accessMode }).catch(() => {});
  }

  async function execute(message, source) {
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
      throw createProtocolError('INVALID_REQUEST', 'INVALID_MESSAGE');
    }

    const { type } = message;
    if (LOCAL_ONLY_TYPES.has(type) && source !== 'runtime') {
      throw createProtocolError('INVALID_ACTION', 'LOCAL_ONLY_COMMAND');
    }

    const clientId =
      typeof message.clientId === 'string' && message.clientId.trim()
        ? message.clientId.trim()
        : source === 'runtime'
          ? LOCAL_CLIENT_ID
          : '';
    const optionalTabId = parseOptionalNumber(message.tabId);
    const optionalWindowId = parseOptionalNumber(message.windowId);

    switch (type) {
      // --- Popup / local settings commands ---
      case 'GET_SETTINGS':
      case 'GET_ENABLED':
        return settingsStore.getSettings();

      case 'SET_ACCESS_MODE': {
        await settingsStore.setAccessMode(message.accessMode);
        const settings = await settingsStore.getSettings();
        await syncAfterAccessChange(settings);
        return settings;
      }

      case 'SET_ENABLED': {
        await settingsStore.setEnabled(message.enabled);
        const settings = await settingsStore.getSettings();
        await syncAfterAccessChange(settings);
        return settings;
      }

      case 'EMERGENCY_RESET_READ_ONLY': {
        await settingsStore.setAccessMode('read-only');
        const releasedTabIds = [];
        for (const lease of lockManager.listLocks()) {
          lockManager.forceRelease(lease.tabId);
          releasedTabIds.push(lease.tabId);
        }
        const settings = await settingsStore.getSettings();
        permissionsGuard?.recordAudit?.({
          clientId: LOCAL_CLIENT_ID,
          action: 'EMERGENCY_RESET_READ_ONLY',
          outcome: 'ok',
        });
        await syncAfterAccessChange(settings);
        return { ...settings, releasedTabIds };
      }

      case 'SET_ORIGIN_POLICY': {
        const originPolicy = await settingsStore.setOriginPolicy(message.originPolicy ?? message.policy);
        const originPolicySummary = settingsStore.getOriginPolicySummary(originPolicy);
        await getBridgeClient()?.broadcastState?.();
        return { originPolicy, originPolicySummary };
      }

      case 'GET_LOCKS':
        return { locks: lockManager.listLocks() };

      case 'RELEASE_LOCK': {
        const result = lockManager.forceRelease(parseOptionalNumber(message.tabId));
        await badgeStatus?.update?.().catch(() => {});
        return result;
      }

      case 'GET_AUDIT_LOG':
        return { entries: permissionsGuard.getAuditLog(parseOptionalNumber(message.limit)) };

      case 'GET_PAIRING_STATUS':
        return { paired: !!(await settingsStore.getPairingToken()) };

      case 'SET_PAIRING_TOKEN': {
        const paired = await settingsStore.setPairingToken(message.token);
        const bridgeClient = getBridgeClient();
        if (bridgeClient) {
          bridgeClient.closeSocket('pairing_changed');
          await bridgeClient.ensureConnection();
        }
        return { paired };
      }

      case 'GET_BROWSER_IDENTITY':
        return settingsStore.getBrowserIdentity();

      case 'SET_BROWSER_LABEL': {
        const identity = await settingsStore.setBrowserLabel(message.label);
        const bridgeClient = getBridgeClient();
        if (bridgeClient) {
          bridgeClient.closeSocket('browser_label_changed');
          await bridgeClient.ensureConnection();
        }
        return identity;
      }

      case 'GET_BRIDGE_STATUS': {
        const bridgeClient = getBridgeClient();
        if (bridgeClient) {
          await bridgeClient.ensureConnection();
          return bridgeClient.getStatus();
        }
        return {
          connected: false,
          authenticated: false,
          paired: !!(await settingsStore.getPairingToken()),
          connectionState: 'disconnected',
          lastError: null,
        };
      }

      case 'GET_ACTIVE_TAB_INFO':
        return tabResolver.getActiveTabInfo();

      case 'TEST_ACTIVE_TAB': {
        const payload = await textExtractor.extractActiveTabText(optionalTabId, LOCAL_CLIENT_ID);
        const { text, ...metadata } = payload;
        return { ...metadata, textLength: text.length };
      }

      // --- Inspection commands ---
      case 'GET_ACTIVE_TAB_TEXT':
        return textExtractor.extractActiveTabText(optionalTabId, clientId || LOCAL_CLIENT_ID);

      case 'GET_TABS':
        return tabResolver.listReadableTabs({
          windowId: optionalWindowId,
          query: message.query,
          onlyOwned: message.onlyOwned,
          clientId,
          lockManager,
        });

      case 'GET_TAB_TEXT':
        return textExtractor.readTabText({
          tabId: optionalTabId,
          snapshotId: message.snapshotId,
          offset: parseOptionalNumber(message.offset),
          maxChars: parseOptionalNumber(message.maxChars),
          clientId: clientId || LOCAL_CLIENT_ID,
        });

      case 'GET_ACTIVE_TAB_IMAGES':
        return imageExtractor.extractActiveTabImages(optionalTabId);

      case 'GET_ACTIVE_TAB_IMAGE':
        return imageExtractor.extractActiveTabImage(
          Number(message.frameId),
          Number(message.index),
          optionalTabId,
        );

      case 'CAPTURE_ACTIVE_TAB':
        return screenshotCapturer.captureActiveTab(optionalTabId);

      // --- Network capture commands ---
      case 'START_NETWORK_CAPTURE': {
        const tab = await tabResolver.requireReadableTab(optionalTabId);
        const result = await networkManager.startNetworkCapture(tab, {
          ...(message.options || {}),
          ownerClientId: clientId || LOCAL_CLIENT_ID,
        });
        await badgeStatus?.update?.().catch(() => {});
        return result;
      }

      case 'GET_NETWORK_CAPTURE_STATUS': {
        if (source === 'ws') await permissionsGuard.assertReadAllowed();
        return networkManager.networkCaptureStatus(clientId || LOCAL_CLIENT_ID, optionalTabId);
      }

      case 'GET_NETWORK_REQUESTS': {
        if (source === 'ws') await permissionsGuard.assertReadAllowed();
        return networkManager.listNetworkRequests(message.options, clientId || LOCAL_CLIENT_ID, optionalTabId);
      }

      case 'GET_NETWORK_EXCHANGE': {
        if (source === 'ws') await permissionsGuard.assertReadAllowed();
        return networkManager.getNetworkExchange(
          String(message.requestId || ''),
          message.options,
          clientId || LOCAL_CLIENT_ID,
          optionalTabId,
        );
      }

      case 'STOP_NETWORK_CAPTURE': {
        const result = await networkManager.stopNetworkCapture(
          message.reason || 'manual',
          clientId || LOCAL_CLIENT_ID,
          optionalTabId,
        );
        await badgeStatus?.update?.().catch(() => {});
        return result;
      }

      // --- Tier 1 Tab & Window control commands ---
      case 'OPEN_TAB':
        return tabController.openTab({
          clientId,
          url: message.url,
          windowId: optionalWindowId,
          active: message.active,
          pinned: message.pinned,
          index: parseOptionalNumber(message.index),
          waitForLoad: message.waitForLoad,
          timeoutMs: parseOptionalNumber(message.timeoutMs),
          settleMs: parseOptionalNumber(message.settleMs),
          group: message.group,
        });

      case 'NAVIGATE_TAB':
        return tabController.navigateTab({
          clientId,
          tabId: optionalTabId,
          url: message.url,
          waitForLoad: message.waitForLoad,
          timeoutMs: parseOptionalNumber(message.timeoutMs),
          settleMs: parseOptionalNumber(message.settleMs),
        });

      case 'RELOAD_TAB':
        return tabController.reloadTab({
          clientId,
          tabId: optionalTabId,
          bypassCache: message.bypassCache,
          waitForLoad: message.waitForLoad,
          timeoutMs: parseOptionalNumber(message.timeoutMs),
          settleMs: parseOptionalNumber(message.settleMs),
        });

      case 'TAB_HISTORY':
        return tabController.tabHistory({
          clientId,
          tabId: optionalTabId,
          direction: message.direction,
          waitForLoad: message.waitForLoad,
          timeoutMs: parseOptionalNumber(message.timeoutMs),
          settleMs: parseOptionalNumber(message.settleMs),
        });

      case 'ACTIVATE_TAB':
        return tabController.activateTab({
          clientId,
          tabId: optionalTabId,
          focusWindow: message.focusWindow,
        });

      case 'UPDATE_TAB':
        return tabController.updateTab({
          clientId,
          tabId: optionalTabId,
          pinned: message.pinned,
          muted: message.muted,
        });

      case 'CLOSE_TAB':
        return tabController.closeTab({
          clientId,
          tabId: optionalTabId,
          force: message.force,
        });

      case 'LOCK_TAB':
        return tabController.lockTab({
          clientId,
          tabId: optionalTabId,
          ttlMs: parseOptionalNumber(message.ttlMs),
        });

      case 'UNLOCK_TAB':
        return tabController.unlockTab({
          clientId,
          tabId: optionalTabId,
        });

      case 'RELEASE_SESSION':
        return tabController.releaseSession({
          clientId,
          reason: message.reason,
          closeOwnedTabs: message.closeOwnedTabs,
        });

      case 'LIST_WINDOWS':
        return windowController.listWindows({
          clientId,
          populate: message.populate,
        });

      case 'OPEN_WINDOW':
        return windowController.openWindow({
          clientId,
          url: message.url,
          urls: message.urls,
          windowType: message.windowType ?? message.type_window,
          focused: message.focused,
          incognito: message.incognito,
          state: message.state,
          width: parseOptionalNumber(message.width),
          height: parseOptionalNumber(message.height),
          left: parseOptionalNumber(message.left),
          top: parseOptionalNumber(message.top),
          waitForLoad: message.waitForLoad,
          timeoutMs: parseOptionalNumber(message.timeoutMs),
          settleMs: parseOptionalNumber(message.settleMs),
        });

      case 'FOCUS_WINDOW':
        return windowController.focusWindow({
          clientId,
          windowId: optionalWindowId,
          focused: message.focused,
        });

      case 'CLOSE_WINDOW':
        return windowController.closeWindow({
          clientId,
          windowId: optionalWindowId,
          force: message.force,
        });

      case 'INTERACT_PAGE':
        if (!pageController) {
          throw createProtocolError('INVALID_ACTION', 'PAGE_CONTROLLER_UNAVAILABLE', { type });
        }
        return pageController.interact({
          clientId,
          tabId: optionalTabId,
          action: message.action,
          ref: message.ref,
          snapshotId: message.snapshotId,
          selector: message.selector,
          frameId: parseOptionalNumber(message.frameId),
          value: message.value,
          key: message.key,
          clear: message.clear,
          submit: message.submit,
          allowSensitive: message.allowSensitive,
          direction: message.direction,
          amount: parseOptionalNumber(message.amount),
          condition: message.condition,
          text: message.text,
          urlContains: message.urlContains,
          timeoutMs: parseOptionalNumber(message.timeoutMs),
          settleMs: parseOptionalNumber(message.settleMs),
        });

      default:
        throw createProtocolError('INVALID_ACTION', 'UNKNOWN_MESSAGE_TYPE', { type });
    }
  }

  async function dispatch(message, { source = 'runtime' } = {}) {
    try {
      const payload = await execute(message, source);
      return { ok: true, ...(payload && typeof payload === 'object' ? payload : {}) };
    } catch (error) {
      logger.warn('command dispatch error', {
        source,
        type: message?.type || '(unknown)',
        error: error?.message || String(error),
      });
      return formatErrorResponse(error);
    }
  }

  return { dispatch };
}
