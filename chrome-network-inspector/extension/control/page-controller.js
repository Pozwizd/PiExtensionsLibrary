import { createProtocolError, extractErrorCode } from '../protocol/errors.js';
import { sanitizeUrl } from '../protocol/redaction.js';
import { performDomInteraction } from '../injected/dom-interactor.js';
import { resolveSettleMs, waitSettle } from './wait-for-load.js';

const INTERACT_ACTIONS = ['click', 'fill', 'select', 'press_key', 'scroll', 'wait'];
const MUTATING_ACTIONS = new Set(['click', 'fill', 'select', 'press_key']);

function requireClientId(clientId) {
  const normalized = typeof clientId === 'string' ? clientId.trim() : '';
  if (!normalized) {
    throw createProtocolError('PI_CLIENT_ID_REQUIRED', 'PI_CLIENT_ID_REQUIRED');
  }
  return normalized;
}

function requireTabId(tabId) {
  if (tabId === undefined || tabId === null) {
    throw createProtocolError('EXPLICIT_TAB_ID_REQUIRED', 'EXPLICIT_TAB_ID_REQUIRED');
  }
  const parsed = Number(tabId);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw createProtocolError('INVALID_TAB_ID', 'INVALID_TAB_ID');
  }
  return parsed;
}

function optionalFrameId(frameId) {
  if (frameId === undefined || frameId === null) return undefined;
  const parsed = Number(frameId);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw createProtocolError('INVALID_REQUEST', 'frameId must be a non-negative integer');
  }
  return parsed;
}

function sanitizeTab(tab) {
  if (!tab || typeof tab !== 'object') return null;
  return {
    id: tab.id,
    windowId: tab.windowId,
    title: String(tab.title || ''),
    url: sanitizeUrl(tab.url || ''),
    active: Boolean(tab.active),
    status: tab.status || undefined,
  };
}

function buildScriptParams(params) {
  return {
    action: params.action,
    ...(params.ref !== undefined ? { ref: params.ref } : {}),
    ...(params.snapshotId !== undefined ? { snapshotId: params.snapshotId } : {}),
    ...(params.selector !== undefined ? { selector: params.selector } : {}),
    ...(params.value !== undefined ? { value: params.value } : {}),
    ...(params.key !== undefined ? { key: params.key } : {}),
    ...(params.clear !== undefined ? { clear: params.clear } : {}),
    ...(params.submit !== undefined ? { submit: params.submit } : {}),
    ...(params.allowSensitive !== undefined ? { allowSensitive: params.allowSensitive } : {}),
    ...(params.direction !== undefined ? { direction: params.direction } : {}),
    ...(params.amount !== undefined ? { amount: params.amount } : {}),
    ...(params.condition !== undefined ? { condition: params.condition } : {}),
    ...(params.text !== undefined ? { text: params.text } : {}),
    ...(params.urlContains !== undefined ? { urlContains: params.urlContains } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
  };
}

export function createPageController({
  tabsApi = globalThis.chrome?.tabs,
  scriptingApi = globalThis.chrome?.scripting,
  tabResolver,
  permissionsGuard,
  lockManager,
  snapshotStore = null,
  onActivityChange = () => {},
} = {}) {
  async function interact(params = {}) {
    const clientId = requireClientId(params.clientId);
    const tabId = requireTabId(params.tabId);
    const action = typeof params.action === 'string' ? params.action : '';

    if (!INTERACT_ACTIONS.includes(action)) {
      throw createProtocolError('INVALID_ACTION', `Unsupported action: ${action}`);
    }

    const explicitFrameId = optionalFrameId(params.frameId);
    const hasRef = typeof params.ref === 'string' && params.ref.trim().length > 0;
    const hasSelector = typeof params.selector === 'string' && params.selector.trim().length > 0;
    const hasTarget = hasRef || hasSelector;

    let outcome = 'error';
    let errorCode;
    let auditTarget = { tabId };

    try {
      await permissionsGuard.assertFullControlAllowed();
      permissionsGuard.assertRateLimit(clientId);

      const tab = await tabResolver.requireReadableTab(tabId);
      auditTarget = {
        tabId,
        windowId: tab?.windowId,
        url: tab?.url || '',
      };

      lockManager.assertWritable(tabId, clientId);

      if (params.snapshotId && snapshotStore) {
        const snapshot = snapshotStore.get(params.snapshotId);
        if (!snapshot) {
          throw createProtocolError('SNAPSHOT_EXPIRED', 'SNAPSHOT_EXPIRED');
        }
        if (snapshot.tabId !== tabId) {
          throw createProtocolError('SNAPSHOT_TAB_MISMATCH', 'SNAPSHOT_TAB_MISMATCH');
        }
        if (snapshot.ownerClientId && snapshot.ownerClientId !== clientId) {
          throw createProtocolError('SNAPSHOT_NOT_OWNED', 'SNAPSHOT_NOT_OWNED');
        }
      }

      if (['click', 'fill', 'select'].includes(action) && !hasTarget) {
        throw createProtocolError('INVALID_REQUEST', `${action} requires ref or selector`);
      }
      if ((action === 'fill' || action === 'select') && typeof params.value !== 'string') {
        throw createProtocolError('INVALID_REQUEST', `${action} requires string value`);
      }
      if (action === 'press_key' && (typeof params.key !== 'string' || !params.key.trim())) {
        throw createProtocolError('INVALID_REQUEST', 'press_key requires non-empty key');
      }

      const lease = lockManager.acquire(tabId, clientId);

      const target =
        explicitFrameId !== undefined
          ? { tabId, frameIds: [explicitFrameId] }
          : action === 'wait' || (!hasTarget && (action === 'press_key' || action === 'scroll'))
            ? { tabId, frameIds: [0] }
            : { tabId, allFrames: true };

      const executionResults = await scriptingApi.executeScript({
        target,
        func: performDomInteraction,
        args: [buildScriptParams(params)],
      });

      const entries = Array.isArray(executionResults) ? executionResults : [];
      const matchedEntry = entries.find((entry) => entry?.result?.matched === true);

      if (!matchedEntry) {
        const hasStaleToken = entries.some((entry) => entry?.result?.staleToken === true);
        if (hasStaleToken) {
          throw createProtocolError(
            'STALE_ELEMENT_REF',
            'Element reference belongs to an older page snapshot. Call get_browser_tab_text again.',
          );
        }
        throw createProtocolError('ELEMENT_NOT_FOUND', 'Target element was not found in the page.');
      }

      const frameResult = matchedEntry.result;
      if (frameResult.errorCode) {
        throw createProtocolError(frameResult.errorCode, frameResult.message || frameResult.errorCode);
      }

      if (MUTATING_ACTIONS.has(action)) {
        snapshotStore?.deleteByTabId?.(tabId);
      }

      const settleMs = resolveSettleMs(params.settleMs);
      const settledTab = await waitSettle(tabsApi, tabId, settleMs, tab);
      if (settledTab?.url) {
        auditTarget = {
          tabId,
          windowId: settledTab.windowId ?? tab?.windowId,
          url: settledTab.url,
        };
      }

      outcome = 'allowed';

      const { matched: _matched, errorCode: _err, message: _msg, ...interactionDetails } = frameResult;
      const resolvedUrl = sanitizeUrl(settledTab?.url || interactionDetails.url || tab?.url || '');

      try {
        onActivityChange({ type: 'page-interact', action, tabId, clientId });
      } catch {
        // Activity indicator updates must never break command completion.
      }

      return {
        ...interactionDetails,
        tabId,
        frameId: Number.isInteger(matchedEntry.frameId) ? matchedEntry.frameId : (explicitFrameId ?? 0),
        settleMs,
        url: resolvedUrl,
        tab: sanitizeTab(settledTab || tab),
        lease,
      };
    } catch (error) {
      outcome = permissionsGuard.classifyErrorOutcome(error);
      errorCode = extractErrorCode(error);
      throw error;
    } finally {
      permissionsGuard.recordAudit({
        clientId,
        action: `interact:${action || 'unknown'}`,
        target: auditTarget,
        outcome,
        errorCode,
      });
    }
  }

  return { interact };
}
