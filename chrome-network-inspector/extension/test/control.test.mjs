import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPermissionsGuard } from '../core/permissions-guard.js';
import { createTabLockManager } from '../core/tab-lock-manager.js';
import { createPageController } from '../control/page-controller.js';
import { createTabController } from '../control/tab-controller.js';
import { createWindowController } from '../control/window-controller.js';
import { performDomInteraction } from '../injected/dom-interactor.js';
import { createScreenshotCapturer } from '../inspection/screenshot.js';
import { createTabResolver } from '../inspection/tab-resolver.js';
import { SnapshotStore } from '../inspection/snapshot-store.js';

function createEventSlot() {
  const listeners = new Set();
  return {
    addListener(fn) { listeners.add(fn); },
    removeListener(fn) { listeners.delete(fn); },
    emit(...args) { for (const fn of [...listeners]) fn(...args); },
    get size() { return listeners.size; },
  };
}

function createBrowserMock({ initialTabs = [], initialWindows = [], groupThrows = false, hasTabGroups = true } = {}) {
  let nextTabId = 100;
  let nextWindowId = 10;
  let nextGroupId = 500;
  const tabs = new Map(initialTabs.map((t) => [t.id, { ...t }]));
  const windows = new Map(initialWindows.map((w) => [w.id, { ...w }]));
  const groups = new Map();
  const onUpdated = createEventSlot();
  const onRemoved = createEventSlot();

  const tabsApi = {
    onUpdated,
    onRemoved,
    async get(id) {
      const tab = tabs.get(id);
      if (!tab) throw new Error('No tab with id');
      return { ...tab };
    },
    async query(filter = {}) {
      return [...tabs.values()]
        .filter((t) => (filter.windowId === undefined ? true : t.windowId === filter.windowId))
        .map((t) => ({ ...t }));
    },
    async create(props) {
      const id = nextTabId++;
      const tab = {
        id,
        windowId: props.windowId ?? 1,
        active: props.active === true,
        pinned: props.pinned === true,
        status: 'complete',
        title: `Title ${id}`,
        url: props.url || 'about:blank',
      };
      tabs.set(id, tab);
      return { ...tab };
    },
    async update(id, patch) {
      const tab = tabs.get(id);
      if (!tab) throw new Error('No tab with id');
      if (patch.url !== undefined) tab.url = patch.url;
      if (patch.active !== undefined) tab.active = patch.active;
      if (patch.pinned !== undefined) tab.pinned = patch.pinned;
      if (patch.muted !== undefined) tab.mutedInfo = { muted: patch.muted };
      return { ...tab };
    },
    async reload(id) {
      if (!tabs.has(id)) throw new Error('No tab with id');
    },
    async goBack(id) {
      const tab = tabs.get(id);
      if (!tab) throw new Error('No tab with id');
      tab.url = 'https://example.com/prev';
    },
    async goForward(id) {
      const tab = tabs.get(id);
      if (!tab) throw new Error('No tab with id');
      tab.url = 'https://example.com/next';
    },
    async remove(id) {
      if (!tabs.has(id)) throw new Error('No tab with id');
      tabs.delete(id);
      onRemoved.emit(id);
    },
    group: hasTabGroups
      ? async ({ tabIds, groupId }) => {
          if (groupThrows) throw new Error('tabGroups unavailable');
          const resolvedId = groupId ?? nextGroupId++;
          const list = groups.get(resolvedId)?.tabIds || [];
          list.push(...(Array.isArray(tabIds) ? tabIds : [tabIds]));
          groups.set(resolvedId, { ...(groups.get(resolvedId) || { id: resolvedId }), tabIds: list });
          return resolvedId;
        }
      : undefined,
  };

  const tabGroupsApi = hasTabGroups
    ? {
        async query({ title }) {
          return [...groups.values()].filter((g) => g.title === title);
        },
        async update(groupId, props) {
          const existing = groups.get(groupId) || { id: groupId };
          groups.set(groupId, { ...existing, ...props });
          return groups.get(groupId);
        },
      }
    : undefined;

  const windowsApi = {
    async getAll({ populate } = {}) {
      return [...windows.values()].map((win) => ({
        ...win,
        ...(populate
          ? { tabs: [...tabs.values()].filter((t) => t.windowId === win.id).map((t) => ({ ...t })) }
          : {}),
      }));
    },
    async get(id, { populate } = {}) {
      const win = windows.get(id);
      if (!win) throw new Error('No window with id');
      return {
        ...win,
        ...(populate
          ? { tabs: [...tabs.values()].filter((t) => t.windowId === id).map((t) => ({ ...t })) }
          : {}),
      };
    },
    async create(props = {}) {
      const id = nextWindowId++;
      const urls = Array.isArray(props.url)
        ? props.url
        : typeof props.url === 'string'
          ? [props.url]
          : ['about:blank'];
      const win = {
        id,
        focused: props.focused !== false,
        incognito: props.incognito === true,
        type: props.type || 'normal',
        state: props.state || 'normal',
      };
      windows.set(id, win);
      const createdTabs = [];
      for (const u of urls) {
        const created = await tabsApi.create({ windowId: id, url: u, active: createdTabs.length === 0 });
        createdTabs.push(created);
      }
      return { ...win, tabs: createdTabs };
    },
    async update(id, patch) {
      const win = windows.get(id);
      if (!win) throw new Error('No window with id');
      Object.assign(win, patch);
      return { ...win };
    },
    async remove(id) {
      if (!windows.has(id)) throw new Error('No window with id');
      windows.delete(id);
      for (const [tabId, tab] of [...tabs.entries()]) {
        if (tab.windowId === id) tabs.delete(tabId);
      }
    },
  };

  return { tabs, windows, groups, tabsApi, tabGroupsApi, windowsApi };
}

test('openTab defaults active=false, acquires agent lease, groups tab, and gracefully tolerates tabGroups failure', async () => {
  const mock = createBrowserMock({ initialWindows: [{ id: 1, focused: true }] });
  const lockManager = createTabLockManager();
  const permissionsGuard = createPermissionsGuard({
    getSettings: async () => ({ accessMode: 'tab-control' }),
    lockManager,
  });
  const tabController = createTabController({
    tabsApi: mock.tabsApi,
    windowsApi: mock.windowsApi,
    tabGroupsApi: mock.tabGroupsApi,
    permissionsGuard,
    lockManager,
  });

  const opened = await tabController.openTab({
    clientId: 'pi-session-1234567890',
    url: 'https://example.com/docs',
  });

  assert.equal(opened.active, false);
  assert.equal(opened.tab, undefined);
  assert.equal(opened.lock.locked, true);
  assert.equal(opened.lock.createdByAgent, true);
  assert.equal(opened.lock.ownedByCurrentClient, true);
  assert.ok(opened.groupId);
  assert.equal(mock.groups.get(opened.groupId).title, 'Pi · pi-session-1');

  // Now verify fallback when tabGroups throws
  const failingMock = createBrowserMock({ groupThrows: true });
  const tabController2 = createTabController({
    tabsApi: failingMock.tabsApi,
    windowsApi: failingMock.windowsApi,
    tabGroupsApi: failingMock.tabGroupsApi,
    permissionsGuard,
    lockManager,
  });
  const openedWithoutGroup = await tabController2.openTab({
    clientId: 'pi-session-1234567890',
    url: 'https://example.com/fallback',
  });
  assert.equal(openedWithoutGroup.active, false);
  assert.equal(openedWithoutGroup.groupId, undefined);
});

test('mutating tab operations enforce explicit tabId (TOCTOU) and closeTab protection', async () => {
  const mock = createBrowserMock({
    initialWindows: [{ id: 1, focused: true }],
    initialTabs: [
      { id: 10, windowId: 1, active: true, pinned: false, title: 'User Tab', url: 'https://user.example/' },
    ],
  });
  const lockManager = createTabLockManager();
  const snapshotStore = new SnapshotStore({ ttlMs: 60_000, maxTotal: 8, maxPerClient: 4 });
  const permissionsGuard = createPermissionsGuard({
    getSettings: async () => ({ accessMode: 'tab-control' }),
    lockManager,
  });
  const tabController = createTabController({
    tabsApi: mock.tabsApi,
    windowsApi: mock.windowsApi,
    tabGroupsApi: mock.tabGroupsApi,
    permissionsGuard,
    lockManager,
    snapshotStore,
  });

  // Missing tabId throws EXPLICIT_TAB_ID_REQUIRED
  await assert.rejects(
    tabController.navigateTab({ clientId: 'sess-a', url: 'https://example.com' }),
    (err) => err.errorCode === 'EXPLICIT_TAB_ID_REQUIRED',
  );
  await assert.rejects(
    tabController.closeTab({ clientId: 'sess-a' }),
    (err) => err.errorCode === 'EXPLICIT_TAB_ID_REQUIRED',
  );

  // User-created tab cannot be closed without force=true
  await assert.rejects(
    tabController.closeTab({ clientId: 'sess-a', tabId: 10 }),
    (err) => err.errorCode === 'TAB_CLOSE_PROTECTED',
  );

  // Navigating invalidates tab snapshots and acquires lease
  snapshotStore.set({ snapshotId: 'snap-10', tabId: 10, text: 'old' }, 'sess-a');
  const navigated = await tabController.navigateTab({
    clientId: 'sess-a',
    tabId: 10,
    url: 'https://example.com/new',
  });
  assert.equal(navigated.url, 'https://example.com/new');
  assert.equal(navigated.tab, undefined);
  assert.equal(snapshotStore.get('snap-10'), undefined);

  // Other session cannot close even with force=true while locked by sess-a
  await assert.rejects(
    tabController.closeTab({ clientId: 'sess-b', tabId: 10, force: true }),
    (err) => err.errorCode === 'TAB_LOCKED_BY_OTHER_SESSION',
  );

  // sess-a can close user tab with force=true
  const closed = await tabController.closeTab({ clientId: 'sess-a', tabId: 10, force: true });
  assert.equal(closed.closed, true);
  assert.equal(lockManager.getLockView(10, 'sess-a').locked, false);
});

test('waitForLoad resolves on tab complete and throws PAGE_LOAD_TIMEOUT on timeout', async () => {
  const mock = createBrowserMock({
    initialWindows: [{ id: 1, focused: true }],
    initialTabs: [{ id: 20, windowId: 1, active: true, pinned: false, status: 'complete', url: 'https://a.example/' }],
  });
  const lockManager = createTabLockManager();
  const permissionsGuard = createPermissionsGuard({
    getSettings: async () => ({ accessMode: 'tab-control' }),
    lockManager,
  });
  const tabController = createTabController({
    tabsApi: mock.tabsApi,
    windowsApi: mock.windowsApi,
    permissionsGuard,
    lockManager,
  });

  // Trigger onUpdated complete asynchronously
  const navPromise = tabController.navigateTab({
    clientId: 'sess-a',
    tabId: 20,
    url: 'https://b.example/',
    waitForLoad: true,
    timeoutMs: 500,
  });
  setTimeout(() => {
    mock.tabsApi.onUpdated.emit(20, { status: 'complete' }, {
      id: 20,
      windowId: 1,
      status: 'complete',
      url: 'https://b.example/',
      title: 'Loaded B',
    });
  }, 15);
  const loaded = await navPromise;
  assert.equal(loaded.title, 'Loaded B');

  // Timeout when no complete event arrives
  await assert.rejects(
    tabController.reloadTab({
      clientId: 'sess-a',
      tabId: 20,
      waitForLoad: true,
      timeoutMs: 30,
    }),
    (err) => err.errorCode === 'PAGE_LOAD_TIMEOUT',
  );
  assert.equal(mock.tabsApi.onUpdated.size, 0);
});

test('windowController enforces closeWindow protection, multi-session locks, and annotates listWindows', async () => {
  const mock = createBrowserMock({
    initialWindows: [{ id: 1, focused: true, type: 'normal', state: 'normal' }],
    initialTabs: [
      { id: 10, windowId: 1, active: true, pinned: false, title: 'User', url: 'https://example.com/' },
      { id: 11, windowId: 1, active: false, pinned: false, title: 'Bank', url: 'https://bank.example.com/' },
    ],
  });
  const lockManager = createTabLockManager();
  const permissionsGuard = createPermissionsGuard({
    getSettings: async () => ({
      accessMode: 'tab-control',
      originPolicy: { mode: 'denylist', protectedOrigins: ['bank.example.com'], allowedOrigins: [] },
    }),
    lockManager,
  });
  const windowController = createWindowController({
    windowsApi: mock.windowsApi,
    tabsApi: mock.tabsApi,
    permissionsGuard,
    lockManager,
  });

  // listWindows marks protected origin as readable=false and omits its URL/title
  const listed = await windowController.listWindows({ clientId: 'sess-a', populate: true });
  assert.equal(listed.windows.length, 1);
  const bankTab = listed.windows[0].tabs.find((t) => t.tabId === 11);
  assert.equal(bankTab.readable, false);
  assert.equal(bankTab.url, '');

  // openWindow validates URLs and acquires agent leases on created tabs
  await assert.rejects(
    windowController.openWindow({ clientId: 'sess-a', url: 'https://bank.example.com/acct' }),
    (err) => err.errorCode === 'ORIGIN_BLOCKED',
  );
  const openedWin = await windowController.openWindow({
    clientId: 'sess-a',
    urls: ['https://example.com/1', 'https://example.com/2'],
  });
  assert.equal(openedWin.tabs.length, 2);
  assert.equal(openedWin.tabs[0].lock.createdByAgent, true);

  // Agent can close its own window without force
  const closedOwn = await windowController.closeWindow({
    clientId: 'sess-a',
    windowId: openedWin.windowId,
  });
  assert.equal(closedOwn.closed, true);
  assert.equal(closedOwn.closedTabIds.length, 2);

  // User window cannot be closed without force; details list ALL protected tabs
  await assert.rejects(
    windowController.closeWindow({ clientId: 'sess-a', windowId: 1 }),
    (err) =>
      err.errorCode === 'TAB_CLOSE_PROTECTED' &&
      err.details?.windowId === 1 &&
      err.details?.tabCount === 2 &&
      err.details?.protectedTabCount === 2 &&
      Array.isArray(err.details?.protectedTabs) &&
      err.details.protectedTabs.length === 2 &&
      err.details.protectedTabs[0].tabId === 10 &&
      err.details.protectedTabs[1].tabId === 11,
  );

  // If another session locks tab #11 (the second tab), even with unprotected/protected tab #10 first
  // and force=false, closeWindow MUST fail with TAB_LOCKED_BY_OTHER_SESSION BEFORE TAB_CLOSE_PROTECTED
  lockManager.acquire(11, 'sess-other');
  await assert.rejects(
    windowController.closeWindow({ clientId: 'sess-a', windowId: 1, force: false }),
    (err) => err.errorCode === 'TAB_LOCKED_BY_OTHER_SESSION' && err.details?.tabId === 11,
  );
  await assert.rejects(
    windowController.closeWindow({ clientId: 'sess-a', windowId: 1, force: true }),
    (err) => err.errorCode === 'TAB_LOCKED_BY_OTHER_SESSION' && err.details?.tabId === 11,
  );
});

test('tabController waits settleMs after navigation and refreshes hydrated tab metadata', async () => {
  const mock = createBrowserMock({
    initialWindows: [{ id: 1, focused: true }],
    initialTabs: [
      { id: 10, windowId: 1, active: true, pinned: false, status: 'complete', title: 'Initial', url: 'https://example.com/' },
    ],
  });
  let hydrated = false;
  const baseGet = mock.tabsApi.get;
  mock.tabsApi.get = async (id) => {
    const tab = await baseGet(id);
    if (hydrated && id === 10) return { ...tab, title: 'Hydrated SPA Title' };
    return tab;
  };
  const baseUpdate = mock.tabsApi.update;
  mock.tabsApi.update = async (id, patch) => {
    const updated = await baseUpdate(id, patch);
    setTimeout(() => mock.tabsApi.onUpdated.emit(id, { status: 'complete' }, updated), 5);
    return updated;
  };
  const lockManager = createTabLockManager();
  const permissionsGuard = createPermissionsGuard({
    getSettings: async () => ({
      accessMode: 'tab-control',
      originPolicy: { mode: 'denylist', protectedOrigins: [], allowedOrigins: [] },
    }),
    lockManager,
  });
  const tabController = createTabController({
    tabsApi: mock.tabsApi,
    tabGroupsApi: mock.tabGroupsApi,
    permissionsGuard,
    lockManager,
    snapshotStore: new SnapshotStore({ ttlMs: 60_000, maxTotal: 20, maxPerClient: 10 }),
  });

  setTimeout(() => {
    hydrated = true;
  }, 15);
  const startedAt = Date.now();
  const res = await tabController.navigateTab({
    clientId: 'sess-a',
    tabId: 10,
    url: 'https://example.com/spa',
    waitForLoad: true,
    settleMs: 50,
  });
  assert.ok(Date.now() - startedAt >= 40);
  assert.equal(res.title, 'Hydrated SPA Title');
  assert.equal(res.url, 'https://example.com/spa');
});

function createInteractionDomStub({ href = 'https://app.example.com/form', setup } = {}) {
  const NodeConsts = { ELEMENT_NODE: 1, TEXT_NODE: 3 };

  class MockEventBase {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
      Object.assign(this, init);
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
  }

  class MockHtmlInput {
    constructor(tag = 'INPUT') {
      this.nodeType = NodeConsts.ELEMENT_NODE;
      this.tagName = tag;
      this.attrs = {};
      this.style = { display: 'block', visibility: 'visible' };
      this.isConnected = true;
      this.disabled = false;
      this.readOnly = false;
      this.hidden = false;
      this.parentElement = null;
      this.childNodes = [];
      this.events = [];
      this.listeners = new Map();
      this._value = '';
      this.textContent = '';
      this.form = null;
    }
    getAttribute(name) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null;
    }
    setAttribute(name, val) {
      this.attrs[name] = String(val);
    }
    closest() {
      return null;
    }
    scrollIntoView() {}
    focus() {
      mockDocument.activeElement = this;
    }
    click() {
      this.dispatchEvent(new MockEventBase('click', { bubbles: true, cancelable: true }));
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    dispatchEvent(event) {
      this.events.push(event);
      for (const fn of this.listeners.get(event.type) || []) fn(event);
      return !event.defaultPrevented;
    }
    querySelectorAll(sel) {
      const matches = [];
      const visit = (node) => {
        for (const child of node.childNodes || []) {
          if (sel === 'option' && child.tagName === 'OPTION') matches.push(child);
          if (sel.includes('[role="option"]') && child.getAttribute?.('role') === 'option') matches.push(child);
          visit(child);
        }
      };
      visit(this);
      return matches;
    }
    append(...children) {
      for (const child of children) {
        child.parentElement = this;
        this.childNodes.push(child);
      }
      return this;
    }
  }

  let nativeSetterCalls = 0;
  Object.defineProperty(MockHtmlInput.prototype, 'value', {
    get() {
      return this._value;
    },
    set(val) {
      nativeSetterCalls += 1;
      this._value = String(val);
    },
    configurable: true,
  });

  const mockDocument = {
    body: new MockHtmlInput('BODY'),
    documentElement: null,
    activeElement: null,
    _bySelector: new Map(),
    _byId: new Map(),
    querySelector(sel) {
      if (this._bySelector.has(sel)) return this._bySelector.get(sel);
      return null;
    },
    querySelectorAll(sel) {
      const found = this._bySelector.get(sel);
      return found ? (Array.isArray(found) ? found : [found]) : [];
    },
    getElementById(id) {
      return this._byId.get(id) || null;
    },
  };
  mockDocument.documentElement = mockDocument.body;
  mockDocument.activeElement = mockDocument.body;

  const built = setup({ MockEl: MockHtmlInput, mockDocument });

  return {
    getNativeSetterCalls: () => nativeSetterCalls,
    document: mockDocument,
    ...built,
    run: async (fn) => {
      const prev = {
        Node: globalThis.Node,
        Element: globalThis.Element,
        HTMLInputElement: globalThis.HTMLInputElement,
        HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
        HTMLSelectElement: globalThis.HTMLSelectElement,
        MouseEvent: globalThis.MouseEvent,
        PointerEvent: globalThis.PointerEvent,
        KeyboardEvent: globalThis.KeyboardEvent,
        InputEvent: globalThis.InputEvent,
        document: globalThis.document,
        window: globalThis.window,
        location: globalThis.location,
        getComputedStyle: globalThis.getComputedStyle,
        __piAgentRefStore: globalThis.__piAgentRefStore,
      };
      Object.assign(globalThis, {
        Node: NodeConsts,
        Element: MockHtmlInput,
        HTMLInputElement: MockHtmlInput,
        HTMLTextAreaElement: MockHtmlInput,
        HTMLSelectElement: MockHtmlInput,
        MouseEvent: MockEventBase,
        PointerEvent: MockEventBase,
        KeyboardEvent: MockEventBase,
        InputEvent: MockEventBase,
        document: mockDocument,
        location: { href },
        getComputedStyle: (el) => el.style || { display: 'block', visibility: 'visible' },
        __piAgentRefStore: built.refStore,
      });
      globalThis.window = {
        scrollX: 0,
        scrollY: 0,
        innerHeight: 800,
        scrollBy({ top = 0 }) {
          this.scrollY += top;
        },
        scrollTo({ top = 0 }) {
          this.scrollY = top;
        },
      };
      try {
        return await fn();
      } finally {
        Object.assign(globalThis, prev);
      }
    },
  };
}

test('performDomInteraction handles click, fill, sensitive blocking, select, press_key, scroll, wait, and stale refs', async () => {
  let submittedCount = 0;
  let ariaChosen = '';
  const dom = createInteractionDomStub({
    setup: ({ MockEl, mockDocument }) => {
      const btn = new MockEl('BUTTON');
      btn.textContent = 'Save';

      const form = {
        requestSubmit() {
          submittedCount += 1;
        },
      };

      const searchInput = new MockEl('INPUT');
      searchInput.attrs = { type: 'text', name: 'query', 'aria-label': 'Search courses' };
      searchInput._value = 'old';
      searchInput.form = form;

      const pwdInput = new MockEl('INPUT');
      pwdInput.attrs = { type: 'password', name: 'user_password' };

      const selectEl = new MockEl('SELECT');
      const opt1 = new MockEl('OPTION');
      opt1.value = 'beginner';
      opt1.textContent = 'Beginner Level';
      const opt2 = new MockEl('OPTION');
      opt2.value = 'adv';
      opt2.textContent = 'Advanced Level';
      selectEl.options = [opt1, opt2];

      const listbox = new MockEl('DIV');
      listbox.attrs = { role: 'listbox', id: 'track-listbox' };
      const ariaOpt = new MockEl('DIV');
      ariaOpt.attrs = { role: 'option', 'data-value': 'ml' };
      ariaOpt.textContent = 'Machine Learning';
      ariaOpt.addEventListener('click', () => {
        ariaChosen = 'ml';
      });
      listbox.append(ariaOpt);
      mockDocument._byId.set('track-listbox', listbox);

      const combobox = new MockEl('BUTTON');
      combobox.attrs = { role: 'combobox', 'aria-controls': 'track-listbox' };

      const disconnectedBtn = new MockEl('BUTTON');
      disconnectedBtn.isConnected = false;

      mockDocument._bySelector.set('input[name="query"]', searchInput);
      mockDocument._bySelector.set('input[type="password"]', pwdInput);
      mockDocument._bySelector.set('#track', selectEl);
      mockDocument._bySelector.set('#combo', combobox);

      const refStore = {
        token: 'snap-1',
        refs: new Map([
          ['e1', btn],
          ['e2', searchInput],
          ['e3', disconnectedBtn],
        ]),
      };

      return { btn, searchInput, pwdInput, selectEl, refStore, mockDocument };
    },
  });

  await dom.run(async () => {
    // click via @e1
    const clicked = await performDomInteraction({
      action: 'click',
      ref: '@e1',
      snapshotId: 'snap-1',
    });
    assert.equal(clicked.matched, true);
    assert.equal(clicked.action, 'click');
    assert.deepEqual(
      dom.btn.events.map((e) => e.type),
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'],
    );

    // fill uses native setter, clears existing, fires input+change, submits via form
    const filled = await performDomInteraction({
      action: 'fill',
      ref: 'e2',
      value: 'cybersecurity',
      submit: true,
    });
    assert.equal(filled.matched, true);
    assert.equal(dom.searchInput.value, 'cybersecurity');
    assert.ok(dom.getNativeSetterCalls() > 0);
    assert.ok(dom.searchInput.events.some((e) => e.type === 'input'));
    assert.ok(dom.searchInput.events.some((e) => e.type === 'change'));
    assert.equal(submittedCount, 1);

    // sensitive field blocked without allowSensitive
    const blocked = await performDomInteraction({
      action: 'fill',
      selector: 'input[type="password"]',
      value: 'super-secret',
    });
    assert.equal(blocked.errorCode, 'SENSITIVE_FIELD_BLOCKED');

    // sensitive field allowed with allowSensitive=true
    const allowed = await performDomInteraction({
      action: 'fill',
      selector: 'input[type="password"]',
      value: 'super-secret',
      allowSensitive: true,
    });
    assert.equal(allowed.action, 'fill');
    assert.equal(dom.pwdInput.value, 'super-secret');

    // select native by visible text label
    const selectedNative = await performDomInteraction({
      action: 'select',
      selector: '#track',
      value: 'Advanced Level',
    });
    assert.equal(selectedNative.action, 'select');
    assert.equal(dom.selectEl.value, 'adv');

    // select ARIA combobox option
    const selectedAria = await performDomInteraction({
      action: 'select',
      selector: '#combo',
      value: 'Machine Learning',
    });
    assert.equal(selectedAria.action, 'select');
    assert.equal(ariaChosen, 'ml');

    // press_key with modifier
    const keyRes = await performDomInteraction({
      action: 'press_key',
      selector: 'input[name="query"]',
      key: 'Control+Enter',
    });
    assert.equal(keyRes.action, 'press_key');
    const lastDown = dom.searchInput.events.filter((e) => e.type === 'keydown').at(-1);
    assert.equal(lastDown.key, 'Enter');
    assert.equal(lastDown.ctrlKey, true);

    // scroll
    const scrolled = await performDomInteraction({ action: 'scroll', direction: 'down', amount: 400 });
    assert.equal(scrolled.scrollY, 400);

    // wait condition='text' and timeout
    dom.mockDocument.body.innerText = 'Course loaded successfully';
    const waited = await performDomInteraction({
      action: 'wait',
      condition: 'text',
      text: 'loaded successfully',
      timeoutMs: 200,
    });
    assert.equal(waited.action, 'wait');

    const timedOut = await performDomInteraction({
      action: 'wait',
      condition: 'selector',
      selector: '.never-appears',
      timeoutMs: 40,
    });
    assert.equal(timedOut.errorCode, 'WAIT_CONDITION_TIMEOUT');

    // stale disconnected ref and mismatched snapshot token
    const detached = await performDomInteraction({ action: 'click', ref: '@e3', snapshotId: 'snap-1' });
    assert.equal(detached.errorCode, 'STALE_ELEMENT_REF');
    const wrongSnap = await performDomInteraction({ action: 'click', ref: '@e1', snapshotId: 'snap-old' });
    assert.equal(wrongSnap.matched, false);
    assert.equal(wrongSnap.staleToken, true);
  });
});

test('pageController enforces full-control, locks, snapshot ownership, multi-frame matching, settles, and redacts audit log', async () => {
  let mode = 'tab-control';
  let tabTitle = 'Before Click';
  const tabs = new Map([
    [10, { id: 10, windowId: 1, active: true, discarded: false, title: tabTitle, url: 'https://example.com/app' }],
  ]);
  const tabsApi = {
    async get(id) {
      const t = tabs.get(id);
      if (!t) throw new Error('No tab');
      return { ...t, title: tabTitle };
    },
    async query() {
      return [...tabs.values()];
    },
  };
  const lockManager = createTabLockManager();
  const permissionsGuard = createPermissionsGuard({
    getSettings: async () => ({
      accessMode: mode,
      originPolicy: { mode: 'denylist', protectedOrigins: [], allowedOrigins: [] },
    }),
    lockManager,
  });
  const tabResolver = createTabResolver({ tabsApi, permissionsGuard });
  const snapshotStore = new SnapshotStore({ ttlMs: 60_000, maxTotal: 20, maxPerClient: 10 });
  snapshotStore.set({ snapshotId: 'snap-1', tabId: 10, text: 'hello' }, 'sess-a');

  let lastExecuteCall = null;
  let fakeFrameBehavior = 'frame2-match';
  const scriptingApi = {
    async executeScript(call) {
      lastExecuteCall = call;
      if (fakeFrameBehavior === 'stale-token') {
        return [{ frameId: 0, result: { matched: false, staleToken: true } }];
      }
      if (fakeFrameBehavior === 'not-found') {
        return [{ frameId: 0, result: { matched: false } }];
      }
      return [
        { frameId: 0, result: { matched: false } },
        {
          frameId: 2,
          result: {
            matched: true,
            action: call.args[0].action,
            url: 'https://example.com/app?token=secret-url-val',
          },
        },
      ];
    },
  };

  const controller = createPageController({
    tabsApi,
    scriptingApi,
    tabResolver,
    permissionsGuard,
    lockManager,
    snapshotStore,
  });

  // 1. Rejects tab-control with FULL_CONTROL_MODE_REQUIRED
  await assert.rejects(
    controller.interact({ clientId: 'sess-a', tabId: 10, action: 'click', ref: '@e1' }),
    (err) => err.errorCode === 'FULL_CONTROL_MODE_REQUIRED',
  );

  // Switch to full-control
  mode = 'full-control';

  // 2. Snapshot ownership / tab mismatch / expiry checks
  await assert.rejects(
    controller.interact({ clientId: 'sess-b', tabId: 10, action: 'click', ref: '@e1', snapshotId: 'snap-1' }),
    (err) => err.errorCode === 'SNAPSHOT_NOT_OWNED',
  );
  await assert.rejects(
    controller.interact({ clientId: 'sess-a', tabId: 10, action: 'click', ref: '@e1', snapshotId: 'snap-missing' }),
    (err) => err.errorCode === 'SNAPSHOT_EXPIRED',
  );

  // 3. scroll (non-mutating) keeps snapshotStore intact
  const scrolled = await controller.interact({ clientId: 'sess-a', tabId: 10, action: 'scroll', direction: 'down' });
  assert.equal(lastExecuteCall.target.frameIds[0], 0);
  assert.ok(snapshotStore.get('snap-1'));
  assert.equal(scrolled.action, 'scroll');

  // 4. Another session blocked by lock held by sess-a
  await assert.rejects(
    controller.interact({ clientId: 'sess-b', tabId: 10, action: 'click', ref: '@e1' }),
    (err) => err.errorCode === 'TAB_LOCKED_BY_OTHER_SESSION',
  );

  // 5. fill in frame 2 with settleMs deletes snapshotStore entry, redacts audit & URL, omits secret value
  setTimeout(() => {
    tabTitle = 'After Fill';
  }, 10);
  const filled = await controller.interact({
    clientId: 'sess-a',
    tabId: 10,
    action: 'fill',
    ref: '@e2',
    snapshotId: 'snap-1',
    value: 'MY-TOP-SECRET-VALUE',
    settleMs: 30,
  });
  assert.equal(lastExecuteCall.target.allFrames, true);
  assert.equal(filled.frameId, 2);
  assert.equal(filled.tab.title, 'After Fill');
  assert.equal(snapshotStore.get('snap-1'), undefined);
  assert.doesNotMatch(JSON.stringify(filled), /secret-url-val/);

  const auditText = JSON.stringify(permissionsGuard.getAuditLog());
  assert.doesNotMatch(auditText, /MY-TOP-SECRET-VALUE/);

  // 6. Stale token and not-found error mapping
  fakeFrameBehavior = 'stale-token';
  await assert.rejects(
    controller.interact({ clientId: 'sess-a', tabId: 10, action: 'click', ref: '@e1' }),
    (err) => err.errorCode === 'STALE_ELEMENT_REF',
  );

  fakeFrameBehavior = 'not-found';
  await assert.rejects(
    controller.interact({ clientId: 'sess-a', tabId: 10, action: 'click', ref: '@e99' }),
    (err) => err.errorCode === 'ELEMENT_NOT_FOUND',
  );
});

test('performDomInteraction scroll automatically selects main SPA scrollable container when window does not scroll', async () => {
  const prev = {
    Node: globalThis.Node,
    Element: globalThis.Element,
    document: globalThis.document,
    window: globalThis.window,
    location: globalThis.location,
    getComputedStyle: globalThis.getComputedStyle,
  };

  class ScrollEl {
    constructor(tag, { attrs = {}, style = {}, clientWidth = 0, clientHeight = 0, scrollHeight = 0 } = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this.style = { display: 'block', visibility: 'visible', overflowY: 'visible', ...style };
      this.clientWidth = clientWidth;
      this.clientHeight = clientHeight;
      this.scrollHeight = scrollHeight;
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.isConnected = true;
      this.parentElement = null;
      this.childNodes = [];
    }
    getAttribute(name) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null;
    }
    append(...children) {
      for (const child of children) {
        child.parentElement = this;
        this.childNodes.push(child);
      }
      return this;
    }
    closest(selector) {
      const tokens = selector.split(',').map((s) => s.trim());
      let cur = this;
      while (cur) {
        for (const t of tokens) {
          if (t === cur.tagName.toLowerCase()) return cur;
          const roleMatch = /^\[role="([^"]+)"\]$/.exec(t);
          if (roleMatch && cur.getAttribute('role') === roleMatch[1]) return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    }
  }

  const body = new ScrollEl('body', {
    style: { overflowY: 'hidden' },
    clientWidth: 1280,
    clientHeight: 896,
    scrollHeight: 896,
  });
  const sidebar = new ScrollEl('div', {
    attrs: { role: 'tree', 'aria-label': 'Course outline' },
    style: { overflowY: 'auto' },
    clientWidth: 260,
    clientHeight: 800,
    scrollHeight: 2000,
  });
  const mainEl = new ScrollEl('main');
  const mainScroller = new ScrollEl('div', {
    attrs: { 'aria-label': 'Card content' },
    style: { overflowY: 'auto' },
    clientWidth: 960,
    clientHeight: 800,
    scrollHeight: 1800,
  });
  mainEl.append(mainScroller);
  body.append(sidebar, mainEl);

  const allElements = [body, sidebar, mainEl, mainScroller];
  Object.assign(globalThis, {
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    Element: ScrollEl,
    document: {
      body,
      documentElement: body,
      scrollingElement: body,
      querySelectorAll(sel) {
        const tokens = sel.split(',').map((s) => s.trim());
        return allElements.filter((el) =>
          tokens.some((t) => t === el.tagName.toLowerCase() || (t === '[role="main"]' && el.getAttribute('role') === 'main')),
        );
      },
    },
    window: { scrollX: 0, scrollY: 0, innerHeight: 896 },
    location: { href: 'https://app.example.com/lesson' },
    getComputedStyle: (el) => el.style,
  });

  try {
    const downRes = await performDomInteraction({ action: 'scroll', direction: 'down', amount: 600 });
    assert.equal(downRes.matched, true);
    assert.equal(downRes.targetType, 'auto_container');
    assert.equal(downRes.scrolled, true);
    assert.equal(downRes.scrollY, 600);
    assert.equal(downRes.atBottom, false);
    assert.equal(mainScroller.scrollTop, 600);
    assert.equal(sidebar.scrollTop, 0);

    const bottomRes = await performDomInteraction({ action: 'scroll', direction: 'bottom' });
    assert.equal(bottomRes.scrollY, 1000);
    assert.equal(bottomRes.atBottom, true);
    assert.equal(mainScroller.scrollTop, 1000);
  } finally {
    Object.assign(globalThis, prev);
  }
});

test('screenshot capturer maps image readback failure to SCREENSHOT_READBACK_FAILED', async () => {
  const capturer = createScreenshotCapturer({
    tabsApi: {
      async captureVisibleTab() {
        throw new Error('Failed to capture tab: image readback failed');
      },
    },
    tabResolver: {
      async requireReadableTab() {
        return { id: 42, windowId: 7, active: true, title: 'Course', url: 'https://example.com' };
      },
    },
  });

  await assert.rejects(
    capturer.captureActiveTab(42),
    (err) => err.errorCode === 'SCREENSHOT_READBACK_FAILED' && err.details?.tabId === 42 && err.details?.windowId === 7,
  );
});
