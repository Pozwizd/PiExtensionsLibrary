import { createProtocolError } from '../../extension/protocol/errors.js';

function parseOptionalNonNegInt(raw, errorCode) {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw createProtocolError(errorCode);
  }
  return parsed;
}

function parseOptionalPositiveInt(raw, errorCode = 'INVALID_REQUEST') {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw createProtocolError(errorCode);
  }
  return parsed;
}

function parseOptionalBoolean(raw, fallback = undefined) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return fallback;
}

function compactObject(obj) {
  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export async function handleNetworkRoutes(ctx) {
  const { method, pathname, url, body, browserId, clientId, registry } = ctx;

  if (!pathname.startsWith('/network/')) return false;
  ctx.requireClientId();

  if (method === 'POST' && pathname === '/network/start') {
    const rawTabId = body.tabId !== undefined ? body.tabId : url.searchParams.get('tabId');
    const tabId = parseOptionalNonNegInt(rawTabId, 'INVALID_TAB_ID');

    const rawTtl =
      body.ttlMs ?? body.captureTtlMs ?? url.searchParams.get('ttlMs') ?? url.searchParams.get('captureTtlMs');
    const ttlMs = parseOptionalPositiveInt(rawTtl);
    const maxRequests = parseOptionalPositiveInt(body.maxRequests ?? url.searchParams.get('maxRequests'));
    const maxBodyBytes = parseOptionalPositiveInt(body.maxBodyBytes ?? url.searchParams.get('maxBodyBytes'));
    const includeBodies = parseOptionalBoolean(body.includeBodies ?? url.searchParams.get('includeBodies'));
    const sensitive = parseOptionalBoolean(
      body.sensitive ?? body.includeSensitive ?? url.searchParams.get('sensitive') ?? url.searchParams.get('includeSensitive'),
    );

    const options = compactObject({
      ttlMs,
      captureTtlMs: ttlMs,
      maxRequests,
      maxBodyBytes,
      includeBodies,
      sensitive,
    });

    const response = await registry.request(
      browserId,
      'START_NETWORK_CAPTURE',
      compactObject({ tabId, clientId, options }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'GET' && pathname === '/network/status') {
    const tabId = parseOptionalNonNegInt(url.searchParams.get('tabId'), 'INVALID_TAB_ID');
    const response = await registry.request(
      browserId,
      'GET_NETWORK_CAPTURE_STATUS',
      compactObject({ tabId, clientId }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'GET' && pathname === '/network/requests') {
    const tabId = parseOptionalNonNegInt(url.searchParams.get('tabId'), 'INVALID_TAB_ID');
    const offset = parseOptionalNonNegInt(url.searchParams.get('offset'), 'INVALID_REQUEST') ?? 0;
    const limit = parseOptionalPositiveInt(url.searchParams.get('limit'), 'INVALID_REQUEST') ?? 100;
    const urlContains = url.searchParams.get('urlContains') || '';
    const methodFilter = url.searchParams.get('method') || '';
    const status = url.searchParams.get('status') || undefined;
    const resourceType = url.searchParams.get('resourceType') || undefined;

    const options = compactObject({
      offset,
      limit,
      urlContains,
      method: methodFilter,
      status,
      resourceType,
    });

    const response = await registry.request(
      browserId,
      'GET_NETWORK_REQUESTS',
      compactObject({ tabId, clientId, options }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'GET' && pathname === '/network/exchange') {
    const tabId = parseOptionalNonNegInt(url.searchParams.get('tabId'), 'INVALID_TAB_ID');
    const requestId = String(url.searchParams.get('requestId') || url.searchParams.get('id') || '').trim();
    if (!requestId) {
      throw createProtocolError('NETWORK_REQUEST_ID_REQUIRED');
    }

    const sensitive = parseOptionalBoolean(
      url.searchParams.get('sensitive') ?? url.searchParams.get('includeSensitive'),
      false,
    );
    const includeBodies = parseOptionalBoolean(url.searchParams.get('includeBodies'), true);

    const response = await registry.request(
      browserId,
      'GET_NETWORK_EXCHANGE',
      compactObject({
        tabId,
        requestId,
        clientId,
        options: {
          includeSensitive: sensitive,
          sensitive,
          includeBodies,
        },
      }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/network/stop') {
    const rawTabId = body.tabId !== undefined ? body.tabId : url.searchParams.get('tabId');
    const tabId = parseOptionalNonNegInt(rawTabId, 'INVALID_TAB_ID');
    const reason = String(body.reason ?? url.searchParams.get('reason') ?? 'manual').trim() || 'manual';

    const response = await registry.request(
      browserId,
      'STOP_NETWORK_CAPTURE',
      compactObject({ tabId, reason, clientId }),
    );
    ctx.respondExtension(response);
    return true;
  }

  return false;
}
