import { MAX_INTERACT_WAIT_TIMEOUT_MS, MAX_SETTLE_MS } from '../../extension/protocol/constants.js';
import { createProtocolError } from '../../extension/protocol/errors.js';

function requireNonNegInt(value, missingCode, invalidCode) {
  if (value === undefined || value === null || value === '') {
    throw createProtocolError(missingCode);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw createProtocolError(invalidCode);
  }
  return parsed;
}

function optionalNonNegInt(value, invalidCode = 'INVALID_REQUEST') {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw createProtocolError(invalidCode);
  }
  return parsed;
}

function optionalPositiveInt(value, invalidCode = 'INVALID_REQUEST') {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw createProtocolError(invalidCode);
  }
  return parsed;
}

function optionalBoolean(value, invalidCode = 'INVALID_REQUEST') {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw createProtocolError(invalidCode);
  }
  return value;
}

function optionalSettleMs(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_SETTLE_MS) {
    throw createProtocolError('INVALID_REQUEST');
  }
  return parsed;
}

function optionalBoundedString(value, invalidCode = 'INVALID_REQUEST', { allowEmpty = false } = {}) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw createProtocolError(invalidCode);
  if (!allowEmpty && !value.trim()) throw createProtocolError(invalidCode);
  return allowEmpty ? value : value.trim();
}

function requireUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw createProtocolError('INVALID_URL');
  }
  return value.trim();
}

function compactObject(obj) {
  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

const CONTROL_PATH_PREFIXES = ['/tabs/', '/windows', '/session/release', '/tab/interact'];
const INTERACT_ACTIONS = ['click', 'fill', 'select', 'press_key', 'scroll', 'wait'];
const SCROLL_DIRECTIONS = ['down', 'up', 'top', 'bottom', 'into_view'];
const WAIT_CONDITIONS = ['selector', 'text', 'url', 'gone'];

function isControlRoute(pathname) {
  return (
    pathname === '/windows' ||
    pathname === '/session/release' ||
    pathname === '/tab/interact' ||
    pathname.startsWith('/tabs/') ||
    pathname.startsWith('/windows/')
  );
}

export async function handleControlRoutes(ctx) {
  const { method, pathname, url, body, browserId, clientId, registry } = ctx;

  if (!isControlRoute(pathname)) return false;
  ctx.requireClientId();

  if (method === 'POST' && pathname === '/tabs/open') {
    const targetUrl = requireUrl(body.url);
    const windowId = optionalNonNegInt(body.windowId, 'INVALID_WINDOW_ID');
    const active = optionalBoolean(body.active);
    const pinned = optionalBoolean(body.pinned);
    const index = optionalNonNegInt(body.index, 'INVALID_REQUEST');
    const waitForLoad = optionalBoolean(body.waitForLoad);
    const timeoutMs = optionalPositiveInt(body.timeoutMs, 'INVALID_REQUEST');
    const settleMs = optionalSettleMs(body.settleMs);
    const group =
      body.group === undefined
        ? undefined
        : typeof body.group === 'boolean' || typeof body.group === 'string'
          ? body.group
          : (() => {
              throw createProtocolError('INVALID_REQUEST');
            })();

    const response = await registry.request(
      browserId,
      'OPEN_TAB',
      compactObject({ clientId, url: targetUrl, windowId, active, pinned, index, waitForLoad, timeoutMs, settleMs, group }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/tabs/navigate') {
    const tabId = requireNonNegInt(body.tabId, 'EXPLICIT_TAB_ID_REQUIRED', 'INVALID_TAB_ID');
    const targetUrl = requireUrl(body.url);
    const waitForLoad = optionalBoolean(body.waitForLoad);
    const timeoutMs = optionalPositiveInt(body.timeoutMs, 'INVALID_REQUEST');
    const settleMs = optionalSettleMs(body.settleMs);

    const response = await registry.request(
      browserId,
      'NAVIGATE_TAB',
      compactObject({ clientId, tabId, url: targetUrl, waitForLoad, timeoutMs, settleMs }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/tabs/reload') {
    const tabId = requireNonNegInt(body.tabId, 'EXPLICIT_TAB_ID_REQUIRED', 'INVALID_TAB_ID');
    const bypassCache = optionalBoolean(body.bypassCache);
    const waitForLoad = optionalBoolean(body.waitForLoad);
    const timeoutMs = optionalPositiveInt(body.timeoutMs, 'INVALID_REQUEST');
    const settleMs = optionalSettleMs(body.settleMs);

    const response = await registry.request(
      browserId,
      'RELOAD_TAB',
      compactObject({ clientId, tabId, bypassCache, waitForLoad, timeoutMs, settleMs }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/tabs/history') {
    const tabId = requireNonNegInt(body.tabId, 'EXPLICIT_TAB_ID_REQUIRED', 'INVALID_TAB_ID');
    if (body.direction !== 'back' && body.direction !== 'forward') {
      throw createProtocolError('INVALID_ACTION');
    }
    const waitForLoad = optionalBoolean(body.waitForLoad);
    const timeoutMs = optionalPositiveInt(body.timeoutMs, 'INVALID_REQUEST');
    const settleMs = optionalSettleMs(body.settleMs);

    const response = await registry.request(
      browserId,
      'TAB_HISTORY',
      compactObject({ clientId, tabId, direction: body.direction, waitForLoad, timeoutMs, settleMs }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/tabs/activate') {
    const tabId = requireNonNegInt(body.tabId, 'EXPLICIT_TAB_ID_REQUIRED', 'INVALID_TAB_ID');
    const focusWindow = optionalBoolean(body.focusWindow);

    const response = await registry.request(
      browserId,
      'ACTIVATE_TAB',
      compactObject({ clientId, tabId, focusWindow }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/tabs/update') {
    const tabId = requireNonNegInt(body.tabId, 'EXPLICIT_TAB_ID_REQUIRED', 'INVALID_TAB_ID');
    const pinned = optionalBoolean(body.pinned);
    const muted = optionalBoolean(body.muted);
    if (pinned === undefined && muted === undefined) {
      throw createProtocolError('INVALID_REQUEST');
    }

    const response = await registry.request(
      browserId,
      'UPDATE_TAB',
      compactObject({ clientId, tabId, pinned, muted }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/tabs/close') {
    const tabId = requireNonNegInt(body.tabId, 'EXPLICIT_TAB_ID_REQUIRED', 'INVALID_TAB_ID');
    const force = optionalBoolean(body.force);

    const response = await registry.request(
      browserId,
      'CLOSE_TAB',
      compactObject({ clientId, tabId, force }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/tabs/lock') {
    const tabId = requireNonNegInt(body.tabId, 'EXPLICIT_TAB_ID_REQUIRED', 'INVALID_TAB_ID');
    const ttlMs = optionalPositiveInt(body.ttlMs, 'INVALID_REQUEST');

    const response = await registry.request(
      browserId,
      'LOCK_TAB',
      compactObject({ clientId, tabId, ttlMs }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/tabs/unlock') {
    const tabId = requireNonNegInt(body.tabId, 'EXPLICIT_TAB_ID_REQUIRED', 'INVALID_TAB_ID');

    const response = await registry.request(
      browserId,
      'UNLOCK_TAB',
      compactObject({ clientId, tabId }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/session/release') {
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
    const closeOwnedTabs = optionalBoolean(body.closeOwnedTabs);
    const payload = compactObject({ clientId, reason, closeOwnedTabs });

    if (browserId) {
      const response = await registry.request(browserId, 'RELEASE_SESSION', payload);
      ctx.respondExtension(response);
      return true;
    }

    const results = await registry.requestAllConnected('RELEASE_SESSION', payload);
    ctx.respondJson(200, {
      ok: true,
      clientId,
      releasedBrowserCount: results.filter((entry) => entry.ok).length,
      results,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/windows') {
    const rawPopulate = url.searchParams.get('populate');
    const populate =
      rawPopulate === null ? undefined : rawPopulate === 'true' || rawPopulate === '1';

    const response = await registry.request(
      browserId,
      'LIST_WINDOWS',
      compactObject({ clientId, populate }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/windows/open') {
    const targetUrl =
      body.url === undefined
        ? undefined
        : typeof body.url === 'string' && body.url.trim()
          ? body.url.trim()
          : (() => {
              throw createProtocolError('INVALID_URL');
            })();

    let urls;
    if (body.urls !== undefined) {
      if (!Array.isArray(body.urls) || body.urls.some((item) => typeof item !== 'string' || !item.trim())) {
        throw createProtocolError('INVALID_URL');
      }
      urls = body.urls.map((item) => item.trim());
    }

    const type =
      body.type === undefined
        ? undefined
        : body.type === 'normal' || body.type === 'popup'
          ? body.type
          : (() => {
              throw createProtocolError('INVALID_REQUEST');
            })();

    const state =
      body.state === undefined
        ? undefined
        : ['normal', 'minimized', 'maximized', 'fullscreen'].includes(body.state)
          ? body.state
          : (() => {
              throw createProtocolError('INVALID_REQUEST');
            })();

    const focused = optionalBoolean(body.focused);
    const incognito = optionalBoolean(body.incognito);
    const width = optionalPositiveInt(body.width, 'INVALID_REQUEST');
    const height = optionalPositiveInt(body.height, 'INVALID_REQUEST');
    const left =
      body.left === undefined
        ? undefined
        : Number.isInteger(body.left)
          ? body.left
          : (() => {
              throw createProtocolError('INVALID_REQUEST');
            })();
    const top =
      body.top === undefined
        ? undefined
        : Number.isInteger(body.top)
          ? body.top
          : (() => {
              throw createProtocolError('INVALID_REQUEST');
            })();
    const waitForLoad = optionalBoolean(body.waitForLoad);
    const timeoutMs = optionalPositiveInt(body.timeoutMs, 'INVALID_REQUEST');
    const settleMs = optionalSettleMs(body.settleMs);

    const response = await registry.request(
      browserId,
      'OPEN_WINDOW',
      compactObject({
        clientId,
        url: targetUrl,
        urls,
        windowType: type,
        focused,
        incognito,
        state,
        width,
        height,
        left,
        top,
        waitForLoad,
        timeoutMs,
        settleMs,
      }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/tab/interact') {
    const tabId = requireNonNegInt(body.tabId, 'EXPLICIT_TAB_ID_REQUIRED', 'INVALID_TAB_ID');
    if (typeof body.action !== 'string' || !INTERACT_ACTIONS.includes(body.action)) {
      throw createProtocolError('INVALID_ACTION');
    }

    const ref = optionalBoundedString(body.ref);
    const snapshotId = optionalBoundedString(body.snapshotId);
    const selector = optionalBoundedString(body.selector);
    const frameId = optionalNonNegInt(body.frameId, 'INVALID_REQUEST');
    const value = optionalBoundedString(body.value, 'INVALID_REQUEST', { allowEmpty: true });
    const key = optionalBoundedString(body.key);
    const clear = optionalBoolean(body.clear);
    const submit = optionalBoolean(body.submit);
    const allowSensitive = optionalBoolean(body.allowSensitive);

    let direction;
    if (body.direction !== undefined) {
      if (typeof body.direction !== 'string' || !SCROLL_DIRECTIONS.includes(body.direction)) {
        throw createProtocolError('INVALID_REQUEST');
      }
      direction = body.direction;
    }

    const amount = optionalPositiveInt(body.amount, 'INVALID_REQUEST');

    let condition;
    if (body.condition !== undefined) {
      if (typeof body.condition !== 'string' || !WAIT_CONDITIONS.includes(body.condition)) {
        throw createProtocolError('INVALID_REQUEST');
      }
      condition = body.condition;
    }

    const text = optionalBoundedString(body.text);
    const urlContains = optionalBoundedString(body.urlContains);
    const timeoutMs = optionalPositiveInt(body.timeoutMs, 'INVALID_REQUEST');
    if (timeoutMs !== undefined && timeoutMs > MAX_INTERACT_WAIT_TIMEOUT_MS) {
      throw createProtocolError('INVALID_REQUEST');
    }
    const settleMs = optionalSettleMs(body.settleMs);

    const response = await registry.request(
      browserId,
      'INTERACT_PAGE',
      compactObject({
        clientId,
        tabId,
        action: body.action,
        ref,
        snapshotId,
        selector,
        frameId,
        value,
        key,
        clear,
        submit,
        allowSensitive,
        direction,
        amount,
        condition,
        text,
        urlContains,
        timeoutMs,
        settleMs,
      }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/windows/focus') {
    const windowId = requireNonNegInt(body.windowId, 'INVALID_WINDOW_ID', 'INVALID_WINDOW_ID');
    const focused = optionalBoolean(body.focused);

    const response = await registry.request(
      browserId,
      'FOCUS_WINDOW',
      compactObject({ clientId, windowId, focused }),
    );
    ctx.respondExtension(response);
    return true;
  }

  if (method === 'POST' && pathname === '/windows/close') {
    const windowId = requireNonNegInt(body.windowId, 'INVALID_WINDOW_ID', 'INVALID_WINDOW_ID');
    const force = optionalBoolean(body.force);

    const response = await registry.request(
      browserId,
      'CLOSE_WINDOW',
      compactObject({ clientId, windowId, force }),
    );
    ctx.respondExtension(response);
    return true;
  }

  return false;
}

export { CONTROL_PATH_PREFIXES };
