import {
  getNetworkExchange,
  listNetworkRequests,
  networkCaptureStatus,
  startNetworkCapture,
  stopNetworkCapture
} from './network-capture.js';
import { SnapshotStore } from './snapshot-store.js';

const STORAGE_KEY = 'agentTextAccessEnabled';
const PAIRING_TOKEN_KEY = 'agentBridgePairingToken';
const BROWSER_INSTANCE_ID_KEY = 'agentBrowserInstanceId';
const BROWSER_LABEL_KEY = 'agentBrowserLabel';
const DEFAULT_ENABLED = false;

const BRIDGE_WS_URL = 'ws://127.0.0.1:17373/extension';
const BRIDGE_HTTP_STATUS_URL = 'http://127.0.0.1:17374/status';
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 5000;
const RECONNECT_ALARM = 'agentBridgeReconnect';
const BRIDGE_AUTH_TIMEOUT_MS = 5000;
const BRIDGE_PROTOCOL_VERSION = 4;
const LOCAL_CAPTURE_OWNER = 'extension-ui';

let bridgeSocket = null;
let bridgeAuthenticated = false;
let bridgeConnectionState = 'disconnected';
let lastBridgeError = null;
let reconnectDelayMs = RECONNECT_BASE_MS;
let reconnectTimer = null;
let browserIdentityPromise = null;
const extractionPromises = new Map();

const TEXT_SNAPSHOT_TTL_MS = 2 * 60 * 1000;
const MAX_TEXT_SNAPSHOTS = 32;
const MAX_TEXT_SNAPSHOTS_PER_CLIENT = 4;
const MAX_SNAPSHOT_CHARS = 500000;
const textSnapshots = new SnapshotStore({
  ttlMs: TEXT_SNAPSHOT_TTL_MS,
  maxTotal: MAX_TEXT_SNAPSHOTS,
  maxPerClient: MAX_TEXT_SNAPSHOTS_PER_CLIENT,
  defaultOwner: LOCAL_CAPTURE_OWNER
});

function ts() {
  return new Date().toISOString();
}

function log(...args) {
  console.log(`[agent-ext ${ts()}]`, ...args);
}

function warn(...args) {
  console.warn(`[agent-ext ${ts()}]`, ...args);
}

function err(...args) {
  console.error(`[agent-ext ${ts()}]`, ...args);
}

async function getEnabled() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const value = data[STORAGE_KEY];
  const enabled = typeof value === 'boolean' ? value : DEFAULT_ENABLED;
  return enabled;
}

async function setEnabled(enabled) {
  const normalized = !!enabled;
  await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
  log('SET_ENABLED', normalized);
  return normalized;
}

async function getPairingToken() {
  const data = await chrome.storage.local.get(PAIRING_TOKEN_KEY);
  const token = typeof data[PAIRING_TOKEN_KEY] === 'string' ? data[PAIRING_TOKEN_KEY].trim() : '';
  return token.length >= 32 && token.length <= 512 ? token : '';
}

async function setPairingToken(value) {
  const token = String(value || '').trim();
  if (token && (token.length < 32 || token.length > 512)) throw new Error('INVALID_PAIRING_TOKEN');
  if (token) await chrome.storage.local.set({ [PAIRING_TOKEN_KEY]: token });
  else await chrome.storage.local.remove(PAIRING_TOKEN_KEY);
  log('pairing token updated', { paired: !!token });
  return !!token;
}

function browserProduct() {
  const userAgent = String(globalThis.navigator?.userAgent || '');
  if (/Edg\//.test(userAgent)) return 'Edge';
  if (/OPR\//.test(userAgent)) return 'Opera';
  if (/Vivaldi\//.test(userAgent)) return 'Vivaldi';
  if (/Chrome\//.test(userAgent)) return 'Chrome';
  return 'Chromium';
}

async function getBrowserIdentity() {
  if (browserIdentityPromise) return browserIdentityPromise;
  const promise = (async () => {
    const context = chrome.extension?.inIncognitoContext ? 'incognito' : 'regular';
    const contextIdentityKey = `${BROWSER_INSTANCE_ID_KEY}:${context}`;
    const stored = await chrome.storage.local.get([contextIdentityKey, BROWSER_INSTANCE_ID_KEY, BROWSER_LABEL_KEY]);
    let instanceId = typeof stored[contextIdentityKey] === 'string' ? stored[contextIdentityKey].trim() : '';
    if (!instanceId && context === 'regular' && typeof stored[BROWSER_INSTANCE_ID_KEY] === 'string') {
      instanceId = stored[BROWSER_INSTANCE_ID_KEY].trim();
    }
    if (!/^[a-f\d-]{36}$/i.test(instanceId)) instanceId = crypto.randomUUID();
    if (stored[contextIdentityKey] !== instanceId) {
      await chrome.storage.local.set({ [contextIdentityKey]: instanceId });
    }

    const product = browserProduct();
    const configuredLabel = typeof stored[BROWSER_LABEL_KEY] === 'string' ? stored[BROWSER_LABEL_KEY].trim() : '';
    return {
      browserId: `${instanceId}:${context}`,
      installationId: instanceId,
      context,
      product,
      label: configuredLabel.slice(0, 100) || `${product} — ${context === 'incognito' ? 'инкогнито' : 'основной профиль'}`
    };
  })();
  browserIdentityPromise = promise;
  try {
    return await promise;
  } finally {
    if (browserIdentityPromise === promise) browserIdentityPromise = null;
  }
}

async function setBrowserLabel(value) {
  const label = String(value || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (label) await chrome.storage.local.set({ [BROWSER_LABEL_KEY]: label });
  else await chrome.storage.local.remove(BROWSER_LABEL_KEY);
  return getBrowserIdentity();
}

function isUnsupportedUrl(url) {
  return (
    !url ||
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:')
  );
}

function isNoisyAwsConsoleUrl(url) {
  const value = String(url || '');
  if (/\/lotus\/csp\//i.test(value)) return true;
  if (/\/iFrame\.html\?/i.test(value) && /packageName=.*aws-/i.test(value)) return true;
  if (/continuum\.console\.api\.aws/i.test(value)) return true;
  return false;
}

function isAwsConsoleAppUrl(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname === 'console.aws.amazon.com' || hostname.endsWith('.console.aws.amazon.com');
  } catch {
    return false;
  }
}

async function getActiveTab() {
  const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const activeTab = activeTabs[0] || null;

  if (!activeTab || !isNoisyAwsConsoleUrl(activeTab.url)) {
    return activeTab;
  }

  const candidates = await chrome.tabs.query({ lastFocusedWindow: true });
  const usableCandidate = candidates
    // Never fall back to an unrelated tab: an AWS helper may only resolve to
    // another actual AWS Console tab in the same focused window.
    .filter((tab) => tab?.id && isAwsConsoleAppUrl(tab.url) && !isNoisyAwsConsoleUrl(tab.url))
    .sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return (b.lastAccessed || 0) - (a.lastAccessed || 0);
    })[0];

  if (!usableCandidate) {
    warn('active tab is an AWS helper and no safe AWS Console tab was found', activeTab.url);
    throw new Error('NO_READABLE_ACTIVE_TAB');
  }

  log('active tab looked like an AWS helper; using an AWS Console tab from the same window', {
    activeUrl: activeTab.url,
    selectedUrl: usableCandidate.url
  });
  return usableCandidate;
}

async function getActiveTabInfo() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs[0];
  return {
    id: tab?.id,
    windowId: tab?.windowId,
    title: tab?.title || '',
    url: sanitizeUrl(tab?.url || ''),
    supported: !!tab?.id && !isUnsupportedUrl(tab.url) && !isNoisyAwsConsoleUrl(tab.url)
  };
}

async function getReadableTab(tabId) {
  if (tabId === undefined || tabId === null) return getActiveTab();
  if (!Number.isInteger(tabId) || tabId < 0) throw new Error('INVALID_TAB_ID');

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new Error('TAB_NOT_FOUND');
  }
  if (!tab?.id) throw new Error('TAB_NOT_FOUND');
  if (isUnsupportedUrl(tab.url) || isNoisyAwsConsoleUrl(tab.url)) throw new Error('UNSUPPORTED_PAGE');
  return tab;
}

async function listReadableTabs() {
  if (!(await getEnabled())) throw new Error('ACCESS_DISABLED');
  const tabs = await chrome.tabs.query({});
  return {
    tabs: tabs
      .filter((tab) => tab?.id && !isUnsupportedUrl(tab.url) && !isNoisyAwsConsoleUrl(tab.url))
      .sort((a, b) => Number(b.active) - Number(a.active) || Number(b.lastAccessed || 0) - Number(a.lastAccessed || 0))
      .slice(0, 200)
      .map((tab) => ({
        tabId: tab.id,
        windowId: tab.windowId,
        active: tab.active === true,
        pinned: tab.pinned === true,
        audible: tab.audible === true,
        discarded: tab.discarded === true,
        title: tab.title || '',
        url: sanitizeUrl(tab.url || ''),
        lastAccessed: Number(tab.lastAccessed || 0)
      }))
  };
}

function normalizeExtractedText(text) {
  return String(text || '')
    .replace(/\u00A0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+\n/g, '\n')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncateLine(text, max = 280) {
  const normalized = normalizeExtractedText(text).replace(/\n+/g, ' / ');
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

function sanitizeUrl(value) {
  try {
    const url = new URL(value);
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/token|secret|credential|authorization|api[-_]?key|access[-_]?key|signature|session|jwt|auth|code/i.test(key)) {
        url.searchParams.set(key, '[redacted]');
      }
    }
    return url.toString();
  } catch {
    return String(value || '');
  }
}

function isNoisyAwsConsoleFrame(frame) {
  const url = String(frame?.url || '');
  const text = String(frame?.text || '');

  if (isNoisyAwsConsoleUrl(url)) return true;
  if (text.startsWith('"use strict";') && text.includes('HttpIFrameScript')) return true;

  return false;
}

function isDuplicateFrameText(text, existingParts) {
  if (!text) return true;
  if (text.length < 20) return true;

  for (const part of existingParts) {
    if (part === text) return true;
    if (text.length <= 2000 && part.includes(text)) return true;
    if (part.length <= 2000 && text.includes(part)) return true;
  }

  return false;
}

function joinFrameTexts(tab, frames) {
  const usefulFrames = frames.filter((frame) => frame.text && !isNoisyAwsConsoleFrame(frame));
  const topFrame = usefulFrames.find((frame) => frame.frameId === 0 || frame.isTop);
  const sortedExtraFrames = usefulFrames
    .filter((frame) => frame !== topFrame)
    .sort((a, b) => (b.text?.length || 0) - (a.text?.length || 0));

  const parts = [];

  if (topFrame?.text) {
    parts.push(topFrame.text);
  }

  for (const frame of sortedExtraFrames) {
    if (isDuplicateFrameText(frame.text, parts)) continue;

    const label = frame.title || frame.url || `frame ${frame.frameId}`;
    parts.push(`[frame] ${truncateLine(label, 180)}\n${frame.text}`);
  }

  if (parts.length > 0) return normalizeExtractedText(parts.join('\n\n---\n\n'));

  const fallback = frames
    .filter((frame) => frame.text)
    .sort((a, b) => (b.text?.length || 0) - (a.text?.length || 0))[0];

  return fallback?.text || '';
}

function summarizeStats(frames) {
  return frames.reduce(
    (acc, frame) => {
      const stats = frame.stats || {};
      for (const key of ['buttons', 'links', 'inputs', 'headings', 'tables', 'treeItems', 'textLines']) {
        acc[key] += Number(stats[key] || 0);
      }
      return acc;
    },
    { buttons: 0, links: 0, inputs: 0, headings: 0, tables: 0, treeItems: 0, textLines: 0 }
  );
}

async function extractActiveTabTextOnce(tabId) {
  const enabled = await getEnabled();
  if (!enabled) {
    warn('extractActiveTabText blocked: ACCESS_DISABLED');
    throw new Error('ACCESS_DISABLED');
  }

  const tab = await getReadableTab(tabId);
  if (!tab?.id) {
    warn('extractActiveTabText blocked: NO_ACTIVE_TAB');
    throw new Error('NO_ACTIVE_TAB');
  }

  if (isUnsupportedUrl(tab.url)) {
    warn('extractActiveTabText blocked: UNSUPPORTED_PAGE', tab.url || '(no url)');
    throw new Error('UNSUPPORTED_PAGE');
  }

  log('extractActiveTabText start', tab.url);

  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true },
    func: () => {
      const MAX_LINES = 1200;
      const MAX_FRAME_CHARS = 70000;
      const MAX_VISITED_NODES = 50000;
      const MAX_DURATION_MS = 500;
      const startedAt = performance.now();
      const SENSITIVE_RE = /password|secret|token|credential|authorization|api[-_ ]?key|access[-_ ]?key/i;
      const INTERACTIVE_SELECTOR = 'button, a, input, textarea, select, option, [role="button"], [role="link"], [role="menuitem"]';

      const normalizeText = (value) => String(value || '')
        .replace(/\u00A0/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .replace(/\s+\n/g, '\n')
        .replace(/\n\s+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

      const oneLine = (value, max = 280) => {
        const normalized = normalizeText(value).replace(/\n+/g, ' / ');
        return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
      };

      const safeUrl = (value) => {
        try {
          const original = String(value || '');
          const url = new URL(original, location.href);
          url.hash = '';
          for (const key of [...url.searchParams.keys()]) {
            if (/token|secret|credential|authorization|api[-_]?key|access[-_]?key|signature|session|jwt|auth|code/i.test(key)) {
              url.searchParams.set(key, '[redacted]');
            }
          }
          if (original.startsWith('/') && url.origin === location.origin) {
            return `${url.pathname}${url.search}`;
          }
          return url.toString();
        } catch {
          return String(value || '');
        }
      };

      const safeAttr = (el, name) => el.getAttribute(name) || '';
      const ownText = (el) => Array.from(el.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent || '')
        .join(' ');

      const visibleCache = new WeakMap();
      const isVisibleElement = (el) => {
        if (!(el instanceof Element)) return true;
        if (visibleCache.has(el)) return visibleCache.get(el);

        let current = el;
        while (current && current instanceof Element) {
          const tag = current.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
            visibleCache.set(el, false);
            return false;
          }
          if (current.hidden || current.getAttribute('aria-hidden') === 'true' || current.hasAttribute('inert')) {
            visibleCache.set(el, false);
            return false;
          }
          const style = getComputedStyle(current);
          if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
            visibleCache.set(el, false);
            return false;
          }
          current = current.parentElement;
        }

        const rect = el.getBoundingClientRect();
        const visible = el === document.body || el === document.documentElement || rect.width > 0 || rect.height > 0;
        visibleCache.set(el, visible);
        return visible;
      };

      const labelFromReferences = (el) => {
        const labelledBy = safeAttr(el, 'aria-labelledby');
        if (!labelledBy) return '';
        const root = el.getRootNode();
        const byId = (id) => root?.getElementById?.(id) || document.getElementById(id);
        return labelledBy
          .split(/\s+/)
          .map((id) => byId(id)?.innerText || byId(id)?.textContent || '')
          .filter(Boolean)
          .join(' ');
      };

      const labelForControl = (el) => {
        if (el.labels?.length) {
          return Array.from(el.labels).map((label) => label.innerText || label.textContent || '').join(' ');
        }
        if (el.id) {
          const root = el.getRootNode();
          const label = root?.querySelector?.(`label[for="${CSS.escape(el.id)}"]`);
          if (label) return label.innerText || label.textContent || '';
        }
        return '';
      };

      const labelOf = (el) => oneLine(
        safeAttr(el, 'aria-label') ||
        labelFromReferences(el) ||
        safeAttr(el, 'title') ||
        labelForControl(el) ||
        safeAttr(el, 'placeholder') ||
        ownText(el) ||
        el.innerText ||
        safeAttr(el, 'name') ||
        el.id ||
        safeAttr(el, 'data-testid')
      );

      const treeItemLabelOf = (el) => {
        const directLink = el.querySelector(':scope > * [data-testid^="tree-link-"], :scope > * a');
        return oneLine(
          safeAttr(el, 'aria-label') ||
          safeAttr(el, 'title') ||
          directLink?.innerText ||
          ownText(el) ||
          safeAttr(el, 'data-testid')
        );
      };

      const inputValue = (el) => {
        const type = String(safeAttr(el, 'type')).toLowerCase();
        const identity = `${labelOf(el)} ${el.id || ''} ${safeAttr(el, 'name')} ${safeAttr(el, 'data-testid')} ${safeAttr(el, 'autocomplete')}`;
        if (type === 'password' || type === 'hidden' || SENSITIVE_RE.test(identity)) return '';
        const value = 'value' in el ? String(el.value || '') : el.isContentEditable ? String(el.innerText || '') : '';
        return oneLine(value, 180);
      };

      const elementIdHint = (el) => {
        const testId = safeAttr(el, 'data-testid');
        const id = el.id || '';
        if (testId && testId.length <= 80) return ` {testid=${testId}}`;
        if (id && id.length <= 80 && !/^\d+-\d+-/.test(id)) return ` {id=${id}}`;
        return '';
      };

      const lines = [];
      const lineCounts = new Map();
      const truncationReasons = new Set();
      let approxChars = 0;
      let visitedNodes = 0;
      const stats = { buttons: 0, links: 0, inputs: 0, headings: 0, tables: 0, treeItems: 0, textLines: 0 };

      const budgetExceeded = () => {
        if (lines.length >= MAX_LINES) truncationReasons.add('line-limit');
        if (approxChars >= MAX_FRAME_CHARS) truncationReasons.add('char-limit');
        if (visitedNodes >= MAX_VISITED_NODES) truncationReasons.add('node-limit');
        if (performance.now() - startedAt >= MAX_DURATION_MS) truncationReasons.add('time-limit');
        return truncationReasons.size > 0;
      };

      const add = (line) => {
        const value = oneLine(line, 360);
        if (!value || budgetExceeded()) return;
        const count = lineCounts.get(value) || 0;
        if (count >= 3) return;
        lineCounts.set(value, count + 1);
        lines.push(value);
        approxChars += value.length + 1;
      };

      const addElementLine = (el) => {
        const tag = el.tagName.toLowerCase();
        const role = safeAttr(el, 'role').toLowerCase();
        const disabled = el.disabled || safeAttr(el, 'aria-disabled') === 'true' ? ' disabled' : '';
        const selected = safeAttr(el, 'aria-selected') === 'true' || safeAttr(el, 'aria-current') ? ' selected' : '';
        const expanded = safeAttr(el, 'aria-expanded');
        const expandedSuffix = expanded ? ` expanded=${expanded}` : '';
        const checkedState = safeAttr(el, 'aria-checked');
        const checkedSuffix = checkedState ? ` checked=${checkedState}` : '';
        const required = el.required || safeAttr(el, 'aria-required') === 'true' ? ' required' : '';
        const readOnly = el.readOnly || safeAttr(el, 'aria-readonly') === 'true' ? ' readonly' : '';
        const invalid = safeAttr(el, 'aria-invalid');
        const invalidSuffix = invalid && invalid !== 'false' ? ` invalid=${invalid}` : '';
        const idHint = elementIdHint(el);

        if (/^h[1-6]$/.test(tag) || role === 'heading') {
          const label = labelOf(el);
          const rawLevel = /^h[1-6]$/.test(tag) ? Number(tag[1]) : Number(safeAttr(el, 'aria-level'));
          const level = Number.isInteger(rawLevel) && rawLevel >= 1 && rawLevel <= 6 ? rawLevel : 2;
          if (label) {
            stats.headings += 1;
            add(`${'#'.repeat(level)} ${label}`);
          }
          return true;
        }

        if (['checkbox', 'radio', 'switch', 'tab', 'option'].includes(role) && tag !== 'input') {
          const label = labelOf(el);
          if (role === 'checkbox' || role === 'radio' || role === 'switch') stats.inputs += 1;
          add(`[${role}${disabled}${selected}${checkedSuffix}${expandedSuffix}] ${label || '(unlabelled)'}${idHint}`);
          return true;
        }

        if (role === 'combobox' && tag !== 'input' && tag !== 'select') {
          stats.inputs += 1;
          add(`[combobox${disabled}${required}${readOnly}${expandedSuffix}] ${labelOf(el) || '(unlabelled)'}${idHint}`);
          return false;
        }

        if (tag === 'button' || role === 'button') {
          const label = labelOf(el);
          stats.buttons += 1;
          add(`[button${disabled}${selected}${expandedSuffix}] ${label || '(icon/button)'}${idHint}`);
          return true;
        }

        if (tag === 'a' || role === 'link') {
          const label = labelOf(el);
          const href = safeAttr(el, 'href');
          const safeHref = href ? safeUrl(href) : '';
          const safeLabel = /^https?:\/\//i.test(label) ? safeUrl(label) : label;
          if (!href && !label) return true;
          stats.links += 1;
          add(`[link${selected}] ${safeLabel || safeHref}${safeHref ? ` -> ${oneLine(safeHref, 160)}` : ''}${idHint}`);
          return true;
        }

        if (el.isContentEditable) {
          stats.inputs += 1;
          const value = inputValue(el);
          add(`[editable${disabled}${required}${readOnly}${invalidSuffix}] ${labelOf(el) || '(unlabelled)'}${value ? ` = ${value}` : ''}${idHint}`);
          return true;
        }

        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          const type = tag === 'input' ? String(safeAttr(el, 'type') || 'text').toLowerCase() : tag;
          if (type === 'hidden') return true;
          const label = labelOf(el);
          stats.inputs += 1;
          const value = inputValue(el);
          const checked = 'checked' in el && el.checked ? ' checked' : '';
          add(`[${tag}${type && type !== tag ? `:${type}` : ''}${disabled}${checked}${required}${readOnly}${invalidSuffix}] ${label || safeAttr(el, 'name') || '(unlabelled)'}${value ? ` = ${value}` : ''}${idHint}`);
          return true;
        }

        if (role === 'menuitem') {
          add(`[menuitem${disabled}${selected}] ${labelOf(el)}${idHint}`);
          return false;
        }

        if (role === 'treeitem') {
          stats.treeItems += 1;
          add(`[treeitem${selected}${expandedSuffix}] ${treeItemLabelOf(el)}${idHint}`);
          return false;
        }

        if (tag === 'table' || role === 'table' || role === 'grid') {
          stats.tables += 1;
          const caption = el.querySelector('caption')?.innerText || safeAttr(el, 'aria-label') || safeAttr(el, 'data-testid');
          const headers = Array.from(el.querySelectorAll('th, [role="columnheader"]'))
            .map((th) => oneLine(th.innerText || th.textContent, 100))
            .filter(Boolean)
            .slice(0, 16);
          add(`[table] ${caption || '(table)'}${headers.length ? ` | columns: ${headers.join(' | ')}` : ''}${idHint}`);

          const tableSelector = 'table, [role="table"], [role="grid"]';
          const rows = Array.from(el.querySelectorAll('tr, [role="row"]'))
            .filter((row) => row.closest(tableSelector) === el);
          for (const [rowIndex, row] of rows.slice(0, 100).entries()) {
            const cells = Array.from(row.querySelectorAll(':scope > th, :scope > td, :scope > [role="cell"], :scope > [role="gridcell"], :scope > [role="rowheader"], :scope > [role="columnheader"]'))
              .map((cell) => oneLine(cell.innerText || cell.textContent, 140))
              .filter(Boolean)
              .slice(0, 16);
            if (cells.length) add(`[row ${rowIndex + 1}] ${cells.join(' | ')}`);
            if (budgetExceeded()) break;
          }
          if (rows.length > 100) truncationReasons.add('table-row-limit');
          return true;
        }

        if (tag === 'summary') {
          add(`[summary] ${labelOf(el) || '(summary)'}${idHint}`);
          return true;
        }

        if (tag === 'details') {
          add(`[details expanded=${el.open ? 'true' : 'false'}] ${safeAttr(el, 'name') || ''}${idHint}`);
        }

        if (role === 'alert' || role === 'status') {
          add(`[${role}] ${labelOf(el) || oneLine(el.innerText, 240)}${idHint}`);
          return true;
        }

        if (['dialog', 'navigation', 'main', 'complementary', 'region', 'toolbar', 'radiogroup', 'listbox', 'tablist'].includes(role)) {
          const regionLabel = safeAttr(el, 'aria-label') || labelFromReferences(el) || safeAttr(el, 'data-testid');
          if (regionLabel) add(`[${role}] ${oneLine(regionLabel, 180)}${idHint}`);
        }

        return false;
      };

      const shouldSkipTextParent = (parent) => {
        if (!parent || !(parent instanceof Element)) return true;
        if (parent.closest(INTERACTIVE_SELECTOR)) return true;
        if (parent.closest('h1,h2,h3,h4,h5,h6')) return true;
        if (parent.closest('[role="treeitem"]')) return true;
        if (parent.closest('svg')) return true;
        return false;
      };

      const walk = (node) => {
        visitedNodes += 1;
        if (budgetExceeded()) return;

        if (node.nodeType === Node.TEXT_NODE) {
          const parent = node.parentElement;
          if (!parent || !isVisibleElement(parent) || shouldSkipTextParent(parent)) return;
          const text = oneLine(node.textContent || '');
          if (text && text.length >= 2) {
            stats.textLines += 1;
            add(`[text] ${text}`);
          }
          return;
        }

        if (node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
          for (const child of node.childNodes) {
            walk(child);
            if (budgetExceeded()) break;
          }
          return;
        }

        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const el = node;
        if (!isVisibleElement(el)) return;

        const tag = el.tagName.toLowerCase();
        if (['script', 'style', 'noscript', 'template', 'svg', 'path'].includes(tag)) return;

        const skipChildren = addElementLine(el);
        if (!skipChildren) {
          for (const child of el.childNodes) {
            walk(child);
            if (budgetExceeded()) break;
          }
        }

        if (!budgetExceeded() && el.shadowRoot) {
          walk(el.shadowRoot);
        }
      };

      walk(document.body || document.documentElement);
      budgetExceeded();

      let fallbackText = '';
      if (lines.length === 0 && !truncationReasons.has('time-limit') && !truncationReasons.has('node-limit')) {
        const fullFallback = normalizeText(document.body?.innerText || '');
        fallbackText = fullFallback.slice(0, MAX_FRAME_CHARS);
        if (fullFallback.length > fallbackText.length) truncationReasons.add('fallback-char-limit');
      }

      const header = [`[page] ${document.title || '(untitled)'}`, `[url] ${safeUrl(location.href)}`];
      const text = normalizeText([...header, ...(lines.length ? lines : [fallbackText])].join('\n'));
      if (text.length >= MAX_FRAME_CHARS) truncationReasons.add('char-limit');

      return {
        url: safeUrl(location.href),
        title: document.title,
        isTop: window.self === window.top,
        text,
        stats,
        visitedNodes,
        durationMs: Math.round(performance.now() - startedAt),
        truncationReasons: [...truncationReasons],
        truncated: truncationReasons.size > 0
      };
    }
  });

  const frames = (results || [])
    .filter((item) => item?.result)
    .map((item) => ({
      frameId: item.frameId,
      url: item.result.url || '',
      title: item.result.title || '',
      isTop: !!item.result.isTop,
      text: normalizeExtractedText(item.result.text || ''),
      stats: item.result.stats || {},
      visitedNodes: Number(item.result.visitedNodes || 0),
      durationMs: Number(item.result.durationMs || 0),
      truncationReasons: Array.isArray(item.result.truncationReasons) ? item.result.truncationReasons : [],
      truncated: !!item.result.truncated
    }));

  const usefulFrames = frames.filter((frame) => frame.text && !isNoisyAwsConsoleFrame(frame));
  const truncationReasons = [...new Set(usefulFrames.flatMap((frame) => frame.truncationReasons))];
  const joinedText = joinFrameTexts(tab, frames);
  const text = joinedText.slice(0, MAX_SNAPSHOT_CHARS);
  if (joinedText.length > text.length) truncationReasons.push('snapshot-char-limit');
  const capturedAt = new Date().toISOString();
  const snapshotId = crypto.randomUUID();
  const payload = {
    snapshotId,
    tabId: tab.id,
    windowId: tab.windowId,
    capturedAt,
    expiresAt: new Date(Date.now() + TEXT_SNAPSHOT_TTL_MS).toISOString(),
    url: sanitizeUrl(tab.url),
    title: tab.title || frames.find((frame) => frame.isTop)?.title || '',
    text,
    textMode: 'accessibility-outline-v2',
    frameCount: frames.length,
    usefulFrameCount: usefulFrames.length,
    skippedNoisyFrameCount: frames.filter(isNoisyAwsConsoleFrame).length,
    truncated: usefulFrames.some((frame) => frame.truncated) || joinedText.length > text.length,
    truncationReasons,
    extraction: {
      visitedNodes: usefulFrames.reduce((sum, frame) => sum + frame.visitedNodes, 0),
      durationMs: usefulFrames.reduce((sum, frame) => sum + frame.durationMs, 0)
    },
    stats: summarizeStats(usefulFrames)
  };

  log(
    'extractActiveTabText done',
    payload.url,
    `len=${payload.text?.length || 0}`,
    `mode=${payload.textMode}`,
    `frames=${payload.frameCount}`,
    `skipped=${payload.skippedNoisyFrameCount}`
  );
  return payload;
}

function cleanupTextSnapshots() {
  textSnapshots.cleanup();
}

function cacheTextSnapshot(payload, ownerClientId) {
  textSnapshots.set(payload, ownerClientId);
}

async function extractActiveTabText(tabId, ownerClientId = LOCAL_CAPTURE_OWNER) {
  const tabKey = tabId === undefined || tabId === null ? 'active' : `tab:${tabId}`;
  const key = `${ownerClientId}:${tabKey}`;
  const existing = extractionPromises.get(key);
  if (existing) {
    log('joining extraction already in progress', key);
    return existing;
  }

  const promise = extractActiveTabTextOnce(tabId);
  extractionPromises.set(key, promise);
  try {
    return await promise;
  } finally {
    extractionPromises.delete(key);
  }
}

async function readTabText(options = {}) {
  if (!(await getEnabled())) throw new Error('ACCESS_DISABLED');
  cleanupTextSnapshots();

  const requestedSnapshotId = typeof options.snapshotId === 'string' ? options.snapshotId.trim() : '';
  let snapshot;
  if (requestedSnapshotId) {
    snapshot = textSnapshots.get(requestedSnapshotId);
    if (!snapshot) throw new Error('SNAPSHOT_EXPIRED');
    if (options.tabId !== undefined && Number(options.tabId) !== snapshot.tabId) {
      throw new Error('SNAPSHOT_TAB_MISMATCH');
    }
    const ownerClientId = options.clientId || LOCAL_CAPTURE_OWNER;
    if (snapshot.ownerClientId !== ownerClientId) throw new Error('SNAPSHOT_NOT_OWNED');
  } else {
    snapshot = await extractActiveTabText(options.tabId, options.clientId || LOCAL_CAPTURE_OWNER);
    cacheTextSnapshot(snapshot, options.clientId || LOCAL_CAPTURE_OWNER);
  }

  const offset = Math.min(Math.max(Number.isInteger(options.offset) ? options.offset : 0, 0), snapshot.text.length);
  const maxChars = Math.min(Math.max(Number.isInteger(options.maxChars) ? options.maxChars : 40000, 1000), 100000);
  const text = snapshot.text.slice(offset, offset + maxChars);
  const nextOffset = offset + text.length < snapshot.text.length ? offset + text.length : undefined;
  const { expiresAtMs: _expiresAtMs, ownerClientId: _ownerClientId, ...metadata } = snapshot;

  return {
    ...metadata,
    text,
    sourceTextLength: snapshot.text.length,
    offset,
    returnedCharacters: text.length,
    nextOffset
  };
}

async function requireReadableTab(tabId) {
  const enabled = await getEnabled();
  if (!enabled) throw new Error('ACCESS_DISABLED');

  const tab = tabId === undefined || tabId === null ? await getActiveTab() : await getReadableTab(tabId);
  if (!tab?.id) throw new Error('NO_ACTIVE_TAB');
  if (isUnsupportedUrl(tab.url)) throw new Error('UNSUPPORTED_PAGE');
  return tab;
}

async function requireReadableActiveTab() {
  return requireReadableTab(undefined);
}

async function extractActiveTabImages(tabId) {
  const tab = await requireReadableTab(tabId);
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true },
    func: () => {
      const MAX_IMAGES = 250;
      const safeUrl = (value) => {
        try {
          const original = String(value || '');
          const url = new URL(original, location.href);
          url.hash = '';
          for (const key of [...url.searchParams.keys()]) {
            if (/token|secret|credential|authorization|api[-_]?key|access[-_]?key|signature|session|jwt|auth|code/i.test(key)) {
              url.searchParams.set(key, '[redacted]');
            }
          }
          if (original.startsWith('/') && url.origin === location.origin) return `${url.pathname}${url.search}`;
          return url.toString();
        } catch {
          return String(value || '').slice(0, 500);
        }
      };
      const oneLine = (value, max = 300) => {
        const normalized = String(value || '').replace(/\s+/g, ' ').trim();
        return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
      };
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };

      const allImages = Array.from(document.images);
      const images = allImages.slice(0, MAX_IMAGES).map((image, index) => {
        const rect = image.getBoundingClientRect();
        const figure = image.closest('figure');
        const caption = figure?.querySelector('figcaption')?.innerText || image.parentElement?.getAttribute('aria-label') || '';
        const source = image.currentSrc || image.src || '';
        return {
          index,
          alt: oneLine(image.alt),
          title: oneLine(image.title),
          caption: oneLine(caption),
          src: source.startsWith('data:') ? '[data URL]' : safeUrl(source),
          naturalWidth: Number(image.naturalWidth || 0),
          naturalHeight: Number(image.naturalHeight || 0),
          displayWidth: Math.round(rect.width),
          displayHeight: Math.round(rect.height),
          pageX: Math.round(rect.left + window.scrollX),
          pageY: Math.round(rect.top + window.scrollY),
          inViewport: rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth,
          visible: visible(image),
          complete: !!image.complete
        };
      });

      return {
        url: safeUrl(location.href),
        title: document.title,
        isTop: window.self === window.top,
        images,
        imageCount: allImages.length,
        truncated: allImages.length > MAX_IMAGES
      };
    }
  });

  const frames = (results || []).filter((item) => item?.result).map((item) => ({
    frameId: item.frameId,
    ...item.result
  }));
  const images = frames.flatMap((frame) => (frame.images || []).map((image) => ({
    frameId: frame.frameId,
    frameUrl: frame.url,
    ...image
  })));

  return {
    url: sanitizeUrl(tab.url),
    title: tab.title || '',
    images,
    imageCount: frames.reduce((sum, frame) => sum + Number(frame.imageCount || 0), 0),
    returnedImageCount: images.length,
    frameCount: frames.length,
    truncated: frames.some((frame) => frame.truncated)
  };
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function extractActiveTabImage(frameId, imageIndex, tabId) {
  const tab = await requireReadableTab(tabId);
  if (!Number.isInteger(frameId) || frameId < 0 || !Number.isInteger(imageIndex) || imageIndex < 0) {
    throw new Error('INVALID_IMAGE_SELECTOR');
  }

  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [frameId] },
    args: [imageIndex],
    func: (index) => {
      const image = document.images[index];
      if (!image) return null;
      return {
        src: image.currentSrc || image.src || '',
        alt: String(image.alt || '').replace(/\s+/g, ' ').trim().slice(0, 500),
        naturalWidth: Number(image.naturalWidth || 0),
        naturalHeight: Number(image.naturalHeight || 0)
      };
    }
  });
  const selected = results?.[0]?.result;
  if (!selected?.src) throw new Error('IMAGE_NOT_FOUND');

  const response = await fetch(selected.src, { credentials: 'omit', cache: 'force-cache' });
  if (!response.ok) throw new Error(`IMAGE_FETCH_HTTP_${response.status}`);
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > 12 * 1024 * 1024) throw new Error('IMAGE_TOO_LARGE');

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error('IMAGE_EMPTY');
  if (bytes.length > 12 * 1024 * 1024) throw new Error('IMAGE_TOO_LARGE');

  const mimeType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)) {
    throw new Error(`UNSUPPORTED_IMAGE_TYPE:${mimeType || 'unknown'}`);
  }

  return {
    url: sanitizeUrl(tab.url),
    title: tab.title || '',
    frameId,
    index: imageIndex,
    alt: selected.alt,
    width: selected.naturalWidth,
    height: selected.naturalHeight,
    mimeType,
    byteLength: bytes.length,
    data: bytesToBase64(bytes)
  };
}

async function captureActiveTab(tabId) {
  const tab = await requireReadableTab(tabId);
  if (tabId !== undefined && tabId !== null && tab.active !== true) throw new Error('SELECTED_TAB_NOT_ACTIVE');
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  const match = /^data:(image\/png);base64,(.+)$/.exec(dataUrl || '');
  if (!match) throw new Error('SCREENSHOT_CAPTURE_FAILED');
  return {
    url: sanitizeUrl(tab.url),
    title: tab.title || '',
    mimeType: match[1],
    byteLength: Math.floor(match[2].length * 3 / 4),
    data: match[2]
  };
}

async function startActiveTabNetworkCapture(options = {}, tabId, ownerClientId = LOCAL_CAPTURE_OWNER) {
  const tab = await requireReadableTab(tabId);
  return startNetworkCapture(tab, { ...options, ownerClientId });
}

function sendBridge(payload) {
  if (bridgeAuthenticated && bridgeSocket && bridgeSocket.readyState === WebSocket.OPEN) {
    bridgeSocket.send(JSON.stringify(payload));
    return true;
  }

  warn('sendBridge skipped: socket not open', payload?.type);
  return false;
}

async function bridgeStatusPayload() {
  return {
    type: 'STATE',
    enabled: await getEnabled(),
    connectionState: bridgeConnectionState,
    authenticated: bridgeAuthenticated,
    paired: !!(await getPairingToken()),
    lastError: lastBridgeError
  };
}

async function updateActionBadge(enabled) {
  const accessEnabled = typeof enabled === 'boolean' ? enabled : await getEnabled();
  const connected = bridgeConnectionState === 'connected';
  const text = accessEnabled ? (connected ? 'ON' : '!') : '';
  const color = connected ? '#16803a' : '#b45309';
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
  await chrome.action.setTitle({
    title: !accessEnabled
      ? 'Agent access: OFF'
      : connected
        ? 'Agent access: ON — bridge connected'
        : `Agent access: ON — ${bridgeConnectionState}`
  });
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function sendOnSocket(socket, payload) {
  if (socket !== bridgeSocket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(payload));
  return true;
}

async function probeBridge(token) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(BRIDGE_HTTP_STATUS_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      cache: 'no-store',
      signal: controller.signal
    });
    if (response.status === 401) throw new Error('PAIRING_TOKEN_REJECTED');
    if (!response.ok) return false;
    const status = await response.json().catch(() => null);
    if (status?.bridgeProtocolVersion !== BRIDGE_PROTOCOL_VERSION) throw new Error('BRIDGE_UPDATE_REQUIRED');
    return true;
  } catch (error) {
    if (error?.message === 'PAIRING_TOKEN_REJECTED' || error?.message === 'BRIDGE_UPDATE_REQUIRED') throw error;
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

function closeBridgeSocket(reason = 'manual_close') {
  clearReconnectTimer();
  chrome.alarms.clear(RECONNECT_ALARM).catch(() => {});

  const socket = bridgeSocket;
  bridgeSocket = null;
  bridgeAuthenticated = false;
  bridgeConnectionState = reason === 'disabled' ? 'disabled' : reason === 'unpaired' ? 'unpaired' : 'disconnected';
  if (socket) {
    try {
      socket.close();
    } catch (error) {
      warn('closeBridgeSocket error', error?.message || String(error));
    }
  }

  updateActionBadge().catch(() => {});
  log('bridge socket closed', reason);
}

async function ensureBridgeConnection() {
  const enabled = await getEnabled();
  log('ensureBridgeConnection', { enabled, state: bridgeConnectionState, socketState: bridgeSocket?.readyState ?? null });

  if (!enabled) {
    closeBridgeSocket('disabled');
    reconnectDelayMs = RECONNECT_BASE_MS;
    lastBridgeError = null;
    return;
  }

  const pairingToken = await getPairingToken();
  if (!pairingToken) {
    closeBridgeSocket('unpaired');
    lastBridgeError = 'Pairing token is required';
    return;
  }

  if (bridgeSocket && (bridgeSocket.readyState === WebSocket.OPEN || bridgeSocket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (bridgeConnectionState === 'probing') return;

  clearReconnectTimer();
  bridgeConnectionState = 'probing';
  await updateActionBadge(enabled).catch(() => {});
  try {
    if (!(await probeBridge(pairingToken))) {
      bridgeConnectionState = 'disconnected';
      lastBridgeError = 'Local bridge is not running';
      await updateActionBadge(enabled).catch(() => {});
      await scheduleReconnect();
      return;
    }
  } catch (error) {
    bridgeConnectionState = error?.message === 'PAIRING_TOKEN_REJECTED' ? 'auth-failed' : 'update-required';
    lastBridgeError = error?.message || String(error);
    await updateActionBadge(enabled).catch(() => {});
    return;
  }

  let socket;
  try {
    socket = new WebSocket(BRIDGE_WS_URL);
    bridgeSocket = socket;
    bridgeConnectionState = 'connecting';
    lastBridgeError = null;
    updateActionBadge(enabled).catch(() => {});
    log('bridge socket connecting', BRIDGE_WS_URL);
  } catch (error) {
    bridgeConnectionState = 'disconnected';
    lastBridgeError = error?.message || String(error);
    err('bridge socket create failed', lastBridgeError);
    await scheduleReconnect();
    return;
  }

  let authTimer = null;
  socket.addEventListener('open', async () => {
    if (socket !== bridgeSocket) return;
    bridgeAuthenticated = false;
    bridgeConnectionState = 'authenticating';
    lastBridgeError = null;
    await updateActionBadge(enabled).catch(() => {});
    log('bridge socket open; authenticating');
    const browser = await getBrowserIdentity();
    sendOnSocket(socket, {
      type: 'AUTH',
      token: pairingToken,
      extensionId: chrome.runtime.id,
      version: chrome.runtime.getManifest().version,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      browser
    });
    authTimer = setTimeout(() => {
      if (socket === bridgeSocket && !bridgeAuthenticated) {
        lastBridgeError = 'Bridge authentication timed out';
        socket.close(4003, 'AUTH_TIMEOUT');
      }
    }, BRIDGE_AUTH_TIMEOUT_MS);
  });

  socket.addEventListener('message', async (event) => {
    if (socket !== bridgeSocket) return;
    try {
      if (typeof event.data !== 'string' || event.data.length > 1024 * 1024) {
        throw new Error('INVALID_MESSAGE_SIZE');
      }
      const message = JSON.parse(event.data);
      if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
        throw new Error('INVALID_MESSAGE');
      }

      if (message.type === 'AUTH_OK') {
        if (message.protocolVersion !== BRIDGE_PROTOCOL_VERSION) {
          bridgeConnectionState = 'update-required';
          lastBridgeError = 'BRIDGE_UPDATE_REQUIRED';
          socket.close(4004, 'BRIDGE_UPDATE_REQUIRED');
          return;
        }
        if (authTimer) {
          clearTimeout(authTimer);
          authTimer = null;
        }
        bridgeAuthenticated = true;
        reconnectDelayMs = RECONNECT_BASE_MS;
        bridgeConnectionState = 'connected';
        lastBridgeError = null;
        await chrome.alarms.clear(RECONNECT_ALARM).catch(() => {});
        await updateActionBadge(enabled).catch(() => {});
        log('bridge authenticated');
        sendOnSocket(socket, {
          type: 'HELLO',
          role: 'extension',
          version: chrome.runtime.getManifest().version,
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          browser: await getBrowserIdentity(),
          capabilities: [
            'accessibility-outline-v2',
            'tab-snapshots-v1',
            'tab-list-v1',
            'multi-browser-routing-v1',
            'shadow-dom',
            'safe-urls',
            'image-inventory-v1',
            'image-fetch-v1',
            'visible-tab-screenshot-v1',
            'active-tab-network-inspector-v1'
          ]
        });
        sendOnSocket(socket, await bridgeStatusPayload());
        return;
      }
      if (message.type === 'AUTH_ERROR') {
        bridgeConnectionState = 'auth-failed';
        lastBridgeError = message.error || 'AUTH_FAILED';
        socket.close(4003, 'AUTH_FAILED');
        return;
      }
      if (!bridgeAuthenticated) throw new Error('MESSAGE_BEFORE_AUTH');

      if (
        [
          'GET_ACTIVE_TAB_TEXT',
          'GET_TABS',
          'GET_TAB_TEXT',
          'GET_ACTIVE_TAB_IMAGES',
          'GET_ACTIVE_TAB_IMAGE',
          'CAPTURE_ACTIVE_TAB',
          'START_NETWORK_CAPTURE',
          'GET_NETWORK_CAPTURE_STATUS',
          'GET_NETWORK_REQUESTS',
          'GET_NETWORK_EXCHANGE',
          'STOP_NETWORK_CAPTURE'
        ].includes(message.type)
      ) {
        const id = typeof message.id === 'string' ? message.id : null;
        if (!id) throw new Error('INVALID_REQUEST_ID');

        try {
          let payload;
          if (message.type === 'GET_ACTIVE_TAB_TEXT') payload = await extractActiveTabText(message.tabId === undefined ? undefined : Number(message.tabId), message.clientId || LOCAL_CAPTURE_OWNER);
          if (message.type === 'GET_TABS') payload = await listReadableTabs();
          if (message.type === 'GET_TAB_TEXT') {
            payload = await readTabText({
              tabId: message.tabId === undefined ? undefined : Number(message.tabId),
              snapshotId: message.snapshotId,
              offset: Number(message.offset),
              maxChars: Number(message.maxChars),
              clientId: message.clientId || LOCAL_CAPTURE_OWNER
            });
          }
          if (message.type === 'GET_ACTIVE_TAB_IMAGES') payload = await extractActiveTabImages(message.tabId === undefined ? undefined : Number(message.tabId));
          if (message.type === 'GET_ACTIVE_TAB_IMAGE') payload = await extractActiveTabImage(Number(message.frameId), Number(message.index), message.tabId === undefined ? undefined : Number(message.tabId));
          if (message.type === 'CAPTURE_ACTIVE_TAB') payload = await captureActiveTab(message.tabId === undefined ? undefined : Number(message.tabId));
          if (message.type === 'START_NETWORK_CAPTURE') payload = await startActiveTabNetworkCapture(message.options, message.tabId === undefined ? undefined : Number(message.tabId), message.clientId);
          if (message.type === 'GET_NETWORK_CAPTURE_STATUS') payload = networkCaptureStatus(message.clientId);
          if (message.type === 'GET_NETWORK_REQUESTS') payload = listNetworkRequests(message.options, message.clientId);
          if (message.type === 'GET_NETWORK_EXCHANGE') payload = await getNetworkExchange(String(message.requestId || ''), message.options, message.clientId);
          if (message.type === 'STOP_NETWORK_CAPTURE') payload = await stopNetworkCapture('manual', message.clientId);
          sendOnSocket(socket, { type: 'RESPONSE', id, ok: true, ...payload });
        } catch (error) {
          sendOnSocket(socket, { type: 'RESPONSE', id, ok: false, error: error?.message || String(error) });
        }
      } else if (message.type === 'GET_STATE') {
        sendOnSocket(socket, await bridgeStatusPayload());
      } else if (message.type === 'PING') {
        sendOnSocket(socket, { type: 'PONG', ts: Date.now() });
      }
    } catch (error) {
      warn('bridge malformed message', error?.message || String(error));
    }
  });

  socket.addEventListener('error', () => {
    if (socket !== bridgeSocket) return;
    bridgeAuthenticated = false;
    lastBridgeError = 'WebSocket connection error';
    bridgeConnectionState = 'disconnected';
    updateActionBadge(enabled).catch(() => {});
    try {
      socket.close();
    } catch {
      // close event normally owns reconnection
    }
  });

  socket.addEventListener('close', async (event) => {
    if (authTimer) {
      clearTimeout(authTimer);
      authTimer = null;
    }
    if (socket !== bridgeSocket) return;
    bridgeSocket = null;
    bridgeAuthenticated = false;
    if (!['auth-failed', 'update-required'].includes(bridgeConnectionState)) bridgeConnectionState = 'disconnected';
    lastBridgeError = event.reason || lastBridgeError || `WebSocket closed (${event.code})`;
    await updateActionBadge(enabled).catch(() => {});
    warn('bridge disconnected', lastBridgeError);
    await scheduleReconnect();
  });
}

async function scheduleReconnect() {
  const enabled = await getEnabled();
  if (!enabled) {
    log('scheduleReconnect skipped: disabled');
    return;
  }

  clearReconnectTimer();
  const jitter = 0.85 + Math.random() * 0.3;
  const delay = Math.round(reconnectDelayMs * jitter);
  log('scheduleReconnect', `${delay}ms`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureBridgeConnection().catch((error) => {
      err('ensureBridgeConnection failed in reconnect', error?.message || String(error));
    });
  }, delay);

  await chrome.alarms.create(RECONNECT_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_MS);
}

async function initializeDefaults() {
  await getBrowserIdentity();
  const data = await chrome.storage.local.get(STORAGE_KEY);
  if (typeof data[STORAGE_KEY] !== 'boolean') {
    await chrome.storage.local.set({ [STORAGE_KEY]: DEFAULT_ENABLED });
    log('initializeDefaults set default', DEFAULT_ENABLED);
  } else {
    log('initializeDefaults existing value', data[STORAGE_KEY]);
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  log('onInstalled');
  await initializeDefaults();
  await ensureBridgeConnection();
});

chrome.runtime.onStartup.addListener(async () => {
  log('onStartup');
  await initializeDefaults();
  await ensureBridgeConnection();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== RECONNECT_ALARM) return;
  ensureBridgeConnection().catch((error) => {
    err('ensureBridgeConnection from alarm failed', error?.message || String(error));
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || (!changes[STORAGE_KEY] && !changes[PAIRING_TOKEN_KEY] && !changes[BROWSER_LABEL_KEY])) return;

  if (changes[PAIRING_TOKEN_KEY]) {
    log('storage change', PAIRING_TOKEN_KEY, { paired: typeof changes[PAIRING_TOKEN_KEY].newValue === 'string' });
    closeBridgeSocket('pairing_changed');
  }
  if (changes[BROWSER_LABEL_KEY]) {
    log('storage change', BROWSER_LABEL_KEY);
    closeBridgeSocket('browser_label_changed');
  }
  if (changes[STORAGE_KEY]) {
    log('storage change', STORAGE_KEY, changes[STORAGE_KEY]);
    if (changes[STORAGE_KEY].newValue !== true) {
      stopNetworkCapture().catch((error) => {
        err('stopNetworkCapture on access disable failed', error?.message || String(error));
      });
    }
  }

  ensureBridgeConnection().catch((error) => {
    err('ensureBridgeConnection on storage change failed', error?.message || String(error));
  });

  bridgeStatusPayload().then(sendBridge).catch((error) => {
    err('bridgeStatusPayload send failed', error?.message || String(error));
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (!message || typeof message !== 'object') {
      throw new Error('INVALID_MESSAGE');
    }

    log('runtime message', message.type || '(no type)');

    switch (message.type) {
      case 'GET_ENABLED': {
        const enabled = await getEnabled();
        sendResponse({ ok: true, enabled });
        return;
      }
      case 'SET_ENABLED': {
        const enabled = await setEnabled(message.enabled);
        await ensureBridgeConnection();
        sendResponse({ ok: true, enabled });
        return;
      }
      case 'GET_PAIRING_STATUS': {
        sendResponse({ ok: true, paired: !!(await getPairingToken()) });
        return;
      }
      case 'GET_BROWSER_IDENTITY': {
        sendResponse({ ok: true, ...(await getBrowserIdentity()) });
        return;
      }
      case 'SET_BROWSER_LABEL': {
        sendResponse({ ok: true, ...(await setBrowserLabel(message.label)) });
        return;
      }
      case 'SET_PAIRING_TOKEN': {
        const paired = await setPairingToken(message.token);
        sendResponse({ ok: true, paired });
        return;
      }
      case 'GET_ACTIVE_TAB_TEXT': {
        const payload = await extractActiveTabText();
        sendResponse({ ok: true, ...payload });
        return;
      }
      case 'GET_TABS': {
        sendResponse({ ok: true, ...(await listReadableTabs()) });
        return;
      }
      case 'GET_TAB_TEXT': {
        sendResponse({
          ok: true,
          ...(await readTabText({
            tabId: message.tabId === undefined ? undefined : Number(message.tabId),
            snapshotId: message.snapshotId,
            offset: Number(message.offset),
            maxChars: Number(message.maxChars),
            clientId: LOCAL_CAPTURE_OWNER
          }))
        });
        return;
      }
      case 'GET_ACTIVE_TAB_IMAGES': {
        sendResponse({ ok: true, ...(await extractActiveTabImages()) });
        return;
      }
      case 'GET_ACTIVE_TAB_IMAGE': {
        sendResponse({ ok: true, ...(await extractActiveTabImage(Number(message.frameId), Number(message.index))) });
        return;
      }
      case 'CAPTURE_ACTIVE_TAB': {
        sendResponse({ ok: true, ...(await captureActiveTab()) });
        return;
      }
      case 'START_NETWORK_CAPTURE': {
        sendResponse({ ok: true, ...(await startActiveTabNetworkCapture(message.options, undefined, LOCAL_CAPTURE_OWNER)) });
        return;
      }
      case 'GET_NETWORK_CAPTURE_STATUS': {
        sendResponse({ ok: true, ...networkCaptureStatus(LOCAL_CAPTURE_OWNER) });
        return;
      }
      case 'GET_NETWORK_REQUESTS': {
        sendResponse({ ok: true, ...listNetworkRequests(message.options, LOCAL_CAPTURE_OWNER) });
        return;
      }
      case 'GET_NETWORK_EXCHANGE': {
        sendResponse({ ok: true, ...(await getNetworkExchange(String(message.requestId || ''), message.options, LOCAL_CAPTURE_OWNER)) });
        return;
      }
      case 'STOP_NETWORK_CAPTURE': {
        sendResponse({ ok: true, ...(await stopNetworkCapture('manual', LOCAL_CAPTURE_OWNER)) });
        return;
      }
      case 'TEST_ACTIVE_TAB': {
        const payload = await extractActiveTabText();
        const { text, ...metadata } = payload;
        sendResponse({ ok: true, ...metadata, textLength: text.length });
        return;
      }
      case 'GET_BRIDGE_STATUS': {
        await ensureBridgeConnection();
        sendResponse({
          ok: true,
          connected: bridgeAuthenticated && !!bridgeSocket && bridgeSocket.readyState === WebSocket.OPEN,
          authenticated: bridgeAuthenticated,
          paired: !!(await getPairingToken()),
          connectionState: bridgeConnectionState,
          lastError: lastBridgeError
        });
        return;
      }
      case 'GET_ACTIVE_TAB_INFO': {
        sendResponse({ ok: true, ...(await getActiveTabInfo()) });
        return;
      }
      default:
        throw new Error('UNKNOWN_MESSAGE_TYPE');
    }
  })().catch((error) => {
    err('runtime message error', error?.message || String(error));
    sendResponse({
      ok: false,
      error: error?.message || String(error)
    });
  });

  return true;
});

initializeDefaults()
  .then(async () => {
    await updateActionBadge();
    return ensureBridgeConnection();
  })
  .catch((error) => {
    err('startup initialization failed', error?.message || String(error));
  });
