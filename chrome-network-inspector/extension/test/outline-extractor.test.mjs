import assert from 'node:assert/strict';
import { test } from 'node:test';

import { extractAccessibilityOutline } from '../injected/outline-extractor.js';
import { createTabResolver } from '../inspection/tab-resolver.js';
import { createPermissionsGuard } from '../core/permissions-guard.js';

function createDomStub({ title = 'SPA App', href = 'https://app.example.com/learn', body } = {}) {
  const NodeConsts = {
    ELEMENT_NODE: 1,
    TEXT_NODE: 3,
    DOCUMENT_FRAGMENT_NODE: 11,
  };

  function matchesSimpleSelector(el, token) {
    const t = token.trim();
    if (!t) return false;
    if (t === '*') return true;

    const attrHrefMatch = /^([a-z0-9-]+)\[href\]$/i.exec(t);
    if (attrHrefMatch) {
      return el.tagName.toLowerCase() === attrHrefMatch[1].toLowerCase() && el.hasAttribute('href');
    }

    const roleMatch = /^\[role="([^"]+)"\]$/i.exec(t);
    if (roleMatch) {
      return (el.getAttribute('role') || '').toLowerCase() === roleMatch[1].toLowerCase();
    }

    return el.tagName.toLowerCase() === t.toLowerCase();
  }

  function collectDescendants(root, directOnly) {
    const out = [];
    const visit = (parent, depth) => {
      for (const child of parent.childNodes) {
        if (child.nodeType !== NodeConsts.ELEMENT_NODE) continue;
        out.push(child);
        if (!directOnly || depth > 0) {
          visit(child, depth + 1);
        }
      }
    };
    visit(root, 0);
    return out;
  }

  class MockElement {
    constructor(
      tagName,
      {
        attrs = {},
        style = {},
        rect = { width: 100, height: 20 },
        innerText = undefined,
        textContent = undefined,
        value = '',
        options = undefined,
        selectedIndex = 0,
        selectedOptions = undefined,
        hidden = false,
        shadowRoot = null,
      } = {},
    ) {
      this.nodeType = NodeConsts.ELEMENT_NODE;
      this.tagName = tagName.toUpperCase();
      this.attrs = { ...attrs };
      this.id = attrs.id || '';
      this.hidden = hidden;
      this.style = {
        display: 'block',
        visibility: 'visible',
        overflowX: 'visible',
        overflowY: 'visible',
        ...style,
      };
      this.rect = rect;
      this._innerText = innerText;
      this._textContent = textContent;
      this.value = value;
      this.options = options;
      this.selectedIndex = selectedIndex;
      this.selectedOptions = selectedOptions;
      this.childNodes = [];
      this.parentElement = null;
      this.shadowRoot = shadowRoot;
    }

    get children() {
      return this.childNodes.filter((c) => c.nodeType === NodeConsts.ELEMENT_NODE);
    }

    get textContent() {
      if (this._textContent !== undefined) return this._textContent;
      if (this._innerText !== undefined) return this._innerText;
      return this.childNodes.map((c) => c.textContent || '').join(' ');
    }

    get innerText() {
      if (this._innerText !== undefined) return this._innerText;
      return this.textContent;
    }

    append(...children) {
      for (const child of children) {
        if (child.nodeType === NodeConsts.TEXT_NODE) {
          child.parentElement = this;
        } else if (child instanceof MockElement) {
          child.parentElement = this;
        }
        this.childNodes.push(child);
      }
      return this;
    }

    getAttribute(name) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null;
    }

    hasAttribute(name) {
      return Object.hasOwn(this.attrs, name);
    }

    getBoundingClientRect() {
      return this.rect;
    }

    getRootNode() {
      return null;
    }

    closest(selector) {
      const parts = selector.split(',').map((s) => s.trim());
      let cur = this;
      while (cur && cur instanceof MockElement) {
        if (parts.some((p) => matchesSimpleSelector(cur, p))) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const matches = [];
      const seen = new Set();
      for (const part of parts) {
        const direct = part.startsWith(':scope >');
        const token = direct ? part.slice(':scope >'.length).trim() : part;
        const pool = collectDescendants(this, direct);
        for (const el of pool) {
          if (!seen.has(el) && matchesSimpleSelector(el, token)) {
            seen.add(el);
            matches.push(el);
          }
        }
      }
      return matches;
    }
  }

  class MockText {
    constructor(textContent) {
      this.nodeType = NodeConsts.TEXT_NODE;
      this.textContent = textContent;
      this.parentElement = null;
    }
  }

  const rootBody = body(MockElement, MockText);

  return {
    run: (fn) => {
      const prev = {
        Node: globalThis.Node,
        Element: globalThis.Element,
        document: globalThis.document,
        window: globalThis.window,
        location: globalThis.location,
        getComputedStyle: globalThis.getComputedStyle,
        CSS: globalThis.CSS,
      };
      Object.assign(globalThis, {
        Node: NodeConsts,
        Element: MockElement,
        document: {
          title,
          body: rootBody,
          documentElement: rootBody,
          getElementById: () => null,
        },
        location: { href, origin: new URL(href).origin },
        getComputedStyle: (el) => el.style,
        CSS: { escape: (s) => s },
      });
      globalThis.window = { self: globalThis, top: globalThis };
      globalThis.self = globalThis.window;
      globalThis.top = globalThis.window;
      try {
        return fn();
      } finally {
        Object.assign(globalThis, prev);
      }
    },
  };
}

test('outline-extractor descends into display:contents and 0x0 overflow:visible SPA wrappers while pruning hidden subtrees', () => {
  const dom = createDomStub({
    title: 'My library | OpenAI PartnerU',
    href: 'https://openai-partneru.sana.ai/learn',
    body: (El, Txt) => {
      const body = new El('body', { rect: { width: 1280, height: 800 } });
      const routeAnnouncer = new El('div', {
        attrs: { role: 'status', id: 'route-announcer' },
        rect: { width: 1, height: 1 },
      });

      const contentsWrapper = new El('div', {
        style: { display: 'contents' },
        rect: { width: 0, height: 0 },
      });

      const zeroHeightPortal = new El('div', {
        style: { display: 'block', overflowX: 'visible', overflowY: 'visible' },
        rect: { width: 0, height: 0 },
      });

      const heading = new El('h1', { innerText: 'My library', rect: { width: 400, height: 32 } });
      const courseLink = new El('a', {
        attrs: { href: '/program/cyber-101' },
        innerText: 'OpenAI Advanced Cyber Practitioner',
        rect: { width: 320, height: 48 },
      });
      const startBtn = new El('button', {
        innerText: 'Continue course',
        rect: { width: 140, height: 36 },
      });
      const paragraph = new El('p', { rect: { width: 400, height: 20 } }).append(
        new Txt('Assigned compliance training'),
      );

      const srClipped = new El('div', {
        style: { display: 'block', overflowX: 'hidden', overflowY: 'hidden' },
        rect: { width: 0, height: 0 },
      }).append(new El('button', { innerText: 'Hidden clipped button', rect: { width: 100, height: 20 } }));

      const hiddenDisplayNone = new El('div', {
        style: { display: 'none' },
        rect: { width: 0, height: 0 },
      }).append(new El('h2', { innerText: 'Should Not Appear', rect: { width: 100, height: 20 } }));

      zeroHeightPortal.append(heading, courseLink, startBtn, paragraph);
      contentsWrapper.append(zeroHeightPortal, srClipped, hiddenDisplayNone);
      body.append(routeAnnouncer, contentsWrapper);
      return body;
    },
  });

  const result = dom.run(() => extractAccessibilityOutline());
  assert.match(result.text, /# My library/);
  assert.match(result.text, /\[link @e1\] OpenAI Advanced Cyber Practitioner -> \/program\/cyber-101/);
  assert.match(result.text, /\[button @e2\] Continue course/);
  assert.match(result.text, /\[text\] Assigned compliance training/);
  assert.doesNotMatch(result.text, /Hidden clipped button/);
  assert.doesNotMatch(result.text, /Should Not Appear/);
  assert.equal(result.stats.headings, 1);
  assert.equal(result.stats.links, 1);
  assert.equal(result.stats.buttons, 1);
  assert.equal(result.stats.textLines, 1);
});

test('outline-extractor falls back to body.innerText when only status announcer is present and stats are zero', () => {
  const dom = createDomStub({
    title: 'Sparse SPA',
    href: 'https://spa.example.com/',
    body: (El) => {
      const body = new El('body', {
        rect: { width: 1280, height: 800 },
        innerText: 'Course catalog loaded dynamically\nOpenAI PartnerU',
      });
      const routeAnnouncer = new El('div', {
        attrs: { role: 'status', id: 'route-announcer' },
        innerText: 'Navigated to Home',
        rect: { width: 1, height: 1 },
      });
      body.append(routeAnnouncer);
      return body;
    },
  });

  const result = dom.run(() => extractAccessibilityOutline());
  assert.match(result.text, /\[status\] Navigated to Home/);
  assert.match(result.text, /Course catalog loaded dynamically/);
});

test('outline-extractor preserves links and buttons inside table and grid cells', () => {
  const dom = createDomStub({
    title: 'Courses Table',
    href: 'https://app.example.com/courses',
    body: (El) => {
      const body = new El('body', { rect: { width: 1280, height: 800 } });
      const table = new El('table', { attrs: { 'aria-label': 'Active Courses' } });
      const headerRow = new El('tr').append(
        new El('th', { innerText: 'Course' }),
        new El('th', { innerText: 'Status' }),
        new El('th', { innerText: 'Actions' }),
      );
      const row1 = new El('tr').append(
        new El('td').append(
          new El('a', { attrs: { href: '/program/cyber-101' }, innerText: 'Cyber Practitioner' }),
        ),
        new El('td', { innerText: 'In progress' }),
        new El('td').append(
          new El('a', { attrs: { href: '/program/cyber-101/edit' }, innerText: 'Edit' }),
          new El('button', { innerText: 'Enroll' }),
        ),
      );
      table.append(headerRow, row1);

      const grid = new El('div', { attrs: { role: 'grid', 'aria-label': 'Recent Runs' } });
      const gridRow = new El('div', { attrs: { role: 'row' } }).append(
        new El('div', { attrs: { role: 'gridcell' } }).append(
          new El('a', { attrs: { href: '/runs/42', 'aria-label': 'Run 42' }, innerText: '' }),
        ),
      );
      grid.append(gridRow);

      body.append(table, grid);
      return body;
    },
  });

  const result = dom.run(() => extractAccessibilityOutline());
  assert.match(result.text, /\[table\] Active Courses \| columns: Course \| Status \| Actions/);
  assert.match(result.text, /Cyber Practitioner \[@e1 -> \/program\/cyber-101\]/);
  assert.match(result.text, /\[link @e2 Edit -> \/program\/cyber-101\/edit\]/);
  assert.match(result.text, /\[button @e3 Enroll\]/);
  assert.match(result.text, /\[link @e4 Run 42 -> \/runs\/42\]/);
  assert.equal(result.stats.tables, 2);
  assert.equal(result.stats.links, 3);
  assert.equal(result.stats.buttons, 1);
});

test('outline-extractor captures rich card links (> 280 chars) without clipping to short ownText badges', () => {
  const longDescription =
    'Complete hands-on track covering incident triage, prompt injection defense, IAM hardening, and telemetry correlation across distributed cloud workloads and browser tools — module 4 of 6 available now.';
  const dom = createDomStub({
    title: 'Cards',
    href: 'https://openai-partneru.sana.ai/learn',
    body: (El, Txt) => {
      const body = new El('body', { rect: { width: 1280, height: 800 } });
      const cardLink = new El('a', {
        attrs: { href: '/program/6d18f44f' },
      });
      cardLink.append(
        new Txt('New'),
        new El('h3', { innerText: 'OpenAI Advanced Cyber Practitioner' }),
        new El('p', { innerText: longDescription }),
      );
      body.append(cardLink);
      return body;
    },
  });

  const result = dom.run(() => extractAccessibilityOutline());
  assert.match(result.text, /OpenAI Advanced Cyber Practitioner/);
  assert.match(result.text, /distributed cloud workloads and browser tools/);
  assert.match(result.text, /-> \/program\/6d18f44f/);
});

test('outline-extractor renders human-readable select label, selected option text, and up to 10 options', () => {
  const options = Array.from({ length: 12 }, (_, idx) => ({
    value: `opt_${idx + 1}`,
    textContent: `Course Option ${idx + 1}`,
  }));
  const dom = createDomStub({
    title: 'Select Demo',
    href: 'https://app.example.com/form',
    body: (El) => {
      const body = new El('body', { rect: { width: 1280, height: 800 } });
      const select = new El('select', {
        attrs: { 'aria-label': 'Track Filter', name: 'track' },
        value: 'opt_2',
        options,
        selectedIndex: 1,
        selectedOptions: [options[1]],
      });
      body.append(select);
      return body;
    },
  });

  const result = dom.run(() => extractAccessibilityOutline());
  assert.match(
    result.text,
    /\[select @e1\] Track Filter = Course Option 2 \| options: Course Option 1, Course Option 2, .*Course Option 10, … \(\+2\)/,
  );
  assert.doesNotMatch(result.text, /opt_2/);
});

test('outline-extractor annotates suppressed consecutive duplicate lines with (+N more) instead of dropping silently', () => {
  const dom = createDomStub({
    title: 'Duplicates',
    href: 'https://app.example.com/list',
    body: (El, Txt) => {
      const body = new El('body', { rect: { width: 1280, height: 800 } });
      for (let i = 0; i < 6; i += 1) {
        body.append(new El('div').append(new Txt('Loading...')));
      }
      return body;
    },
  });

  const result = dom.run(() => extractAccessibilityOutline());
  const loadingLines = result.text.split('\n').filter((line) => line.startsWith('[text] Loading...'));
  assert.equal(loadingLines.length, 3);
  assert.equal(loadingLines[0], '[text] Loading...');
  assert.equal(loadingLines[1], '[text] Loading...');
  assert.equal(loadingLines[2], '[text] Loading... (+3 more)');
});

test('tab-resolver rejects discarded tabs with TAB_DISCARDED and marks them readable=false in listReadableTabs', async () => {
  const permissionsGuard = createPermissionsGuard({
    getSettings: async () => ({ accessMode: 'read-only' }),
  });
  const tabs = [
    { id: 1, windowId: 10, active: true, discarded: false, title: 'Active', url: 'https://example.com/active' },
    { id: 2, windowId: 10, active: false, discarded: true, title: 'Sleeping', url: 'https://example.com/sleeping' },
  ];
  const resolver = createTabResolver({
    permissionsGuard,
    tabsApi: {
      query: async () => tabs,
      get: async (id) => tabs.find((t) => t.id === id),
    },
  });

  const listed = await resolver.listReadableTabs({});
  const sleeping = listed.tabs.find((t) => t.tabId === 2);
  assert.equal(sleeping?.discarded, true);
  assert.equal(sleeping?.readable, false);
  const active = listed.tabs.find((t) => t.tabId === 1);
  assert.equal(active?.readable, true);

  await assert.rejects(
    () => resolver.requireReadableTab(2),
    (err) => err.errorCode === 'TAB_DISCARDED' && err.details?.tabId === 2,
  );
});

test('outline-extractor uses consecutive-only dedup so repeating non-adjacent card statuses and buttons are preserved', () => {
  const dom = createDomStub({
    title: 'Courses',
    href: 'https://app.example.com/courses',
    body: (El, Txt) => {
      const body = new El('body', { rect: { width: 1280, height: 800 } });
      for (let i = 1; i <= 10; i += 1) {
        const card = new El('div');
        card.append(
          new El('h3', { innerText: `Card ${i}` }),
          new El('div').append(new Txt('Completed')),
          new El('button', { innerText: 'Start' }),
        );
        body.append(card);
      }
      return body;
    },
  });

  const result = dom.run(() => extractAccessibilityOutline());
  const lines = result.text.split('\n');
  const completedLines = lines.filter((line) => line === '[text] Completed');
  const buttonLines = lines.filter((line) => /^\[button @e\d+\] Start$/.test(line));
  assert.equal(completedLines.length, 10);
  assert.equal(buttonLines.length, 10);
  assert.doesNotMatch(result.text, /\(\+7 more\)/);
});

test('outline-extractor extracts nested span text inside [role="treeitem"] while stopping before [role="group"]', () => {
  const dom = createDomStub({
    title: 'Curriculum Tree',
    href: 'https://app.example.com/tree',
    body: (El, Txt) => {
      const body = new El('body', { rect: { width: 1280, height: 800 } });
      const tree = new El('div', { attrs: { role: 'tree' } });
      const parentItem = new El('div', {
        attrs: { role: 'treeitem', 'aria-expanded': 'true' },
      });
      const parentSpan = new El('span').append(new Txt('Section A'));
      const group = new El('div', { attrs: { role: 'group' } });
      const childItem = new El('div', { attrs: { role: 'treeitem' } });
      childItem.append(new El('span').append(new Txt('Lesson 1')));
      group.append(childItem);
      parentItem.append(parentSpan, group);
      tree.append(parentItem);
      body.append(tree);
      return body;
    },
  });

  const result = dom.run(() => extractAccessibilityOutline());
  const lines = result.text.split('\n');
  assert.ok(lines.includes('[treeitem @e1 expanded=true] Section A'));
  assert.ok(lines.includes('[treeitem @e2] Lesson 1'));
  assert.ok(!lines.some((line) => line.includes('Section A') && line.includes('Lesson 1')));
});

test('outline-extractor registers @eN refs in globalThis.__piAgentRefStore keyed by snapshotToken', () => {
  let firstButton;
  const dom = createDomStub({
    title: 'Ref Store',
    href: 'https://app.example.com/refs',
    body: (El) => {
      const body = new El('body', { rect: { width: 1280, height: 800 } });
      firstButton = new El('button', { innerText: 'Submit' });
      body.append(firstButton);
      return body;
    },
  });

  dom.run(() => {
    const prevStore = globalThis.__piAgentRefStore;
    try {
      const result = extractAccessibilityOutline('snap-abc');
      assert.match(result.text, /\[button @e1\] Submit/);
      assert.equal(globalThis.__piAgentRefStore.token, 'snap-abc');
      assert.equal(globalThis.__piAgentRefStore.refs.get('e1'), firstButton);
    } finally {
      globalThis.__piAgentRefStore = prevStore;
    }
  });
});
