import {
  DEFAULT_TEXT_MAX_CHARS,
  MAX_TEXT_MAX_CHARS,
  MIN_TEXT_MAX_CHARS,
} from '../../extension/protocol/constants.js';
import { createProtocolError } from '../../extension/protocol/errors.js';

function parseOptionalNonNegInt(raw, errorCode) {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw createProtocolError(errorCode);
  }
  return parsed;
}

function parseOptionalBoolean(raw) {
  if (raw === null || raw === undefined || raw === '') return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return undefined;
}

function compactObject(obj) {
  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export async function handleInspectionRoutes(ctx) {
  const { method, pathname, url, browserId, clientId, registry } = ctx;

  if (method === 'GET' && pathname === '/tabs') {
    const windowId = parseOptionalNonNegInt(url.searchParams.get('windowId'), 'INVALID_WINDOW_ID');
    const query = url.searchParams.get('query') || undefined;
    const onlyOwned = parseOptionalBoolean(url.searchParams.get('onlyOwned'));
    const payload = compactObject({
      windowId,
      query,
      onlyOwned,
      clientId: clientId || undefined,
    });
    const response = await registry.request(browserId, 'GET_TABS', payload);
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'GET' && pathname === '/tab/text') {
    ctx.requireClientId();
    const tabId = parseOptionalNonNegInt(url.searchParams.get('tabId'), 'INVALID_TAB_ID');
    const snapshotId = url.searchParams.get('snapshotId') || undefined;
    const rawOffset = url.searchParams.get('offset');
    const rawMaxChars = url.searchParams.get('maxChars');
    const offset = rawOffset === null || rawOffset === '' ? 0 : Number(rawOffset);
    const maxChars =
      rawMaxChars === null || rawMaxChars === '' ? DEFAULT_TEXT_MAX_CHARS : Number(rawMaxChars);

    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(maxChars) ||
      maxChars < MIN_TEXT_MAX_CHARS ||
      maxChars > MAX_TEXT_MAX_CHARS
    ) {
      throw createProtocolError('INVALID_TEXT_RANGE');
    }

    const response = await registry.request(
      browserId,
      'GET_TAB_TEXT',
      compactObject({ tabId, snapshotId, offset, maxChars, clientId }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'GET' && (pathname === '/tab/images' || pathname === '/get_active_tab_images')) {
    const tabId = parseOptionalNonNegInt(url.searchParams.get('tabId'), 'INVALID_TAB_ID');
    const response = await registry.request(
      browserId,
      'GET_ACTIVE_TAB_IMAGES',
      compactObject({ tabId }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'GET' && (pathname === '/tab/image' || pathname === '/get_active_tab_image')) {
    const tabId = parseOptionalNonNegInt(url.searchParams.get('tabId'), 'INVALID_TAB_ID');
    const rawFrameId = url.searchParams.get('frameId');
    const rawIndex = url.searchParams.get('index');
    const frameId = rawFrameId === null || rawFrameId === '' ? Number.NaN : Number(rawFrameId);
    const index = rawIndex === null || rawIndex === '' ? Number.NaN : Number(rawIndex);

    if (!Number.isInteger(frameId) || frameId < 0 || !Number.isInteger(index) || index < 0) {
      throw createProtocolError('INVALID_IMAGE_SELECTOR');
    }

    const response = await registry.request(
      browserId,
      'GET_ACTIVE_TAB_IMAGE',
      compactObject({ tabId, frameId, index }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'GET' && (pathname === '/tab/screenshot' || pathname === '/capture_active_tab')) {
    const tabId = parseOptionalNonNegInt(url.searchParams.get('tabId'), 'INVALID_TAB_ID');
    const response = await registry.request(
      browserId,
      'CAPTURE_ACTIVE_TAB',
      compactObject({ tabId }),
    );
    ctx.respondExtension(response);
    return true;
  }

  return false;
}
