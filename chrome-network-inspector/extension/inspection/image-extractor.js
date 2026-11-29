import { MAX_IMAGE_BYTES } from '../protocol/constants.js';
import { createProtocolError } from '../protocol/errors.js';
import { sanitizeUrl } from '../protocol/redaction.js';
import { extractImageInventory, selectImageByIndex } from '../injected/image-inventory.js';

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export function createImageExtractor({
  scriptingApi = globalThis.chrome?.scripting,
  tabResolver,
  permissionsGuard,
  fetchFn = globalThis.fetch,
} = {}) {
  async function extractActiveTabImages(tabId) {
    const tab = await tabResolver.requireReadableTab(tabId);
    const results = await scriptingApi.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: extractImageInventory,
    });

    const frames = (results || [])
      .filter((item) => item?.result)
      .map((item) => ({
        frameId: item.frameId,
        ...item.result,
      }));

    const images = frames.flatMap((frame) =>
      (frame.images || []).map((image) => ({
        frameId: frame.frameId,
        frameUrl: frame.url,
        ...image,
      })),
    );

    return {
      tabId: tab.id,
      windowId: tab.windowId,
      url: sanitizeUrl(tab.url),
      title: tab.title || '',
      images,
      imageCount: frames.reduce((sum, frame) => sum + Number(frame.imageCount || 0), 0),
      returnedImageCount: images.length,
      frameCount: frames.length,
      truncated: frames.some((frame) => frame.truncated),
    };
  }

  async function extractActiveTabImage(frameId, imageIndex, tabId) {
    const tab = await tabResolver.requireReadableTab(tabId);
    if (!Number.isInteger(frameId) || frameId < 0 || !Number.isInteger(imageIndex) || imageIndex < 0) {
      throw createProtocolError('INVALID_IMAGE_SELECTOR', 'INVALID_IMAGE_SELECTOR');
    }

    const results = await scriptingApi.executeScript({
      target: { tabId: tab.id, frameIds: [frameId] },
      args: [imageIndex],
      func: selectImageByIndex,
    });
    const selected = results?.[0]?.result;
    if (!selected?.src) throw createProtocolError('IMAGE_NOT_FOUND', 'IMAGE_NOT_FOUND');

    // SSRF guard before performing any fetch of the image URL.
    permissionsGuard.assertImageFetchAllowed(selected.src, tab.url);

    const response = await fetchFn(selected.src, { credentials: 'omit', cache: 'force-cache' });
    // Post-fetch SSRF check on final URL to block 30x redirects to loopback/private hosts or denied schemes.
    if (response?.url) {
      permissionsGuard.assertImageFetchAllowed(response.url, tab.url);
    }
    if (!response.ok) {
      throw createProtocolError(`IMAGE_FETCH_HTTP_${response.status}`, `IMAGE_FETCH_HTTP_${response.status}`);
    }
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > MAX_IMAGE_BYTES) {
      throw createProtocolError('IMAGE_TOO_LARGE', 'IMAGE_TOO_LARGE');
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length === 0) throw createProtocolError('IMAGE_EMPTY', 'IMAGE_EMPTY');
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw createProtocolError('IMAGE_TOO_LARGE', 'IMAGE_TOO_LARGE');
    }

    const mimeType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
      throw createProtocolError('UNSUPPORTED_IMAGE_TYPE', `UNSUPPORTED_IMAGE_TYPE:${mimeType || 'unknown'}`);
    }

    return {
      tabId: tab.id,
      windowId: tab.windowId,
      url: sanitizeUrl(tab.url),
      title: tab.title || '',
      frameId,
      index: imageIndex,
      alt: selected.alt,
      width: selected.naturalWidth,
      height: selected.naturalHeight,
      mimeType,
      byteLength: bytes.length,
      data: bytesToBase64(bytes),
    };
  }

  return {
    extractActiveTabImages,
    extractActiveTabImage,
  };
}
