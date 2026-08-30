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
