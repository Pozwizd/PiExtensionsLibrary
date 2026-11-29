import { byteLength, normalizeHeaders, truncateUtf8 } from './exchange-serializer.js';

export const MAX_STREAM_ITEMS = 300;
export const MAX_STREAM_BYTES = 512 * 1024;
export const MAX_PENDING_EXTRAS = 500;
export const PENDING_EXTRA_TTL_MS = 60 * 1000;

export function applyBodyLimit(target, property, maxBodyBytes) {
  if (!maxBodyBytes || typeof target?.[property] !== 'string') return;
  const limited = truncateUtf8(target[property], maxBodyBytes);
  target[property] = limited.text;
  target[`${property}Bytes`] = limited.bytes;
  target[`${property}Truncated`] = limited.truncated;
}

export function createRecord(session, params, kind = 'http') {
  session.sequence += 1;
  const seq = session.sequence;
  const request = params?.request || {};
  const record = {
    id: `req-${seq}`,
    cdpRequestId: String(params?.requestId || ''),
    sequence: seq,
    kind,
    state: 'pending',
    startedAt: params?.wallTime ? new Date(params.wallTime * 1000).toISOString() : new Date().toISOString(),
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
      referrerPolicy: request.referrerPolicy,
    },
    requestExtraInfos: [],
    requestBodyState:
      typeof request.postData === 'string'
        ? 'ready'
        : request.hasPostData === true
          ? 'pending'
          : 'none',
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
    encodedDataLength: 0,
  };
  applyBodyLimit(record.request, 'postData', session.maxBodyBytes);
  return record;
}

export function prunePendingExtras(map, now = Date.now(), maxEntries = MAX_PENDING_EXTRAS, ttlMs = PENDING_EXTRA_TTL_MS) {
  for (const [key, entry] of map.entries()) {
    if (now - entry.updatedAt > ttlMs) {
      map.delete(key);
    }
  }
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

export function queuePendingExtra(map, requestId, params, now = Date.now(), maxEntries = MAX_PENDING_EXTRAS) {
  const key = String(requestId || '');
  if (!key) return;
  prunePendingExtras(map, now, maxEntries);
  const existing = map.get(key);
  if (existing) {
    existing.items.push(params);
    existing.updatedAt = now;
    // Refresh insertion order.
    map.delete(key);
    map.set(key, existing);
  } else {
    map.set(key, { items: [params], updatedAt: now });
  }
  prunePendingExtras(map, now, maxEntries);
}

export function takePendingExtras(map, requestId) {
  const key = String(requestId || '');
  const entry = map.get(key);
  if (!entry) return [];
  map.delete(key);
  return entry.items;
}

export function clearPendingExtrasForRequest(session, requestId) {
  const key = String(requestId || '');
  if (!key || !session) return;
  session.pendingRequestExtras.delete(key);
  session.pendingResponseExtras.delete(key);
}

export function clearAllPendingExtras(session) {
  if (!session) return;
  session.pendingRequestExtras.clear();
  session.pendingResponseExtras.clear();
}

export function pruneRecords(session) {
  if (!session) return;
  while (session.records.length > session.maxRequests) {
    const index = session.records.findIndex((record) => record.state !== 'pending');
    const removed = session.records.splice(index >= 0 ? index : 0, 1)[0];
    if (session.currentByCdpId.get(removed.cdpRequestId) === removed) {
      session.currentByCdpId.delete(removed.cdpRequestId);
    }
    session.droppedRequests += 1;
  }
}

export function addRecord(session, record) {
  if (!session) return;
  session.records.push(record);
  session.currentByCdpId.set(record.cdpRequestId, record);
  const pendingRequest = takePendingExtras(session.pendingRequestExtras, record.cdpRequestId);
  const pendingResponse = takePendingExtras(session.pendingResponseExtras, record.cdpRequestId);
  if (pendingRequest.length) record.requestExtraInfos.push(...pendingRequest);
  if (pendingResponse.length) record.responseExtraInfos.push(...pendingResponse);
  pruneRecords(session);
}

export function currentRecord(session, requestId) {
  return session?.currentByCdpId.get(String(requestId || '')) || null;
}

export function appendStreamItem(record, item) {
  if (!record) return;
  const payload = String(item.data ?? item.payloadData ?? '');
  const bytes = byteLength(payload);
  if (record.streamItems.length >= MAX_STREAM_ITEMS || record.streamBytes + bytes > MAX_STREAM_BYTES) {
    record.streamTruncated = true;
    return;
  }
  record.streamItems.push({
    ...item,
    data: item.data !== undefined ? payload : undefined,
    payloadData: item.payloadData !== undefined ? payload : undefined,
  });
  record.streamBytes += bytes;
}

export function markRedirect(record, response) {
  if (!record) return;
  record.response = response || null;
  record.redirect = { toBeFollowed: true };
  record.state = 'redirected';
  record.finishedAt = new Date().toISOString();
}
