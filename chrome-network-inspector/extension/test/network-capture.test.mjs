import assert from 'node:assert/strict';
import { test } from 'node:test';

function listenerSlot() {
  const callbacks = [];
  return {
    callbacks,
    addListener(callback) { callbacks.push(callback); },
  };
}

const debuggerEvents = listenerSlot();
const debuggerDetach = listenerSlot();
const alarmEvents = listenerSlot();
const tabRemoved = listenerSlot();
const tabUpdated = listenerSlot();
const createdAlarms = [];
let currentTab = { id: 42, title: 'Test', url: 'https://example.com/start' };

globalThis.chrome = {
  debugger: {
    onEvent: debuggerEvents,
    onDetach: debuggerDetach,
    attach: async () => {},
    detach: async () => {},
    sendCommand: async () => ({}),
  },
  alarms: {
    onAlarm: alarmEvents,
    clear: async () => true,
    create: async (name, options) => { createdAlarms.push({ name, options }); },
  },
  tabs: {
    onRemoved: tabRemoved,
    onUpdated: tabUpdated,
    get: async (tabId) => ({ ...currentTab, id: tabId }),
  },
  storage: {
    local: {
      get: async () => ({ agentTextAccessEnabled: true }),
    },
  },
};

const {
  networkCaptureStatus,
  listNetworkRequests,
  sanitizeBodyView,
  sanitizeHeaders,
  startNetworkCapture,
  stopNetworkCapture,
  _getDefaultCaptureManager,
} = await import('../network-capture.js');

test('structured bodies are redacted without exposing secret fields', () => {
  const result = sanitizeBodyView(
    JSON.stringify({ username: 'alice', access_token: 'secret-value', nested: { password: 'pw' } }),
    'application/json',
    false,
  );
  assert.equal(result.omittedReason, undefined);
  assert.doesNotMatch(result.text, /secret-value|"pw"/);
  assert.match(result.text, /\[redacted\]/);
  assert.match(result.text, /alice/);
});

test('unsupported and malformed bodies fail closed by default', () => {
  const malformed = sanitizeBodyView('{"access_token":"secret"', 'application/json', false);
  assert.equal(malformed.text, '');
  assert.equal(malformed.omittedReason, 'unparseable-structured-body');

  const multipart = sanitizeBodyView(
    '--boundary\r\nContent-Disposition: form-data; name="password"\r\n\r\nsecret\r\n--boundary--',
    'multipart/form-data; boundary=boundary',
    false,
  );
  assert.equal(multipart.text, '');
  assert.match(multipart.omittedReason, /^unsupported-redaction-format:/);

  const plainText = sanitizeBodyView('token=secret', 'text/plain', false);
  assert.equal(plainText.text, '');
  assert.equal(plainText.omittedReason, 'unsupported-redaction-format:text');
});

test('URL-valued headers redact sensitive query parameters', () => {
  const sanitized = sanitizeHeaders({
    Referer: 'https://example.com/page?access_token=secret&view=full#fragment',
    Location: '/callback?code=secret&state=ok',
    'Content-Type': 'application/json',
  }, false);
  assert.doesNotMatch(sanitized.Referer, /secret|fragment/);
  assert.doesNotMatch(sanitized.Location, /secret/);
  assert.match(sanitized.Referer, /access_token=%5Bredacted%5D/);
  assert.match(sanitized.Location, /code=%5Bredacted%5D/);
  assert.equal(sanitized['Content-Type'], 'application/json');
});

test('sensitive mode returns the original body only when explicitly enabled', () => {
  const original = 'token=secret';
  assert.deepEqual(sanitizeBodyView(original, 'text/plain', true), { text: original });
});

test('capture has an absolute TTL and stops on cross-origin navigation', async () => {
  createdAlarms.length = 0;
  currentTab = { id: 42, title: 'Test', url: 'https://example.com/start' };
  const started = await startNetworkCapture(
    { id: 42, title: 'Test', url: 'https://example.com/start' },
    { captureTtlMs: 60_000 },
  );
  assert.equal(started.active, true);
  assert.equal(started.ttlMs, 60_000);
  assert.match(started.expiresAt, /^\d{4}-/);
  assert.equal(createdAlarms.at(-1)?.name, 'agentNetworkCaptureExpiry');

  tabUpdated.callbacks[0](42, { url: 'https://example.com/next' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(networkCaptureStatus().active, true);

  tabUpdated.callbacks[0](42, { url: 'https://other.example/path' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(networkCaptureStatus().active, false);
  assert.equal(networkCaptureStatus().detachReason, 'cross-origin-navigation');
  await stopNetworkCapture();
});

test('capture ownership prevents another pi client from replacing or reading an active capture', async () => {
  currentTab = { id: 42, title: 'Test', url: 'https://example.com/start' };
  await startNetworkCapture(currentTab, { captureTtlMs: 60_000, ownerClientId: 'pi-session-a' });
  assert.equal(networkCaptureStatus('pi-session-a').ownedByCurrentClient, true);
  assert.equal(networkCaptureStatus('pi-session-b').ownedByCurrentClient, false);
  assert.equal(networkCaptureStatus('pi-session-b').captureId, null);
  assert.equal(networkCaptureStatus('pi-session-b').requestCount, 0);
  assert.throws(() => listNetworkRequests({}, 'pi-session-b'), /NETWORK_CAPTURE_OWNED/);
  await assert.rejects(
    startNetworkCapture(currentTab, { captureTtlMs: 60_000, ownerClientId: 'pi-session-b' }),
    /NETWORK_CAPTURE_OWNED/,
  );
  await assert.rejects(stopNetworkCapture('manual', 'pi-session-b'), /NETWORK_CAPTURE_OWNED/);
  await stopNetworkCapture('manual', 'pi-session-a');

  await startNetworkCapture(currentTab, { captureTtlMs: 60_000, ownerClientId: 'pi-session-b' });
  assert.equal(networkCaptureStatus('pi-session-b').ownedByCurrentClient, true);
  await stopNetworkCapture('manual', 'pi-session-b');
});

test('navigation during deferred debugger attach cancels capture startup', async () => {
  currentTab = { id: 42, title: 'Test', url: 'https://example.com/start' };
  let releaseAttach;
  const originalAttach = chrome.debugger.attach;
  chrome.debugger.attach = () => new Promise((resolve) => { releaseAttach = resolve; });

  const starting = startNetworkCapture(currentTab, { captureTtlMs: 60_000 });
  tabUpdated.callbacks[0](42, { url: 'https://other.example/path' });
  releaseAttach();
  await assert.rejects(starting, /cross-origin-navigation|CAPTURE_TARGET_CHANGED/);
  assert.equal(networkCaptureStatus().active, false);
  assert.equal(networkCaptureStatus().detachReason, 'cross-origin-navigation');

  chrome.debugger.attach = originalAttach;
});

test('two pi sessions can concurrently capture two different tabs in isolation', async () => {
  const tabsById = new Map([
    [101, { id: 101, title: 'App A', url: 'https://app-a.example/home' }],
    [202, { id: 202, title: 'App B', url: 'https://app-b.example/home' }],
  ]);
  const originalGet = chrome.tabs.get;
  chrome.tabs.get = async (tabId) => tabsById.get(tabId);

  try {
    createdAlarms.length = 0;
    const statusA = await startNetworkCapture(tabsById.get(101), {
      captureTtlMs: 120_000,
      ownerClientId: 'pi-session-a',
    });
    const statusB = await startNetworkCapture(tabsById.get(202), {
      captureTtlMs: 60_000,
      ownerClientId: 'pi-session-b',
    });

    assert.equal(statusA.active, true);
    assert.equal(statusA.tabId, 101);
    assert.equal(statusB.active, true);
    assert.equal(statusB.tabId, 202);
    assert.equal(createdAlarms.at(-1)?.name, 'agentNetworkCaptureExpiry');

    // Emit distinct CDP requests for each tab.
    debuggerEvents.callbacks[0]({ tabId: 101 }, 'Network.requestWillBeSent', {
      requestId: 'cdp-a-1',
      request: { url: 'https://app-a.example/api/items', method: 'GET', headers: {} },
    });
    debuggerEvents.callbacks[0]({ tabId: 202 }, 'Network.requestWillBeSent', {
      requestId: 'cdp-b-1',
      request: { url: 'https://app-b.example/api/orders', method: 'POST', headers: {} },
    });

    const listA = listNetworkRequests({}, 'pi-session-a', 101);
    const listB = listNetworkRequests({}, 'pi-session-b', 202);
    assert.equal(listA.requests.length, 1);
    assert.equal(listA.requests[0].url, 'https://app-a.example/api/items');
    assert.equal(listB.requests.length, 1);
    assert.equal(listB.requests[0].url, 'https://app-b.example/api/orders');

    // Cross-session access to the other tab is rejected.
    assert.throws(() => listNetworkRequests({}, 'pi-session-a', 202), /NETWORK_CAPTURE_OWNED/);
    assert.throws(() => listNetworkRequests({}, 'pi-session-b', 101), /NETWORK_CAPTURE_OWNED/);

    // Stopping session A leaves session B running.
    await stopNetworkCapture('manual', 'pi-session-a', 101);
    assert.equal(networkCaptureStatus('pi-session-a', 101).active, false);
    assert.equal(networkCaptureStatus('pi-session-b', 202).active, true);

    await stopNetworkCapture('manual', 'pi-session-b', 202);
    assert.equal(networkCaptureStatus('pi-session-b', 202).active, false);
  } finally {
    chrome.tabs.get = originalGet;
  }
});

test('pendingRequestExtras and pendingResponseExtras are bounded and cleaned up on completion and stop', async () => {
  const tab = { id: 303, title: 'Leak Test', url: 'https://leak.example/' };
  const originalGet = chrome.tabs.get;
  chrome.tabs.get = async () => tab;

  try {
    await startNetworkCapture(tab, { captureTtlMs: 60_000, ownerClientId: 'pi-leak' });
    const manager = _getDefaultCaptureManager();
    const session = manager.getSessionByTabId(303);
    assert.ok(session);

    // Flood orphaned extraInfo events beyond the 500 cap.
    for (let i = 0; i < 620; i += 1) {
      debuggerEvents.callbacks[0]({ tabId: 303 }, 'Network.requestWillBeSentExtraInfo', {
        requestId: `orphan-req-${i}`,
        headers: { 'x-test': String(i) },
      });
      debuggerEvents.callbacks[0]({ tabId: 303 }, 'Network.responseReceivedExtraInfo', {
        requestId: `orphan-res-${i}`,
        headers: { 'x-res': String(i) },
      });
    }

    assert.ok(session.pendingRequestExtras.size <= 500);
    assert.ok(session.pendingResponseExtras.size <= 500);

    // Specific pending extra is cleaned up on loadingFinished / loadingFailed.
    debuggerEvents.callbacks[0]({ tabId: 303 }, 'Network.requestWillBeSentExtraInfo', {
      requestId: 'fin-1',
      headers: {},
    });
    debuggerEvents.callbacks[0]({ tabId: 303 }, 'Network.responseReceivedExtraInfo', {
      requestId: 'fail-1',
      headers: {},
    });
    assert.equal(session.pendingRequestExtras.has('fin-1'), true);
    assert.equal(session.pendingResponseExtras.has('fail-1'), true);

    debuggerEvents.callbacks[0]({ tabId: 303 }, 'Network.loadingFinished', { requestId: 'fin-1' });
    debuggerEvents.callbacks[0]({ tabId: 303 }, 'Network.loadingFailed', { requestId: 'fail-1' });
    assert.equal(session.pendingRequestExtras.has('fin-1'), false);
    assert.equal(session.pendingResponseExtras.has('fail-1'), false);

    // Stopping capture clears all remaining pending extras.
    await stopNetworkCapture('manual', 'pi-leak', 303);
    assert.equal(session.pendingRequestExtras.size, 0);
    assert.equal(session.pendingResponseExtras.size, 0);
  } finally {
    chrome.tabs.get = originalGet;
  }
});

test('setOnStateChange notifies badge listener on start and asynchronous debugger detach', async () => {
  const tab = { id: 404, title: 'Badge Notify', url: 'https://notify.example/' };
  const originalGet = chrome.tabs.get;
  chrome.tabs.get = async () => tab;
  const manager = _getDefaultCaptureManager();
  let notifications = 0;
  manager.setOnStateChange(() => { notifications += 1; });

  try {
    await startNetworkCapture(tab, { captureTtlMs: 60_000, ownerClientId: 'pi-notify' });
    assert.equal(notifications, 1);

    debuggerDetach.callbacks[0]({ tabId: 404 }, 'canceled_by_user');
    assert.equal(notifications, 2);
    assert.equal(networkCaptureStatus('pi-notify', 404).active, false);
  } finally {
    manager.setOnStateChange(null);
    chrome.tabs.get = originalGet;
  }
});
