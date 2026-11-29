import {
  DEFAULT_WAIT_FOR_LOAD_TIMEOUT_MS,
  MAX_SETTLE_MS,
  MAX_WAIT_FOR_LOAD_TIMEOUT_MS,
} from '../protocol/constants.js';
import { createProtocolError } from '../protocol/errors.js';

export function resolveSettleMs(settleMs) {
  if (settleMs === undefined || settleMs === null || settleMs === '') return 0;
  const parsed = Number(settleMs);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(MAX_SETTLE_MS, Math.round(parsed));
}

export async function waitSettle(tabsApi, tabId, settleMs, fallbackTab = null) {
  const effectiveMs = resolveSettleMs(settleMs);
  if (effectiveMs <= 0) return fallbackTab;
  await new Promise((resolve) => setTimeout(resolve, effectiveMs));
  if (typeof tabsApi?.get !== 'function') return fallbackTab;
  try {
    const refreshed = await tabsApi.get(tabId);
    if (!refreshed?.id) throw createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND');
    return refreshed;
  } catch (error) {
    if (error?.errorCode === 'TAB_NOT_FOUND') throw error;
    throw createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND');
  }
}

export function resolveWaitTimeoutMs(timeoutMs) {
  const parsed = Number(timeoutMs);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_WAIT_FOR_LOAD_TIMEOUT_MS;
  }
  return Math.min(MAX_WAIT_FOR_LOAD_TIMEOUT_MS, Math.max(10, Math.round(parsed)));
}

export function createTabLoadWaiter(tabsApi, tabId, timeoutMs) {
  const effectiveTimeout = resolveWaitTimeoutMs(timeoutMs);
  let settled = false;
  let timer = null;

  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  function cleanup() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    tabsApi?.onUpdated?.removeListener?.(onUpdated);
    tabsApi?.onRemoved?.removeListener?.(onRemoved);
  }

  function finishResolve(tab) {
    if (settled) return;
    settled = true;
    cleanup();
    resolvePromise(tab);
  }

  function finishReject(error) {
    if (settled) return;
    settled = true;
    cleanup();
    rejectPromise(error);
  }

  function onUpdated(updatedTabId, changeInfo, tab) {
    if (updatedTabId !== tabId) return;
    if (changeInfo?.status === 'complete') {
      if (tab) {
        finishResolve(tab);
      } else {
        tabsApi.get(tabId).then(finishResolve, () => {
          finishReject(createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND'));
        });
      }
    }
  }

  function onRemoved(removedTabId) {
    if (removedTabId !== tabId) return;
    finishReject(createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND'));
  }

  tabsApi?.onUpdated?.addListener?.(onUpdated);
  tabsApi?.onRemoved?.addListener?.(onRemoved);

  timer = setTimeout(() => {
    finishReject(
      createProtocolError('PAGE_LOAD_TIMEOUT', 'PAGE_LOAD_TIMEOUT', {
        tabId,
        timeoutMs: effectiveTimeout,
      }),
    );
  }, effectiveTimeout);

  if (typeof timer.unref === 'function') timer.unref();

  return {
    promise,
    cancel() {
      if (settled) return;
      settled = true;
      cleanup();
    },
  };
}

export async function waitForTabLoad(tabsApi, tabId, timeoutMs) {
  const waiter = createTabLoadWaiter(tabsApi, tabId, timeoutMs);
  try {
    const current = await tabsApi.get(tabId);
    if (current?.status === 'complete') {
      waiter.cancel();
      return current;
    }
  } catch {
    waiter.cancel();
    throw createProtocolError('TAB_NOT_FOUND', 'TAB_NOT_FOUND');
  }
  return waiter.promise;
}
