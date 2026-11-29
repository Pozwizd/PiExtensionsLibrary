import {
  SENSITIVE_NAME_RE,
  SENSITIVE_QUERY_RE,
  sanitizeUrl,
} from '../protocol/redaction.js';

export function byteLength(value) {
  return new TextEncoder().encode(String(value || '')).length;
}

export function truncateUtf8(value, maxBytes) {
  const text = String(value || '');
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return { text, bytes: bytes.length, truncated: false };
  const prefix = new TextDecoder().decode(bytes.subarray(0, maxBytes));
  return { text: prefix, bytes: maxBytes, truncated: true };
}

export function normalizeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      String(name),
      typeof value === 'string' ? value : String(value ?? ''),
    ]),
  );
}

export function headerValue(headers, wantedName) {
  const wanted = wantedName.toLowerCase();
  const entry = Object.entries(headers || {}).find(([name]) => name.toLowerCase() === wanted);
  return entry ? String(entry[1] || '') : '';
}

function sanitizeUrlHeader(value) {
  const original = String(value || '');
  try {
    const absolute = /^[a-z][a-z\d+.-]*:/i.test(original);
    const url = new URL(original, 'https://redaction.invalid');
    url.hash = '';
    if (url.password) url.password = '[redacted]';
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
    }),
  );
}

export function inferFormat(contentType, body, url = '') {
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
  if (
    type.includes('octet-stream') ||
    type.startsWith('image/') ||
    type.startsWith('audio/') ||
    type.startsWith('video/')
  ) {
    return 'binary';
  }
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
    exemptionReason: item?.exemptionReason,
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
    blockedLine: includeSensitive ? item?.cookieLine : item?.cookieLine ? '[redacted]' : undefined,
  };
}

function durationMs(record) {
  if (!record.timestamp || !record.response?.timing) return undefined;
  const finish = Number(record.response.timing.receiveHeadersEnd);
  return Number.isFinite(finish) && finish >= 0 ? Math.round(finish) : undefined;
}

function requestCookieItems(record) {
  return record.requestExtraInfos.flatMap((info) =>
    Array.isArray(info.associatedCookies) ? info.associatedCookies : [],
  );
}

function blockedResponseCookieItems(record) {
  return record.responseExtraInfos.flatMap((info) =>
    Array.isArray(info.blockedCookies) ? info.blockedCookies : [],
  );
}

export function recordSummary(record) {
  const requestContentType = headerValue(record.request.headers, 'content-type');
  const responseContentType =
    headerValue(record.response?.headers, 'content-type') || record.response?.mimeType || '';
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
    responseFormat:
      record.kind === 'websocket'
        ? 'websocket-frames'
        : inferFormat(responseContentType, record.responseBody?.text, record.request.url),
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
    error: record.error,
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
          columnNumber: frame.columnNumber,
        }))
      : undefined,
  };
}

export function serializeExchange(record, captureStatus, options = {}) {
  const includeSensitive = options.includeSensitive === true || options.sensitive === true;
  const includeBodies = options.includeBodies !== false;
  const requestContentType = headerValue(record.request.headers, 'content-type');
  const responseHeaders = normalizeHeaders(record.response?.headers);
  const responseContentType = headerValue(responseHeaders, 'content-type') || record.response?.mimeType || '';
  const associatedCookies = requestCookieItems(record).map((item) => cookieView(item, includeSensitive));
  const blockedCookies = blockedResponseCookieItems(record).map((item) =>
    responseCookieView(item, includeSensitive),
  );
  const requestExtraHeaders = Object.assign(
    {},
    ...record.requestExtraInfos.map((item) => normalizeHeaders(item.headers)),
  );
  const responseExtraHeaders = Object.assign(
    {},
    ...record.responseExtraInfos.map((item) => normalizeHeaders(item.headers)),
  );
  const requestBodyView = includeBodies
    ? sanitizeBodyView(record.request.postData, requestContentType, includeSensitive)
    : { text: undefined };
  const responseBodyView = includeBodies
    ? sanitizeBodyView(record.responseBody?.text, responseContentType, includeSensitive)
    : { text: undefined };

  return {
    capture: captureStatus,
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
      initialPriority: record.request.initialPriority,
    },
    response: record.response
      ? {
          url: sanitizeUrl(record.response.url || record.request.url, includeSensitive),
          status: record.response.status,
          statusText: record.response.statusText,
          protocol: record.response.protocol,
          headers: sanitizeHeaders({ ...responseHeaders, ...responseExtraHeaders }, includeSensitive),
          blockedCookies,
          mimeType: record.response.mimeType,
          charset: record.response.charset,
          contentType: responseContentType,
          format:
            record.kind === 'websocket'
              ? 'websocket-frames'
              : inferFormat(responseContentType, record.responseBody?.text, record.request.url),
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
          timing: record.response.timing,
        }
      : null,
    streaming: {
      format:
        record.kind === 'websocket'
          ? 'websocket-frames'
          : record.streamItems.some((item) => item.kind === 'sse-event')
            ? 'server-sent-events'
            : 'none',
      itemCount: record.streamItems.length,
      bytes: record.streamBytes,
      truncated: record.streamTruncated,
      items: includeBodies
        ? record.streamItems.map((item) => sanitizeStreamItem(item, includeSensitive))
        : [],
    },
    initiator: sanitizeInitiator(record.initiator, includeSensitive),
    documentURL: sanitizeUrl(record.documentURL, includeSensitive),
    frameId: record.frameId,
    loaderId: record.loaderId,
    error: record.error,
  };
}
