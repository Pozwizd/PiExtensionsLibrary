// Self-contained function executed via chrome.scripting.executeScript({ func }).
// Must NOT reference any outer module-scope variables or imports.
export function extractAccessibilityOutline(snapshotToken = '') {
  const MAX_LINES = 1200;
  const MAX_FRAME_CHARS = 70000;
  const MAX_VISITED_NODES = 50000;
  const MAX_DURATION_MS = 500;
  const startedAt = performance.now();
  const SENSITIVE_RE = /password|secret|token|credential|authorization|api[-_ ]?key|access[-_ ]?key/i;
  const INTERACTIVE_SELECTOR =
    'button, a, input, textarea, select, option, [role="button"], [role="link"], [role="menuitem"]';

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
      if (url.password) url.password = '[redacted]';
      for (const key of [...url.searchParams.keys()]) {
        if (/token|secret|credential|authorization|api[-_]?key|access[-_]?key|signature|session|jwt|auth|code|password|passwd/i.test(key)) {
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

  const hiddenSubtreeCache = new WeakMap();
  const selfVisibleCache = new WeakMap();
  const HIDDEN_OVERFLOW = new Set(['hidden', 'clip']);

  const isSubtreeHidden = (el) => {
    if (!(el instanceof Element)) return false;
    if (hiddenSubtreeCache.has(el)) return hiddenSubtreeCache.get(el);

    const tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
      hiddenSubtreeCache.set(el, true);
      return true;
    }
    if (el.hidden || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) {
      hiddenSubtreeCache.set(el, true);
      return true;
    }

    const style = getComputedStyle(el);
    if (style.display === 'none') {
      hiddenSubtreeCache.set(el, true);
      return true;
    }

    // Do not prune display:contents or 0x0 wrappers unless overflow clips/hides descendants.
    if (
      el !== document.body &&
      el !== document.documentElement &&
      style.display !== 'contents'
    ) {
      const rect = el.getBoundingClientRect();
      if (
        rect.width === 0 &&
        rect.height === 0 &&
        HIDDEN_OVERFLOW.has(style.overflowX) &&
        HIDDEN_OVERFLOW.has(style.overflowY)
      ) {
        hiddenSubtreeCache.set(el, true);
        return true;
      }
    }

    hiddenSubtreeCache.set(el, false);
    return false;
  };

  const isSelfVisible = (el) => {
    if (!(el instanceof Element)) return true;
    if (selfVisibleCache.has(el)) return selfVisibleCache.get(el);

    let current = el;
    while (current && current instanceof Element) {
      if (isSubtreeHidden(current)) {
        selfVisibleCache.set(el, false);
        return false;
      }
      current = current.parentElement;
    }

    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.visibility === 'collapse') {
      selfVisibleCache.set(el, false);
      return false;
    }

    if (
      el !== document.body &&
      el !== document.documentElement &&
      style.display !== 'contents'
    ) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        selfVisibleCache.set(el, false);
        return false;
      }
    }

    selfVisibleCache.set(el, true);
    return true;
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

  const richTextOf = (el, max = 480) => {
    const explicit =
      safeAttr(el, 'aria-label') ||
      labelFromReferences(el) ||
      safeAttr(el, 'title');
    if (explicit) return oneLine(explicit, max);
    const own = oneLine(ownText(el), max);
    const inner = oneLine(el.innerText, max);
    const text = (el.children?.length > 0 || inner.length > own.length) ? (inner || own) : (own || inner);
    return text || oneLine(safeAttr(el, 'data-testid') || el.id, max);
  };

  const treeItemOwnText = (el) => {
    const chunks = [];
    let totalLen = 0;
    const collect = (node) => {
      if (totalLen > 280) return;
      for (const child of node.childNodes || []) {
        if (totalLen > 280) break;
        if (child.nodeType === Node.TEXT_NODE) {
          const t = normalizeText(child.textContent || '');
          if (t) {
            chunks.push(t);
            totalLen += t.length + 1;
          }
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          const role = safeAttr(child, 'role').toLowerCase();
          if (role === 'treeitem' || role === 'group') continue;
          if (!isSelfVisible(child)) continue;
          if ((child.childNodes?.length || 0) === 0 && child.innerText) {
            const t = normalizeText(child.innerText);
            if (t) {
              chunks.push(t);
              totalLen += t.length + 1;
            }
          } else {
            collect(child);
          }
        }
      }
    };
    collect(el);
    return chunks.join(' ');
  };

  const treeItemLabelOf = (el) => {
    const directLink = el.querySelector(':scope > * [data-testid^="tree-link-"], :scope > * a');
    return oneLine(
      safeAttr(el, 'aria-label') ||
      safeAttr(el, 'title') ||
      directLink?.innerText ||
      treeItemOwnText(el) ||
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

  const frameRefPrefix = (() => {
    if (window.self === window.top) return 'e';
    const src = String(location.href || '');
    let hash = 2166136261;
    for (let i = 0; i < src.length; i += 1) {
      hash ^= src.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `f${(hash >>> 0).toString(36).slice(0, 4)}e`;
  })();
  let nextRefIndex = 1;
  const assignedRefs = new WeakMap();
  const refMap = new Map();
  globalThis.__piAgentRefStore = {
    token: String(snapshotToken || ''),
    refs: refMap,
  };

  const registerRef = (el) => {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return '';
    let ref = assignedRefs.get(el);
    if (!ref) {
      ref = `${frameRefPrefix}${nextRefIndex++}`;
      assignedRefs.set(el, ref);
      refMap.set(ref, el);
    }
    return ref;
  };

  const lines = [];
  const suppressedByIndex = new Map();
  let lastAddedValue = null;
  let consecutiveCount = 0;
  let lastAddedIndex = -1;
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

  const add = (line, maxLen = 360) => {
    const value = oneLine(line, maxLen);
    if (!value || budgetExceeded()) return;
    if (value === lastAddedValue) {
      consecutiveCount += 1;
      if (consecutiveCount > 3) {
        if (lastAddedIndex >= 0) {
          suppressedByIndex.set(lastAddedIndex, (suppressedByIndex.get(lastAddedIndex) || 0) + 1);
        }
        return;
      }
    } else {
      lastAddedValue = value;
      consecutiveCount = 1;
    }
    const idx = lines.length;
    lastAddedIndex = idx;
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
      const ref = registerRef(el);
      add(`[${role} @${ref}${disabled}${selected}${checkedSuffix}${expandedSuffix}] ${label || '(unlabelled)'}${idHint}`);
      return true;
    }

    if (role === 'combobox' && tag !== 'input' && tag !== 'select') {
      stats.inputs += 1;
      const ref = registerRef(el);
      add(`[combobox @${ref}${disabled}${required}${readOnly}${expandedSuffix}] ${labelOf(el) || '(unlabelled)'}${idHint}`);
      return false;
    }

    if (tag === 'button' || role === 'button') {
      const label = labelOf(el);
      stats.buttons += 1;
      const ref = registerRef(el);
      add(`[button @${ref}${disabled}${selected}${expandedSuffix}] ${label || '(icon/button)'}${idHint}`);
      return true;
    }

    if (tag === 'a' || role === 'link') {
      const label = richTextOf(el, 480);
      const href = safeAttr(el, 'href');
      const safeHref = href ? safeUrl(href) : '';
      const safeLabel = /^https?:\/\//i.test(label) ? safeUrl(label) : label;
      if (!href && !label) return true;
      stats.links += 1;
      const ref = registerRef(el);
      add(
        `[link @${ref}${selected}] ${safeLabel || safeHref}${safeHref ? ` -> ${oneLine(safeHref, 160)}` : ''}${idHint}`,
        640,
      );
      return true;
    }

    if (el.isContentEditable) {
      stats.inputs += 1;
      const value = inputValue(el);
      const ref = registerRef(el);
      add(`[editable @${ref}${disabled}${required}${readOnly}${invalidSuffix}] ${labelOf(el) || '(unlabelled)'}${value ? ` = ${value}` : ''}${idHint}`);
      return true;
    }

    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const type = tag === 'input' ? String(safeAttr(el, 'type') || 'text').toLowerCase() : tag;
      if (type === 'hidden') return true;
      const label = labelOf(el);
      stats.inputs += 1;
      const ref = registerRef(el);
      let value = inputValue(el);
      let optionsSuffix = '';
      if (tag === 'select') {
        const selectedOpt =
          el.selectedOptions?.[0] ||
          (Number.isInteger(el.selectedIndex) && el.selectedIndex >= 0 ? el.options?.[el.selectedIndex] : null);
        const selectedText = oneLine(selectedOpt?.textContent || selectedOpt?.label || selectedOpt?.value || '', 120);
        if (selectedText) value = selectedText;

        const allOptionLabels = [];
        const seenOptions = new Set();
        for (const opt of Array.from(el.options || [])) {
          const optLabel = oneLine(opt?.textContent || opt?.label || opt?.value || '', 60);
          if (!optLabel || seenOptions.has(optLabel)) continue;
          seenOptions.add(optLabel);
          allOptionLabels.push(optLabel);
        }
        if (allOptionLabels.length > 0) {
          const shown = allOptionLabels.slice(0, 10);
          const remaining = allOptionLabels.length - shown.length;
          optionsSuffix = ` | options: ${shown.join(', ')}${remaining > 0 ? `, … (+${remaining})` : ''}`;
        }
      }
      const checked = 'checked' in el && el.checked ? ' checked' : '';
      add(
        `[${tag}${type && type !== tag ? `:${type}` : ''} @${ref}${disabled}${checked}${required}${readOnly}${invalidSuffix}] ${label || safeAttr(el, 'name') || '(unlabelled)'}${value ? ` = ${value}` : ''}${optionsSuffix}${idHint}`,
        tag === 'select' ? 520 : 360,
      );
      return true;
    }

    if (role === 'menuitem') {
      const ref = registerRef(el);
      add(`[menuitem @${ref}${disabled}${selected}] ${labelOf(el)}${idHint}`);
      return false;
    }

    if (role === 'treeitem') {
      stats.treeItems += 1;
      const ref = registerRef(el);
      add(`[treeitem @${ref}${selected}${expandedSuffix}] ${treeItemLabelOf(el)}${idHint}`);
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

      const formatTableCell = (cell) => {
        const baseText = oneLine(cell.innerText || cell.textContent, 140);
        const interactive = Array.from(
          cell.querySelectorAll('a[href], button, [role="button"], [role="link"]'),
        )
          .filter((item) => isSelfVisible(item))
          .slice(0, 4);
        if (interactive.length === 0) return baseText;

        const extras = [];
        const linkTexts = new Set();
        for (const item of interactive) {
          const itemTag = item.tagName.toLowerCase();
          const itemRole = safeAttr(item, 'role').toLowerCase();
          const itemLabel = oneLine(item.innerText || item.textContent || labelOf(item), 80);

          if (itemTag === 'a' || itemRole === 'link') {
            const href = safeAttr(item, 'href');
            const safeHref = href ? safeUrl(href) : '';
            if (!safeHref) continue;
            stats.links += 1;
            const ref = registerRef(item);
            if (itemLabel) linkTexts.add(itemLabel.toLowerCase());
            const shortHref = oneLine(safeHref, 120);
            if (itemLabel && (!baseText || itemLabel.toLowerCase() !== baseText.toLowerCase())) {
              extras.push(`[link @${ref} ${itemLabel} -> ${shortHref}]`);
            } else {
              extras.push(`[@${ref} -> ${shortHref}]`);
            }
          } else if (itemTag === 'button' || itemRole === 'button') {
            const btnLabel = itemLabel || oneLine(labelOf(item), 80) || '(button)';
            if (linkTexts.has(btnLabel.toLowerCase())) continue;
            stats.buttons += 1;
            const ref = registerRef(item);
            extras.push(`[button @${ref} ${btnLabel}]`);
          }
        }

        if (!baseText) return extras.join(' ');
        return extras.length ? `${baseText} ${extras.join(' ')}` : baseText;
      };

      const tableSelector = 'table, [role="table"], [role="grid"]';
      const rows = Array.from(el.querySelectorAll('tr, [role="row"]'))
        .filter((row) => row.closest(tableSelector) === el);
      for (const [rowIndex, row] of rows.slice(0, 100).entries()) {
        const cells = Array.from(
          row.querySelectorAll(
            ':scope > th, :scope > td, :scope > [role="cell"], :scope > [role="gridcell"], :scope > [role="rowheader"], :scope > [role="columnheader"]'
          )
        )
          .map(formatTableCell)
          .filter(Boolean)
          .slice(0, 16);
        if (cells.length) add(`[row ${rowIndex + 1}] ${cells.join(' | ')}`, 640);
        if (budgetExceeded()) break;
      }
      if (rows.length > 100) truncationReasons.add('table-row-limit');
      return true;
    }

    if (tag === 'summary') {
      const ref = registerRef(el);
      add(`[summary @${ref}] ${labelOf(el) || '(summary)'}${idHint}`);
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
      if (!parent || !isSelfVisible(parent) || shouldSkipTextParent(parent)) return;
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
    if (isSubtreeHidden(el)) return;

    const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'noscript', 'template', 'svg', 'path'].includes(tag)) return;

    const skipChildren = isSelfVisible(el) ? addElementLine(el) : false;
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

  for (const [idx, extra] of suppressedByIndex.entries()) {
    if (extra > 0 && idx < lines.length) {
      lines[idx] = `${lines[idx]} (+${extra} more)`;
    }
  }

  const meaningfulCount =
    stats.buttons +
    stats.links +
    stats.inputs +
    stats.headings +
    stats.tables +
    stats.treeItems +
    stats.textLines;

  let bodyLines = lines;
  if (meaningfulCount === 0 && !truncationReasons.has('time-limit') && !truncationReasons.has('node-limit')) {
    const fullFallback = normalizeText(document.body?.innerText || '');
    if (fullFallback) {
      const fallbackText = fullFallback.slice(0, MAX_FRAME_CHARS);
      if (fullFallback.length > fallbackText.length) truncationReasons.add('fallback-char-limit');
      bodyLines = lines.length ? [...lines, fallbackText] : [fallbackText];
    }
  }

  const header = [`[page] ${document.title || '(untitled)'}`, `[url] ${safeUrl(location.href)}`];
  const text = normalizeText([...header, ...bodyLines].join('\n'));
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
    truncated: truncationReasons.size > 0,
  };
}
