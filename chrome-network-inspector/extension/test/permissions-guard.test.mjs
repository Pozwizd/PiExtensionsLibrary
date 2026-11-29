import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createSettingsStore,
  getOriginPolicySummary,
  STORAGE_KEYS,
} from '../core/settings-store.js';
import { createPermissionsGuard } from '../core/permissions-guard.js';
import { createTabLockManager } from '../core/tab-lock-manager.js';

function createMemoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      if (Array.isArray(keys)) {
        const out = {};
        for (const key of keys) if (key in data) out[key] = data[key];
        return out;
      }
      if (typeof keys === 'string') {
        return keys in data ? { [keys]: data[keys] } : {};
      }
      return { ...data };
    },
    async set(patch) {
      Object.assign(data, patch);
    },
    async remove(key) {
      delete data[key];
    },
  };
}

test('settings store migrates legacy agentTextAccessEnabled=true to read-only and keeps it synced', async () => {
  const storage = createMemoryStorage({ [STORAGE_KEYS.LEGACY_ENABLED]: true });
  const store = createSettingsStore({
    storage,
    extensionApi: { inIncognitoContext: false },
    navigatorObj: { userAgent: 'Chrome/130.0.0.0' },
  });

  assert.equal(await store.getAccessMode(), 'read-only');
  assert.equal(await store.getEnabled(), true);

  await store.initializeDefaults();
  assert.equal(storage.data[STORAGE_KEYS.ACCESS_MODE], 'read-only');
  assert.equal(storage.data[STORAGE_KEYS.LEGACY_ENABLED], true);

  await store.setAccessMode('tab-control');
  assert.equal(storage.data[STORAGE_KEYS.ACCESS_MODE], 'tab-control');
  assert.equal(storage.data[STORAGE_KEYS.LEGACY_ENABLED], true);

  await store.setAccessMode('off');
  assert.equal(storage.data[STORAGE_KEYS.ACCESS_MODE], 'off');
  assert.equal(storage.data[STORAGE_KEYS.LEGACY_ENABLED], false);

  await assert.rejects(store.setAccessMode('admin'), (err) => err.errorCode === 'INVALID_REQUEST');
});

test('accessMode enforces ACCESS_DISABLED and CONTROL_MODE_REQUIRED transitions', async () => {
  const storage = createMemoryStorage();
  const store = createSettingsStore({ storage });
  const guard = createPermissionsGuard({ getSettings: () => store.getSettings() });

  await assert.rejects(guard.assertReadAllowed(), (err) => err.errorCode === 'ACCESS_DISABLED');
  await assert.rejects(guard.assertControlAllowed(), (err) => err.errorCode === 'ACCESS_DISABLED');

  await store.setAccessMode('read-only');
  const readSettings = await guard.assertReadAllowed();
  assert.equal(readSettings.accessMode, 'read-only');
  await assert.rejects(
    guard.assertControlAllowed(),
    (err) => err.errorCode === 'CONTROL_MODE_REQUIRED',
  );

  await store.setAccessMode('tab-control');
  const ctrlSettings = await guard.assertControlAllowed();
  assert.equal(ctrlSettings.accessMode, 'tab-control');
});

test('hard scheme denylist blocks dangerous schemes and invalid URLs', () => {
  const guard = createPermissionsGuard({
    getSettings: async () => ({ accessMode: 'tab-control' }),
  });
  const emptyPolicy = { mode: 'denylist', protectedOrigins: [], allowedOrigins: [] };

  const blocked = [
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'vbscript:msgbox(1)',
    'blob:https://example.com/uuid',
    'chrome://settings',
    'chrome-extension://abcdef/popup.html',
    'chrome-search://local-ntp/local-ntp.html',
    'devtools://devtools/bundled/inspector.html',
    'edge://settings',
    'about:blank',
    'view-source:https://example.com',
    'file:///etc/passwd',
    'ftp://files.example.com/a.txt',
  ];

  for (const url of blocked) {
    assert.throws(
      () => guard.assertUrlAllowedForNavigation(url, emptyPolicy),
      (err) => err.errorCode === 'SCHEME_BLOCKED',
      `expected SCHEME_BLOCKED for ${url}`,
    );
  }

  assert.throws(
    () => guard.assertUrlAllowedForNavigation('not a url', emptyPolicy),
    (err) => err.errorCode === 'INVALID_URL',
  );
  assert.equal(
    guard.assertUrlAllowedForNavigation('https://example.com/docs', emptyPolicy),
    'https://example.com/docs',
  );
});

test('origin policy enforces Protected Origins denylist and Allowlist modes', async () => {
  const storage = createMemoryStorage();
  const store = createSettingsStore({ storage });
  const guard = createPermissionsGuard({ getSettings: () => store.getSettings() });

  const denylistPolicy = await store.setOriginPolicy({
    mode: 'denylist',
    protectedOrigins: ['bank.example.com', '*.corp.local', 'https://admin.site:8443'],
    allowedOrigins: [],
  });
  assert.deepEqual(getOriginPolicySummary(denylistPolicy), {
    mode: 'denylist',
    protectedCount: 3,
    allowedCount: 0,
  });

  assert.throws(
    () => guard.assertUrlAllowedForNavigation('https://bank.example.com/login', denylistPolicy),
    (err) => err.errorCode === 'ORIGIN_BLOCKED',
  );
  assert.throws(
    () => guard.assertUrlAllowedForNavigation('http://jira.corp.local/issues', denylistPolicy),
    (err) => err.errorCode === 'ORIGIN_BLOCKED',
  );
  assert.equal(
    guard.assertUrlAllowedForNavigation('https://docs.example.org/guide', denylistPolicy),
    'https://docs.example.org/guide',
  );

  const allowlistPolicy = await store.setOriginPolicy({
    mode: 'allowlist',
    protectedOrigins: [],
    allowedOrigins: ['localhost:3000', '*.staging.example.com'],
  });
  assert.deepEqual(getOriginPolicySummary(allowlistPolicy), {
    mode: 'allowlist',
    protectedCount: 0,
    allowedCount: 2,
  });

  assert.equal(
    guard.assertUrlAllowedForNavigation('http://localhost:3000/app', allowlistPolicy),
    'http://localhost:3000/app',
  );
  assert.equal(
    guard.assertUrlAllowedForNavigation('https://api.staging.example.com/v1', allowlistPolicy),
    'https://api.staging.example.com/v1',
  );
  assert.throws(
    () => guard.assertUrlAllowedForNavigation('https://example.com/', allowlistPolicy),
    (err) => err.errorCode === 'ORIGIN_BLOCKED',
  );
});

test('SSRF guard blocks loopback/private image fetches from external tabs while allowing same-origin localhost and data:image/*', () => {
  const guard = createPermissionsGuard({
    getSettings: async () => ({ accessMode: 'read-only' }),
  });

  // External page trying to probe bridge or metadata service -> SSRF_BLOCKED
  assert.throws(
    () => guard.assertImageFetchAllowed('http://127.0.0.1:17374/status', 'https://evil.example/page'),
    (err) => err.errorCode === 'SSRF_BLOCKED',
  );
  assert.throws(
    () => guard.assertImageFetchAllowed('http://169.254.169.254/latest/meta-data/', 'https://evil.example/page'),
    (err) => err.errorCode === 'SSRF_BLOCKED',
  );
  assert.throws(
    () => guard.assertImageFetchAllowed('http://[::1]:8080/secret.png', 'https://evil.example/page'),
    (err) => err.errorCode === 'SSRF_BLOCKED',
  );
  assert.throws(
    () => guard.assertImageFetchAllowed('http://192.168.1.1/router.png', 'https://evil.example/page'),
    (err) => err.errorCode === 'SSRF_BLOCKED',
  );
  // Cross-port localhost probe (dev server on 3000 trying to hit bridge on 17374) -> SSRF_BLOCKED
  assert.throws(
    () => guard.assertImageFetchAllowed('http://localhost:17374/status', 'http://localhost:3000/'),
    (err) => err.errorCode === 'SSRF_BLOCKED',
  );
  // Non-image data URL -> SSRF_BLOCKED
  assert.throws(
    () => guard.assertImageFetchAllowed('data:text/html;base64,PGgxPmg8L2gxPg==', 'https://example.com'),
    (err) => err.errorCode === 'SSRF_BLOCKED',
  );

  // Legitimate cases -> allowed
  assert.doesNotThrow(() =>
    guard.assertImageFetchAllowed('https://cdn.example.com/photo.png', 'https://example.com/post'),
  );
  assert.doesNotThrow(() =>
    guard.assertImageFetchAllowed('http://localhost:3000/assets/logo.png', 'http://localhost:3000/dashboard'),
  );
  assert.doesNotThrow(() =>
    guard.assertImageFetchAllowed('data:image/png;base64,iVBORw0KGgo=', 'https://example.com/post'),
  );
});

test('close protection, rate limit, agent tab quota, and audit ring buffer enforce limits', () => {
  let currentTime = 1_000_000;
  const lockManager = createTabLockManager({ now: () => currentTime });
  const guard = createPermissionsGuard({
    getSettings: async () => ({ accessMode: 'tab-control' }),
    lockManager,
    now: () => currentTime,
  });

  // User tab (not created by agent) -> TAB_CLOSE_PROTECTED with rich details unless force=true
  assert.throws(
    () =>
      guard.assertTabCloseAllowed(
        { id: 1, title: 'Inbox', url: 'https://mail.example.com/?token=secret', pinned: false },
        'client-a',
        { force: false },
      ),
    (err) =>
      err.errorCode === 'TAB_CLOSE_PROTECTED' &&
      err.details?.tabId === 1 &&
      err.details?.title === 'Inbox' &&
      err.details?.pinned === false &&
      err.details?.createdByAgent === false &&
      err.details?.reason === 'not-agent-created' &&
      !/secret/.test(err.details?.url || ''),
  );
  assert.doesNotThrow(() =>
    guard.assertTabCloseAllowed({ id: 1, pinned: false }, 'client-a', { force: true }),
  );

  // Agent-created pinned tab -> TAB_CLOSE_PROTECTED with createdByAgent=true & pinned=true
  lockManager.acquire(2, 'client-a', { createdByAgent: true });
  assert.throws(
    () =>
      guard.assertTabCloseAllowed(
        { id: 2, title: 'Pinned', url: 'https://example.com/pin', pinned: true },
        'client-a',
        { force: false },
      ),
    (err) =>
      err.errorCode === 'TAB_CLOSE_PROTECTED' &&
      err.details?.tabId === 2 &&
      err.details?.title === 'Pinned' &&
      err.details?.pinned === true &&
      err.details?.createdByAgent === true &&
      err.details?.reason === 'pinned',
  );
  assert.doesNotThrow(() =>
    guard.assertTabCloseAllowed({ id: 2, pinned: false }, 'client-a', { force: false }),
  );

  // Locked by another session -> TAB_LOCKED_BY_OTHER_SESSION even with force=true
  assert.throws(
    () => guard.assertTabCloseAllowed({ id: 2, pinned: false }, 'client-b', { force: true }),
    (err) => err.errorCode === 'TAB_LOCKED_BY_OTHER_SESSION',
  );

  // Rate limit: 30 actions in 10s window, 31st throws ACTION_RATE_LIMITED with retryAfterMs
  for (let i = 0; i < 30; i += 1) {
    guard.assertRateLimit('rate-client');
  }
  currentTime += 2_500;
  assert.throws(
    () => guard.assertRateLimit('rate-client'),
    (err) =>
      err.errorCode === 'ACTION_RATE_LIMITED' &&
      err.details?.retryAfterMs === 7_500 &&
      err.details?.maxActions === 30 &&
      err.details?.windowMs === 10_000,
  );
  // After 10s window elapses, allowed again
  currentTime += 7_501;
  assert.doesNotThrow(() => guard.assertRateLimit('rate-client'));

  // Agent tab quota: max 10 active agent-created tabs per session, includes limit in details
  for (let tabId = 100; tabId < 110; tabId += 1) {
    lockManager.acquire(tabId, 'quota-client', { createdByAgent: true });
  }
  assert.throws(
    () => guard.assertAgentTabQuota('quota-client', 1),
    (err) =>
      err.errorCode === 'AGENT_TAB_QUOTA_EXCEEDED' &&
      err.details?.limit === 10 &&
      err.details?.maxAgentTabs === 10 &&
      err.details?.activeAgentTabs === 10,
  );

  // Audit ring buffer capped at 50 entries and sanitizes URL query secrets
  for (let i = 0; i < 65; i += 1) {
    guard.recordAudit({
      clientId: 'audit-client',
      action: `ACT_${i}`,
      target: { tabId: i, url: `https://example.com/p?token=secret-${i}&page=${i}` },
      outcome: 'ok',
    });
  }
  const log = guard.getAuditLog();
  assert.equal(log.length, 50);
  assert.equal(log[0].action, 'ACT_15');
  assert.equal(log.at(-1).action, 'ACT_64');
  assert.doesNotMatch(log.at(-1).target.url, /secret-64/);
  assert.match(log.at(-1).target.url, /token=%5Bredacted%5D/);
});

test('full-control mode satisfies read, tab-control, and full-control guards while stricter modes reject assertFullControlAllowed', async () => {
  let currentMode = 'full-control';
  const guard = createPermissionsGuard({
    getSettings: async () => ({
      accessMode: currentMode,
      originPolicy: { mode: 'denylist', protectedOrigins: [], allowedOrigins: [] },
    }),
  });

  await assert.doesNotReject(() => guard.assertReadAllowed());
  await assert.doesNotReject(() => guard.assertControlAllowed());
  await assert.doesNotReject(() => guard.assertFullControlAllowed());

  for (const mode of ['tab-control', 'read-only']) {
    currentMode = mode;
    await assert.rejects(
      () => guard.assertFullControlAllowed(),
      (err) => err.errorCode === 'FULL_CONTROL_MODE_REQUIRED',
    );
  }

  currentMode = 'off';
  await assert.rejects(
    () => guard.assertFullControlAllowed(),
    (err) => err.errorCode === 'ACCESS_DISABLED',
  );
});
