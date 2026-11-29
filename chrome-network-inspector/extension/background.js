import { createBadgeStatus } from './core/badge-status.js';
import { createCommandDispatcher, LOCAL_CLIENT_ID } from './core/command-dispatcher.js';
import { createPermissionsGuard } from './core/permissions-guard.js';
import { createSettingsStore, STORAGE_KEYS } from './core/settings-store.js';
import { createTabLockManager } from './core/tab-lock-manager.js';
import { createPageController } from './control/page-controller.js';
import { createTabController } from './control/tab-controller.js';
import { createWindowController } from './control/window-controller.js';
import { createImageExtractor } from './inspection/image-extractor.js';
import { createScreenshotCapturer } from './inspection/screenshot.js';
import { SnapshotStore } from './inspection/snapshot-store.js';
import { createTabResolver } from './inspection/tab-resolver.js';
import { createTextExtractor } from './inspection/text-extractor.js';
import { _getDefaultCaptureManager } from './network-capture.js';
import { createBridgeClient } from './transport/bridge-client.js';

const logger = {
  log: (...args) => console.log(`[agent-ext ${new Date().toISOString()}]`, ...args),
  warn: (...args) => console.warn(`[agent-ext ${new Date().toISOString()}]`, ...args),
  error: (...args) => console.error(`[agent-ext ${new Date().toISOString()}]`, ...args),
};

const settingsStore = createSettingsStore();
const lockManager = createTabLockManager();
const permissionsGuard = createPermissionsGuard({
  getSettings: () => settingsStore.getSettings(),
  lockManager,
});
const snapshotStore = new SnapshotStore({
  ttlMs: 2 * 60 * 1000,
  maxTotal: 32,
  maxPerClient: 4,
  defaultOwner: LOCAL_CLIENT_ID,
});
const networkManager = _getDefaultCaptureManager();
let bridgeClient = null;

const badgeStatus = createBadgeStatus({
  getAccessMode: () => settingsStore.getAccessMode(),
  getConnectionState: () => bridgeClient?.getConnectionState() ?? 'disconnected',
  hasActiveActivity: () => networkManager.hasActiveCapture() || lockManager.listLocks().length > 0,
});
const notifyActivity = () => { badgeStatus.update().catch(() => {}); };
networkManager.setOnStateChange(notifyActivity);

const tabResolver = createTabResolver({ permissionsGuard, lockManager, logger });
const textExtractor = createTextExtractor({
  tabResolver, permissionsGuard, snapshotStore, defaultOwner: LOCAL_CLIENT_ID, logger,
});
const imageExtractor = createImageExtractor({ tabResolver, permissionsGuard });
const screenshotCapturer = createScreenshotCapturer({ tabResolver });
const tabController = createTabController({
  permissionsGuard,
  lockManager,
  snapshotStore,
  onReleaseSession: (clientId, reason) => networkManager.stopCapturesForClient(clientId, reason),
  onActivityChange: notifyActivity,
});
const windowController = createWindowController({
  permissionsGuard, lockManager, snapshotStore, onActivityChange: notifyActivity,
});
const pageController = createPageController({
  tabResolver, permissionsGuard, lockManager, snapshotStore, onActivityChange: notifyActivity,
});

const dispatcher = createCommandDispatcher({
  settingsStore,
  permissionsGuard,
  lockManager,
  tabResolver,
  textExtractor,
  imageExtractor,
  screenshotCapturer,
  tabController,
  windowController,
  pageController,
  networkManager,
  getBridgeClient: () => bridgeClient,
  badgeStatus,
  logger,
});

bridgeClient = createBridgeClient({ settingsStore, dispatcher, badgeStatus, logger });

async function boot() {
  await settingsStore.initializeDefaults();
  await badgeStatus.update();
  await bridgeClient.ensureConnection();
}

chrome.tabs.onRemoved.addListener((tabId) => {
  lockManager.onTabRemoved(tabId);
  snapshotStore.deleteByTabId(tabId);
  notifyActivity();
});

chrome.runtime.onInstalled.addListener(() => { logger.log('onInstalled'); boot(); });
chrome.runtime.onStartup.addListener(() => { logger.log('onStartup'); boot(); });
chrome.alarms.onAlarm.addListener((alarm) => bridgeClient.handleAlarm(alarm));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const watched = [
    STORAGE_KEYS.ACCESS_MODE,
    STORAGE_KEYS.LEGACY_ENABLED,
    STORAGE_KEYS.ORIGIN_POLICY,
    STORAGE_KEYS.PAIRING_TOKEN,
    STORAGE_KEYS.BROWSER_LABEL,
  ];
  if (!watched.some((key) => key in changes)) return;

  if (changes[STORAGE_KEYS.PAIRING_TOKEN]) bridgeClient.closeSocket('pairing_changed');
  if (changes[STORAGE_KEYS.BROWSER_LABEL]) bridgeClient.closeSocket('browser_label_changed');
  if (
    changes[STORAGE_KEYS.ACCESS_MODE]?.newValue === 'off' ||
    (changes[STORAGE_KEYS.LEGACY_ENABLED]?.newValue === false && !changes[STORAGE_KEYS.ACCESS_MODE])
  ) {
    networkManager.stopAllNetworkCaptures('access-disabled').catch(() => {});
  }

  bridgeClient
    .ensureConnection()
    .then(() => bridgeClient.broadcastState())
    .then(() => badgeStatus.update())
    .catch((error) => logger.error('storage sync failed', error?.message || String(error)));
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  dispatcher.dispatch(message, { source: 'runtime' }).then(sendResponse);
  return true;
});

boot().catch((error) => logger.error('startup initialization failed', error?.message || String(error)));
