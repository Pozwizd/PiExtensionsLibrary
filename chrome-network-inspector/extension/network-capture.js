const DEBUGGER_PROTOCOL_VERSION = '1.3';
const DEFAULT_MAX_REQUESTS = 500;
const MAX_REQUESTS_LIMIT = 2000;
const DEFAULT_MAX_BODY_BYTES = 512 * 1024;
const MAX_BODY_BYTES_LIMIT = 2 * 1024 * 1024;
const MAX_STREAM_ITEMS = 300;
const MAX_STREAM_BYTES = 512 * 1024;
const DEFAULT_CAPTURE_TTL_MS = 10 * 60 * 1000;
const MIN_CAPTURE_TTL_MS = 60 * 1000;
const MAX_CAPTURE_TTL_MS = 60 * 60 * 1000;
const CAPTURE_EXPIRY_ALARM = 'agentNetworkCaptureExpiry';
const ACCESS_STORAGE_KEY = 'agentTextAccessEnabled';

const SENSITIVE_NAME_RE = /(^|[-_])(authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|token|secret|credential|password|passwd|session|jwt|csrf|xsrf|signature)([-_]|$)/i;
const SENSITIVE_QUERY_RE = /token|secret|credential|authorization|api[-_]?key|access[-_]?key|signature|session|jwt|auth|code|password/i;

let capture = null;
let captureStartPromise = null;
let sequence = 0;

function nowIso() {
  return new Date().toISOString();
}

function originOf(value) {
  try {
    return new URL(String(value || '')).origin;
  } catch {
    return '';
  }
}

function clampInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  return Number.isInteger(number) ? Math.min(maximum, Math.max(minimum, number)) : fallback;
}

function byteLength(value) {
  return new TextEncoder().encode(String(value || '')).length;
}

function truncateUtf8(value, maxBytes) {
  const text = String(value || '');
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return { text, bytes: bytes.length, truncated: false };
  const prefix = new TextDecoder().decode(bytes.subarray(0, maxBytes));
  return { text: prefix, bytes: maxBytes, truncated: true };
}

function sanitizeUrl(value, includeSensitive = false) {
  if (includeSensitive) return String(value || '');
  try {
    const url = new URL(String(value || ''));
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) url.searchParams.set(key, '[redacted]');
    }
    return url.toString();
  } catch {
    return String(value || '');
  }
}

function normalizeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [String(name), typeof value === 'string' ? value : String(value ?? '')])
  );
}

function sanitizeUrlHeader(value) {
  const original = String(value || '');
  try {
    const absolute = /^[a-z][a-z\d+.-]*:/i.test(original);
    const url = new URL(original, 'https://redaction.invalid');
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) url.searchParams.set(key, '[redacted]');
    }
    return absolute ? url.toString() : `${url.pathname}${url.search}`;
  } catch {
    return '[redacted-url]';
  }
}

export function sanitizeHeaders(headers, includeSensitive) {
  const normalized = normalizeHeaders(headers);
  if (includeSensitive) return normalized;
  const urlHeaders = new Set(['referer', 'referrer', 'location', 'content-location']);
  return Object.fromEntries(
    Object.entries(normalized).map(([name, value]) => {
      if (SENSITIVE_NAME_RE.test(name)) return [name, '[redacted]'];
      if (urlHeaders.has(name.toLowerCase())) return [name, sanitizeUrlHeader(value)];
      return [name, value];
    })
  );
}

function headerValue(headers, wantedName) {
  const wanted = wantedName.toLowerCase();
  const entry = Object.entries(headers || {}).find(([name]) => name.toLowerCase() === wanted);
  return entry ? String(entry[1] || '') : '';
}

function inferFormat(contentType, body, url = '') {
  const type = String(contentType || '').toLowerCase();
  const sample = String(body || '').trimStart();
  if (type.includes('text/event-stream')) return 'server-sent-events';
  if (type.includes('application/graphql') || /\/graphql(?:\?|$)/i.test(url)) return 'graphql';
  if (type.includes('json') || /^[\[{]/.test(sample)) return 'json';
  if (type.includes('x-www-form-urlencoded')) return 'form-urlencoded';
  if (type.includes('multipart/form-data')) return 'multipart-form-data';
  if (type.includes('protobuf') || type.includes('application/grpc')) return 'protobuf/binary';
  if (type.includes('xml') || /^<\?xml|^<[a-z][\s>]/i.test(sample)) return 'xml';
  if (type.startsWith('text/')) return 'text';
  if (type.includes('javascript')) return 'javascript';
  if (type.includes('octet-stream') || type.startsWith('image/') || type.startsWith('audio/') || type.startsWith('video/')) return 'binary';
  return sample ? 'text/unknown' : 'none';
}

function sanitizeStructuredValue(value, depth = 0) {
  if (depth > 20) return '[depth limit]';
  if (Array.isArray(value)) return value.map((item) => sanitizeStructuredValue(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = SENSITIVE_QUERY_RE.test(key) ? '[redacted]' : sanitizeStructuredValue(item, depth + 1);
  }
  return result;
}

export function sanitizeBodyView(body, contentType, includeSensitive) {
  const text = typeof body === 'string' ? body : '';
  if (!text || includeSensitive) return { text };
  const format = inferFormat(contentType, text);
  if (format === 'json' || format === 'graphql') {
    try {
      return { text: JSON.stringify(sanitizeStructuredValue(JSON.parse(text)), null, 2) };
    } catch {
      return { text: '', omittedReason: 'unparseable-structured-body' };
    }
  }
  if (format === 'form-urlencoded') {
    try {
      const params = new URLSearchParams(text);
      for (const key of [...params.keys()]) {
        if (SENSITIVE_QUERY_RE.test(key)) params.set(key, '[redacted]');
      }
      return { text: params.toString() };
    } catch {
      return { text: '', omittedReason: 'unparseable-form-body' };
    }
  }
  return { text: '', omittedReason: `unsupported-redaction-format:${format}` };
}

function cookieView(item, includeSensitive) {
  const cookie = item?.cookie && typeof item.cookie === 'object' ? item.cookie : item || {};
  return {
    name: cookie.name || '',
    value: includeSensitive ? cookie.value || '' : '[redacted]',
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.expires,
    size: cookie.size,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    priority: cookie.priority,
    sameParty: cookie.sameParty,
    sourceScheme: cookie.sourceScheme,
    sourcePort: cookie.sourcePort,
    partitionKey: cookie.partitionKey,
    partitionKeyOpaque: cookie.partitionKeyOpaque,
    blockedReasons: Array.isArray(item?.blockedReasons) ? item.blockedReasons : [],
    exemptionReason: item?.exemptionReason
  };
}

function responseCookieView(item, includeSensitive) {
  const cookie = item?.cookie && typeof item.cookie === 'object' ? item.cookie : {};
  return {
    name: cookie.name || '',
    value: includeSensitive ? cookie.value || '' : '[redacted]',
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.expires,
    size: cookie.size,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    priority: cookie.priority,
    partitionKey: cookie.partitionKey,
    blockedReasons: Array.isArray(item?.blockedReasons) ? item.blockedReasons : [],
    blockedLine: includeSensitive ? item?.cookieLine : item?.cookieLine ? '[redacted]' : undefined
  };
}

function createRecord(params, kind = 'http') {
  sequence += 1;
  const request = params?.request || {};
  const record = {
    id: `req-${sequence}`,
    cdpRequestId: String(params?.requestId || ''),
    sequence,
    kind,
    state: 'pending',
    startedAt: params?.wallTime ? new Date(params.wallTime * 1000).toISOString() : nowIso(),
    timestamp: Number(params?.timestamp || 0),
    frameId: params?.frameId,
    loaderId: params?.loaderId,
    documentURL: params?.documentURL,
    resourceType: params?.type || (kind === 'websocket' ? 'WebSocket' : 'Other'),
    hasUserGesture: params?.hasUserGesture === true,
    initiator: params?.initiator,
    request: {
      url: request.url || params?.url || '',
      method: request.method || (kind === 'websocket' ? 'GET' : ''),
      headers: normalizeHeaders(request.headers),
      hasPostData: request.hasPostData === true || typeof request.postData === 'string',
      postData: typeof request.postData === 'string' ? request.postData : '',
      postDataBytes: typeof request.postData === 'string' ? byteLength(request.postData) : 0,
      postDataTruncated: false,
      mixedContentType: request.mixedContentType,
      initialPriority: request.initialPriority,
      referrerPolicy: request.referrerPolicy
    },
    requestExtraInfos: [],
    requestBodyState: typeof request.postData === 'string' ? 'ready' : request.hasPostData === true ? 'pending' : 'none',
    requestBodyPromise: null,
    response: null,
    responseExtraInfos: [],
    responseBody: null,
    responseBodyState: 'not-requested',
    responseBodyPromise: null,
    streamItems: [],
    streamBytes: 0,
    streamTruncated: false,
    redirect: null,
    error: null,
    finishedAt: null,
    encodedDataLength: 0
  };
  applyBodyLimit(record.request, 'postData');
  return record;
}

function applyBodyLimit(target, property, maxBodyBytes = capture?.maxBodyBytes) {
  if (!maxBodyBytes || typeof target?.[property] !== 'string') return;
  const limited = truncateUtf8(target[property], maxBodyBytes);
  target[property] = limited.text;
  target[`${property}Bytes`] = limited.bytes;
  target[`${property}Truncated`] = limited.truncated;
}

function pruneRecords() {
  if (!capture) return;
  while (capture.records.length > capture.maxRequests) {
    const index = capture.records.findIndex((record) => record.state !== 'pending');
    const removed = capture.records.splice(index >= 0 ? index : 0, 1)[0];
    if (capture.currentByCdpId.get(removed.cdpRequestId) === removed) {
      capture.currentByCdpId.delete(removed.cdpRequestId);
    }
    capture.droppedRequests += 1;
  }
}

function addRecord(record) {
  if (!capture) return;
  capture.records.push(record);
  capture.currentByCdpId.set(record.cdpRequestId, record);
  const pendingRequest = capture.pendingRequestExtras.get(record.cdpRequestId) || [];
  const pendingResponse = capture.pendingResponseExtras.get(record.cdpRequestId) || [];
  record.requestExtraInfos.push(...pendingRequest);
  record.responseExtraInfos.push(...pendingResponse);
  capture.pendingRequestExtras.delete(record.cdpRequestId);
  capture.pendingResponseExtras.delete(record.cdpRequestId);
  pruneRecords();
}

function currentRecord(requestId) {
  return capture?.currentByCdpId.get(String(requestId || '')) || null;
}

function appendStreamItem(record, item) {
  if (!record) return;
  const payload = String(item.data ?? item.payloadData ?? '');
  const bytes = byteLength(payload);
  if (record.streamItems.length >= MAX_STREAM_ITEMS || record.streamBytes + bytes > MAX_STREAM_BYTES) {
    record.streamTruncated = true;
    return;
  }
  record.streamItems.push({ ...item, data: item.data !== undefined ? payload : undefined, payloadData: item.payloadData !== undefined ? payload : undefined });
  record.streamBytes += bytes;
}

async function fetchRequestPostData(record) {
  const owner = capture;
  if (!record?.request?.hasPostData) {
    if (record) record.requestBodyState = 'none';
    return;
  }
  if (record.request.postData) {
    record.requestBodyState = 'ready';
    return;
  }
  if (!owner?.active) {
    record.requestBodyState = 'unavailable';
    return;
  }
  record.requestBodyState = 'pending';
  try {
    const result = await chrome.debugger.sendCommand(owner.debuggee, 'Network.getRequestPostData', {
      requestId: record.cdpRequestId
    });
    if (typeof result?.postData === 'string') {
      record.request.postData = result.postData;
      applyBodyLimit(record.request, 'postData', owner.maxBodyBytes);
    }
    record.requestBodyState = 'ready';
  } catch (error) {
    record.request.postDataError = error?.message || String(error);
    record.requestBodyState = 'failed';
  }
}

function isTextualResponse(record) {
  const mime = record?.response?.mimeType || headerValue(record?.response?.headers, 'content-type');
  return inferFormat(mime, '', record?.request?.url) !== 'binary';
}

function decodeBase64Utf8(value) {
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function fetchResponseBody(record) {
  const owner = capture;
  if (!record) return;
  if (!isTextualResponse(record)) {
    record.responseBodyState = 'binary-omitted';
    return;
  }
  if (!owner?.active) {
    record.responseBodyState = 'unavailable';
    return;
  }
  record.responseBodyState = 'pending';
  try {
    const result = await chrome.debugger.sendCommand(owner.debuggee, 'Network.getResponseBody', {
      requestId: record.cdpRequestId
    });
    let body = typeof result?.body === 'string' ? result.body : '';
    if (result?.base64Encoded && body) body = decodeBase64Utf8(body);
    const limited = truncateUtf8(body, owner.maxBodyBytes);
    record.responseBody = {
      text: limited.text,
      bytes: limited.bytes,
      truncated: limited.truncated,
      base64EncodedByCdp: result?.base64Encoded === true
    };
    record.responseBodyState = 'ready';
  } catch (error) {
    record.responseBody = { text: '', bytes: 0, truncated: false, error: error?.message || String(error) };
    record.responseBodyState = 'failed';
  }
}

function markRedirect(record, response) {
  if (!record) return;
  record.response = response || null;
  record.redirect = { toBeFollowed: true };
  record.state = 'redirected';
  record.finishedAt = nowIso();
}

function handleDebuggerEvent(source, method, params) {
  if (!capture?.active || source.tabId !== capture.tabId) return;

  if (method === 'Network.requestWillBeSent') {
    const previous = currentRecord(params.requestId);
    if (params.redirectResponse && previous) markRedirect(previous, params.redirectResponse);
    const record = createRecord(params);
    addRecord(record);
    record.requestBodyPromise = fetchRequestPostData(record);
    return;
  }

  if (method === 'Network.requestWillBeSentExtraInfo') {
    const record = currentRecord(params.requestId);
    if (record) record.requestExtraInfos.push(params);
    else capture.pendingRequestExtras.set(String(params.requestId), [...(capture.pendingRequestExtras.get(String(params.requestId)) || []), params]);
    return;
  }

  if (method === 'Network.responseReceived') {
    const record = currentRecord(params.requestId);
    if (record) {
      record.response = params.response || null;
      record.resourceType = params.type || record.resourceType;
      record.state = 'response-received';
    }
    return;
  }

  if (method === 'Network.responseReceivedExtraInfo') {
    const record = currentRecord(params.requestId);
    if (record) record.responseExtraInfos.push(params);
    else capture.pendingResponseExtras.set(String(params.requestId), [...(capture.pendingResponseExtras.get(String(params.requestId)) || []), params]);
    return;
  }

  if (method === 'Network.dataReceived') {
    const record = currentRecord(params.requestId);
    if (record) record.encodedDataLength += Number(params.encodedDataLength || params.dataLength || 0);
    return;
  }

  if (method === 'Network.loadingFinished') {
    const record = currentRecord(params.requestId);
    if (record) {
      record.state = 'finished';
      record.finishedAt = nowIso();
      record.encodedDataLength = Number(params.encodedDataLength || record.encodedDataLength || 0);
      record.responseBodyPromise = fetchResponseBody(record);
    }
    return;
  }

  if (method === 'Network.loadingFailed') {
    const record = currentRecord(params.requestId);
    if (record) {
      record.state = params.canceled ? 'cancelled' : 'failed';
      record.finishedAt = nowIso();
      record.error = {
        errorText: params.errorText,
        blockedReason: params.blockedReason,
        corsErrorStatus: params.corsErrorStatus,
        canceled: params.canceled === true
      };
    }
    return;
  }

  if (method === 'Network.eventSourceMessageReceived') {
    appendStreamItem(currentRecord(params.requestId), {
      direction: 'received',
      kind: 'sse-event',
      timestamp: params.timestamp,
      eventName: params.eventName,
      eventId: params.eventId,
      data: params.data
    });
    return;
  }

  if (method === 'Network.webSocketCreated') {
    if (!currentRecord(params.requestId)) addRecord(createRecord(params, 'websocket'));
    return;
  }

  if (method === 'Network.webSocketWillSendHandshakeRequest') {
    const record = currentRecord(params.requestId);
    if (record) {
      record.request.headers = normalizeHeaders(params.request?.headers);
      record.request.webSocketHeadersText = params.request?.headersText;
    }
    return;
  }

  if (method === 'Network.webSocketHandshakeResponseReceived') {
    const record = currentRecord(params.requestId);
    if (record) {
      record.response = params.response || null;
      record.state = 'websocket-open';
    }
    return;
  }

  if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
    appendStreamItem(currentRecord(params.requestId), {
      direction: method.endsWith('Sent') ? 'sent' : 'received',
      kind: 'websocket-frame',
      timestamp: params.timestamp,
      opcode: params.response?.opcode,
      mask: params.response?.mask,
      payloadData: params.response?.payloadData
    });
    return;
  }

  if (method === 'Network.webSocketFrameError') {
    const record = currentRecord(params.requestId);
    appendStreamItem(record, { direction: 'received', kind: 'websocket-error', timestamp: params.timestamp, data: params.errorMessage });
    return;
  }

  if (method === 'Network.webSocketClosed') {
    const record = currentRecord(params.requestId);
    if (record) {
      record.state = 'websocket-closed';
      record.finishedAt = nowIso();
    }
  }
}

chrome.debugger.onEvent.addListener(handleDebuggerEvent);
chrome.debugger.onDetach.addListener((source, reason) => {
  if (!capture || source.tabId !== capture.tabId) return;
  capture.active = false;
  capture.starting = false;
  capture.attached = false;
  capture.stoppedAt = capture.stoppedAt || nowIso();
  capture.detachReason = capture.detachReason || reason || 'detached';
  chrome.alarms.clear(CAPTURE_EXPIRY_ALARM).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== CAPTURE_EXPIRY_ALARM || !capture?.active) return;
  stopNetworkCapture('ttl-expired').catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if ((!capture?.active && !capture?.starting) || tabId !== capture?.tabId) return;
  stopNetworkCapture('tab-closed').catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if ((!capture?.active && !capture?.starting) || tabId !== capture?.tabId || typeof changeInfo.url !== 'string') return;
  const nextOrigin = originOf(changeInfo.url);
  if (nextOrigin && capture.origin && nextOrigin !== capture.origin) {
    stopNetworkCapture('cross-origin-navigation').catch(() => {});
  }
});

async function assertCaptureCanStart(session) {
  if (capture !== session || session.cancelled) throw new Error(session.detachReason || 'CAPTURE_START_CANCELLED');

  const [currentTab, access] = await Promise.all([
    chrome.tabs.get(session.tabId).catch(() => null),
    chrome.storage.local.get(ACCESS_STORAGE_KEY).catch(() => ({}))
  ]);
  if (access[ACCESS_STORAGE_KEY] !== true) {
    session.detachReason = 'access-disabled-during-start';
    throw new Error('ACCESS_DISABLED');
  }
  if (!currentTab?.id) {
    session.detachReason = 'tab-unavailable-during-start';
    throw new Error('TAB_NOT_FOUND');
  }
  if (originOf(currentTab.url) !== session.origin) {
    session.detachReason = 'cross-origin-navigation';
    throw new Error('CAPTURE_TARGET_CHANGED');
  }
}

async function startNetworkCaptureInternal(tab, options) {
  const debuggee = { tabId: tab.id };
  sequence = 0;
  const session = {
    id: crypto.randomUUID(),
    active: false,
    starting: true,
    attached: false,
    cancelled: false,
    tabId: tab.id,
    debuggee,
    tabTitle: tab.title || '',
    tabUrl: tab.url || '',
    origin: originOf(tab.url),
    startedAt: nowIso(),
    stoppedAt: null,
    detachReason: null,
    maxRequests: clampInteger(options.maxRequests, DEFAULT_MAX_REQUESTS, 10, MAX_REQUESTS_LIMIT),
    maxBodyBytes: clampInteger(options.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, 16 * 1024, MAX_BODY_BYTES_LIMIT),
    ttlMs: clampInteger(options.captureTtlMs, DEFAULT_CAPTURE_TTL_MS, MIN_CAPTURE_TTL_MS, MAX_CAPTURE_TTL_MS),
    records: [],
    currentByCdpId: new Map(),
    pendingRequestExtras: new Map(),
    pendingResponseExtras: new Map(),
    droppedRequests: 0,
    ownerClientId: typeof options.ownerClientId === 'string' ? options.ownerClientId : ''
  };
  capture = session;

  try {
    await chrome.debugger.attach(debuggee, DEBUGGER_PROTOCOL_VERSION);
    session.attached = true;
  } catch (error) {
    session.starting = false;
    session.stoppedAt = nowIso();
    session.detachReason = 'attach-failed';
    const message = error?.message || String(error);
    if (/another debugger|already attached|cannot attach/i.test(message)) throw new Error(`DEBUGGER_ATTACH_FAILED:${message}`);
    throw error;
  }

  try {
    await assertCaptureCanStart(session);
    await chrome.debugger.sendCommand(debuggee, 'Network.enable', {
      maxTotalBufferSize: 50 * 1024 * 1024,
      maxResourceBufferSize: session.maxBodyBytes * 2,
      maxPostDataSize: session.maxBodyBytes
    });
    await chrome.debugger.sendCommand(debuggee, 'Network.setCacheDisabled', { cacheDisabled: false });
    await assertCaptureCanStart(session);
  } catch (error) {
    session.active = false;
    session.starting = false;
    session.stoppedAt = session.stoppedAt || nowIso();
    session.detachReason = session.detachReason || 'setup-failed';
    if (session.attached) await chrome.debugger.detach(debuggee).catch(() => {});
    session.attached = false;
    const message = error?.message || String(error);
    if (session.cancelled) throw new Error(session.detachReason || 'CAPTURE_START_CANCELLED');
    if (['ACCESS_DISABLED', 'TAB_NOT_FOUND', 'CAPTURE_TARGET_CHANGED', 'CAPTURE_START_CANCELLED', 'cross-origin-navigation', 'tab-closed'].includes(message)) {
      throw new Error(message);
    }
    throw new Error(`NETWORK_CAPTURE_SETUP_FAILED:${message}`);
  }

  if (capture !== session || session.cancelled) throw new Error(session.detachReason || 'CAPTURE_START_CANCELLED');
  session.active = true;
  session.starting = false;
  session.expiresAt = new Date(Date.now() + session.ttlMs).toISOString();
  await chrome.alarms.create(CAPTURE_EXPIRY_ALARM, { when: Date.now() + session.ttlMs });
  if (capture !== session || !session.active || session.cancelled) {
    await chrome.alarms.clear(CAPTURE_EXPIRY_ALARM).catch(() => {});
    throw new Error(session.detachReason || 'CAPTURE_START_CANCELLED');
  }
  return networkCaptureStatus(options.ownerClientId);
}

function assertCaptureOwner(ownerClientId) {
  const requestedOwner = typeof ownerClientId === 'string' ? ownerClientId.trim() : '';
  if (requestedOwner && capture?.ownerClientId && capture.ownerClientId !== requestedOwner) {
    throw new Error('NETWORK_CAPTURE_OWNED');
  }
}

export async function startNetworkCapture(tab, options = {}) {
  if (!tab?.id) throw new Error('NO_ACTIVE_TAB');
  if (capture?.active || capture?.starting) {
    assertCaptureOwner(options.ownerClientId);
    await stopNetworkCapture('replaced', options.ownerClientId);
  }
  if (captureStartPromise) await captureStartPromise.catch(() => {});

  const promise = startNetworkCaptureInternal(tab, options);
  captureStartPromise = promise;
  try {
    return await promise;
  } finally {
    if (captureStartPromise === promise) captureStartPromise = null;
  }
}

export async function stopNetworkCapture(reason = 'manual', ownerClientId) {
  if (!capture) return networkCaptureStatus(ownerClientId);
  assertCaptureOwner(ownerClientId);
  const session = capture;
  if (session.active || session.starting || session.attached) {
    session.cancelled = true;
    session.active = false;
    session.starting = false;
    session.stoppedAt = session.stoppedAt || nowIso();
    session.detachReason = reason;
    await chrome.alarms.clear(CAPTURE_EXPIRY_ALARM).catch(() => {});
    if (session.attached) {
      try {
        await chrome.debugger.detach(session.debuggee);
      } catch (error) {
        session.detachError = error?.message || String(error);
      }
      session.attached = false;
    }
  }
  return networkCaptureStatus(ownerClientId);
}

export function networkCaptureStatus(ownerClientId) {
  if (!capture) {
    return { captureId: null, active: false, requestCount: 0, droppedRequests: 0, ownedByCurrentClient: false };
  }
  if (ownerClientId && capture.ownerClientId && capture.ownerClientId !== ownerClientId) {
    return {
      captureId: null,
      active: capture.active,
      starting: capture.starting === true,
      expiresAt: capture.expiresAt,
      requestCount: 0,
      droppedRequests: 0,
      owned: true,
      ownedByCurrentClient: false
    };
  }
  return {
    captureId: capture.id,
    active: capture.active,
    starting: capture.starting === true,
    tabId: capture.tabId,
    title: capture.tabTitle,
    url: sanitizeUrl(capture.tabUrl),
    startedAt: capture.startedAt,
    expiresAt: capture.expiresAt,
    ttlMs: capture.ttlMs,
    stoppedAt: capture.stoppedAt,
    detachReason: capture.detachReason,
    detachError: capture.detachError,
    requestCount: capture.records.length,
    droppedRequests: capture.droppedRequests,
    maxRequests: capture.maxRequests,
    maxBodyBytes: capture.maxBodyBytes,
    owned: !!capture.ownerClientId,
    ownedByCurrentClient: !!ownerClientId && capture.ownerClientId === ownerClientId
  };
}

function durationMs(record) {
  if (!record.timestamp || !record.response?.timing) return undefined;
  const finish = Number(record.response.timing.receiveHeadersEnd);
  return Number.isFinite(finish) && finish >= 0 ? Math.round(finish) : undefined;
}

function requestCookieItems(record) {
  return record.requestExtraInfos.flatMap((info) => Array.isArray(info.associatedCookies) ? info.associatedCookies : []);
}

function blockedResponseCookieItems(record) {
  return record.responseExtraInfos.flatMap((info) => Array.isArray(info.blockedCookies) ? info.blockedCookies : []);
}

function recordSummary(record) {
  const requestContentType = headerValue(record.request.headers, 'content-type');
  const responseContentType = headerValue(record.response?.headers, 'content-type') || record.response?.mimeType || '';
  return {
    id: record.id,
    sequence: record.sequence,
    startedAt: record.startedAt,
    state: record.state,
    kind: record.kind,
    method: record.request.method,
    url: sanitizeUrl(record.request.url),
    resourceType: record.resourceType,
    status: record.response?.status,
    statusText: record.response?.statusText,
    protocol: record.response?.protocol,
    requestContentType,
    requestFormat: inferFormat(requestContentType, record.request.postData, record.request.url),
    hasRequestBody: record.request.hasPostData,
    capturedRequestBodyBytes: record.request.postDataBytes,
    requestBodyState: record.requestBodyState,
    responseContentType,
    responseFormat: record.kind === 'websocket' ? 'websocket-frames' : inferFormat(responseContentType, record.responseBody?.text, record.request.url),
    capturedResponseBodyBytes: record.responseBody?.bytes || 0,
    responseBodyState: record.responseBodyState,
    encodedDataLength: record.encodedDataLength || record.response?.encodedDataLength,
    durationMs: durationMs(record),
    requestCookieCount: requestCookieItems(record).length,
    blockedResponseCookieCount: blockedResponseCookieItems(record).length,
    streamItemCount: record.streamItems.length,
    streamTruncated: record.streamTruncated,
    fromDiskCache: record.response?.fromDiskCache === true,
    fromServiceWorker: record.response?.fromServiceWorker === true,
    error: record.error
  };
}

export function listNetworkRequests(options = {}, ownerClientId) {
  if (!capture) return { ...networkCaptureStatus(ownerClientId), requests: [], returnedCount: 0, nextOffset: undefined };
  assertCaptureOwner(ownerClientId);
  const offset = clampInteger(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = clampInteger(options.limit, 100, 1, 500);
  const filter = String(options.urlContains || '').toLowerCase();
  const method = String(options.method || '').toUpperCase();
  const filtered = capture.records.filter((record) => {
    if (filter && !record.request.url.toLowerCase().includes(filter)) return false;
    if (method && record.request.method.toUpperCase() !== method) return false;
    return true;
  });
  const requests = filtered.slice(offset, offset + limit).map(recordSummary);
  return {
    ...networkCaptureStatus(ownerClientId),
    filteredCount: filtered.length,
    offset,
    returnedCount: requests.length,
    nextOffset: offset + requests.length < filtered.length ? offset + requests.length : undefined,
    requests
  };
}

function sanitizeStreamItem(item, includeSensitive) {
  const result = { ...item };
  if (typeof result.data === 'string') {
    const view = sanitizeBodyView(result.data, '', includeSensitive);
    result.data = view.text;
    if (view.omittedReason) result.dataOmittedReason = view.omittedReason;
  }
  if (typeof result.payloadData === 'string') {
    const view = sanitizeBodyView(result.payloadData, '', includeSensitive);
    result.payloadData = view.text;
    if (view.omittedReason) result.payloadDataOmittedReason = view.omittedReason;
  }
  return result;
}

function sanitizeInitiator(initiator, includeSensitive) {
  if (!initiator || typeof initiator !== 'object') return undefined;
  const stackFrames = initiator.stack?.callFrames;
  return {
    type: initiator.type,
    url: sanitizeUrl(initiator.url, includeSensitive),
    lineNumber: initiator.lineNumber,
    columnNumber: initiator.columnNumber,
    requestId: initiator.requestId,
    stack: Array.isArray(stackFrames)
      ? stackFrames.slice(0, 30).map((frame) => ({
          functionName: frame.functionName,
          url: sanitizeUrl(frame.url, includeSensitive),
          lineNumber: frame.lineNumber,
          columnNumber: frame.columnNumber
        }))
      : undefined
  };
}

export async function getNetworkExchange(id, options = {}, ownerClientId) {
  if (!capture) throw new Error('NO_NETWORK_CAPTURE');
  assertCaptureOwner(ownerClientId);
  const record = capture.records.find((item) => item.id === id);
  if (!record) throw new Error('NETWORK_REQUEST_NOT_FOUND');
  const pendingBodies = [record.requestBodyPromise, record.responseBodyPromise].filter(Boolean);
  if (pendingBodies.length) {
    await Promise.race([
      Promise.allSettled(pendingBodies),
      new Promise((resolve) => setTimeout(resolve, 750))
    ]);
  }
  const includeSensitive = options.includeSensitive === true;
  const includeBodies = options.includeBodies !== false;
  const requestContentType = headerValue(record.request.headers, 'content-type');
  const responseHeaders = normalizeHeaders(record.response?.headers);
  const responseContentType = headerValue(responseHeaders, 'content-type') || record.response?.mimeType || '';
  const associatedCookies = requestCookieItems(record).map((item) => cookieView(item, includeSensitive));
  const blockedCookies = blockedResponseCookieItems(record).map((item) => responseCookieView(item, includeSensitive));
  const requestExtraHeaders = Object.assign({}, ...record.requestExtraInfos.map((item) => normalizeHeaders(item.headers)));
  const responseExtraHeaders = Object.assign({}, ...record.responseExtraInfos.map((item) => normalizeHeaders(item.headers)));
  const requestBodyView = includeBodies
    ? sanitizeBodyView(record.request.postData, requestContentType, includeSensitive)
    : { text: undefined };
  const responseBodyView = includeBodies
    ? sanitizeBodyView(record.responseBody?.text, responseContentType, includeSensitive)
    : { text: undefined };

  return {
    capture: networkCaptureStatus(ownerClientId),
    warning: includeSensitive
      ? 'Sensitive mode is enabled: authentication headers, cookie values, URLs, and body fields are returned verbatim.'
      : 'Sensitive header and cookie values plus recognized secret fields are redacted. Set includeSensitive=true only with explicit user authorization.',
    summary: recordSummary(record),
    request: {
      url: sanitizeUrl(record.request.url, includeSensitive),
      method: record.request.method,
      resourceType: record.resourceType,
      headers: sanitizeHeaders({ ...record.request.headers, ...requestExtraHeaders }, includeSensitive),
      cookies: associatedCookies,
      contentType: requestContentType,
      format: inferFormat(requestContentType, record.request.postData, record.request.url),
      hasBody: record.request.hasPostData,
      body: requestBodyView.text,
      bodyOmittedReason: requestBodyView.omittedReason,
      capturedBodyBytes: record.request.postDataBytes,
      bodyTruncated: record.request.postDataTruncated,
      bodyCaptureError: record.request.postDataError,
      bodyState: record.requestBodyState,
      referrerPolicy: record.request.referrerPolicy,
      initialPriority: record.request.initialPriority
    },
    response: record.response ? {
      url: sanitizeUrl(record.response.url || record.request.url, includeSensitive),
      status: record.response.status,
      statusText: record.response.statusText,
      protocol: record.response.protocol,
      headers: sanitizeHeaders({ ...responseHeaders, ...responseExtraHeaders }, includeSensitive),
      blockedCookies,
      mimeType: record.response.mimeType,
      charset: record.response.charset,
      contentType: responseContentType,
      format: record.kind === 'websocket' ? 'websocket-frames' : inferFormat(responseContentType, record.responseBody?.text, record.request.url),
      body: responseBodyView.text,
      bodyOmittedReason: responseBodyView.omittedReason,
      capturedBodyBytes: record.responseBody?.bytes || 0,
      bodyTruncated: record.responseBody?.truncated === true,
      bodyCaptureError: record.responseBody?.error,
      bodyState: record.responseBodyState,
      encodedDataLength: record.encodedDataLength || record.response.encodedDataLength,
      remoteIPAddress: record.response.remoteIPAddress,
      remotePort: record.response.remotePort,
      connectionReused: record.response.connectionReused,
      fromDiskCache: record.response.fromDiskCache,
      fromServiceWorker: record.response.fromServiceWorker,
      securityState: record.response.securityState,
      securityDetails: record.response.securityDetails,
      timing: record.response.timing
    } : null,
    streaming: {
      format: record.kind === 'websocket' ? 'websocket-frames' : record.streamItems.some((item) => item.kind === 'sse-event') ? 'server-sent-events' : 'none',
      itemCount: record.streamItems.length,
      bytes: record.streamBytes,
      truncated: record.streamTruncated,
      items: includeBodies ? record.streamItems.map((item) => sanitizeStreamItem(item, includeSensitive)) : []
    },
    initiator: sanitizeInitiator(record.initiator, includeSensitive),
    documentURL: sanitizeUrl(record.documentURL, includeSensitive),
    frameId: record.frameId,
    loaderId: record.loaderId,
    error: record.error
  };
}
