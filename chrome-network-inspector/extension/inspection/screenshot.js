import { createProtocolError } from '../protocol/errors.js';
import { sanitizeUrl } from '../protocol/redaction.js';

export function createScreenshotCapturer({
  tabsApi = globalThis.chrome?.tabs,
  tabResolver,
} = {}) {
  async function captureActiveTab(tabId) {
    const tab = await tabResolver.requireReadableTab(tabId);
    if (tabId !== undefined && tabId !== null && tab.active !== true) {
      throw createProtocolError('SELECTED_TAB_NOT_ACTIVE', 'SELECTED_TAB_NOT_ACTIVE');
    }
    let dataUrl;
    try {
      dataUrl = await tabsApi.captureVisibleTab(tab.windowId, { format: 'png' });
    } catch (error) {
      const msg = error?.message || 'SCREENSHOT_CAPTURE_FAILED';
      if (/image readback failed|minimized|not visible|no active window|cannot be captured/i.test(msg)) {
        throw createProtocolError('SCREENSHOT_READBACK_FAILED', msg, {
          tabId: tab.id,
          windowId: tab.windowId,
        });
      }
      throw createProtocolError('SCREENSHOT_CAPTURE_FAILED', msg, {
        tabId: tab.id,
        windowId: tab.windowId,
      });
    }
    const match = /^data:(image\/png);base64,(.+)$/.exec(dataUrl || '');
    if (!match) throw createProtocolError('SCREENSHOT_CAPTURE_FAILED', 'SCREENSHOT_CAPTURE_FAILED');
    return {
      tabId: tab.id,
      windowId: tab.windowId,
      url: sanitizeUrl(tab.url),
      title: tab.title || '',
      mimeType: match[1],
      byteLength: Math.floor((match[2].length * 3) / 4),
      data: match[2],
    };
  }

  return { captureActiveTab };
}
