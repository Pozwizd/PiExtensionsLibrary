// Self-contained function executed via chrome.scripting.executeScript({ func }).
// Must NOT reference any outer module-scope variables or imports.
export async function performDomInteraction(params = {}) {
  const DEFAULT_WAIT_TIMEOUT_MS = 10000;
  const MAX_WAIT_TIMEOUT_MS = 30000;
  const POLL_INTERVAL_MS = 100;
  const SENSITIVE_RE =
    /password|secret|token|credential|authorization|api[-_ ]?key|access[-_ ]?key|\b(cvv|cvc|ssn|otp)\b/i;

  const oneLine = (value, max = 160) => {
    const normalized = String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
    return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
  };

  const fail = (errorCode, message) => ({
    matched: true,
    errorCode,
    message,
  });

  const isVisibleElement = (el) => {
    if (!el || !(el instanceof Element) || !el.isConnected) return false;
    if (el.closest('[hidden], [inert]') || el.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    if (typeof getComputedStyle === 'function') {
      let cur = el;
      while (cur && cur.nodeType === Node.ELEMENT_NODE) {
        const style = getComputedStyle(cur);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
          return false;
        }
        cur = cur.parentElement;
      }
    }
    return true;
  };

  const assertInteractable = (el) => {
    if (!el || !el.isConnected) {
      return fail('STALE_ELEMENT_REF', 'Element reference is no longer connected to the DOM. Re-read the page.');
    }
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') {
      return fail('ELEMENT_NOT_INTERACTABLE', 'Target element is disabled.');
    }
    if (!isVisibleElement(el)) {
      return fail('ELEMENT_NOT_INTERACTABLE', 'Target element is hidden or not interactable.');
    }
    return null;
  };

  const isSensitiveField = (el) => {
    const inputType = String(el.getAttribute('type') || '').toLowerCase();
    if (inputType === 'password') return true;
    const autocomplete = String(el.getAttribute('autocomplete') || '').toLowerCase();
    if (/(current-password|new-password|one-time-code|cc-number|cc-csc)/.test(autocomplete)) {
      return true;
    }
    const descriptor = [
      el.getAttribute('name'),
      el.getAttribute('id'),
      el.getAttribute('aria-label'),
      el.getAttribute('placeholder'),
      el.getAttribute('data-testid'),
    ]
      .filter(Boolean)
      .join(' ');
    return SENSITIVE_RE.test(descriptor);
  };

  const describeElement = (el, resolvedRef = '') => {
    if (!el || !(el instanceof Element)) return null;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || undefined;
    const rawLabel =
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      (tag === 'input' || tag === 'textarea' ? el.getAttribute('name') || el.id : el.textContent);
    const label = oneLine(rawLabel, 80) || undefined;
    return {
      tag,
      ...(role ? { role } : {}),
      ...(resolvedRef ? { ref: resolvedRef } : {}),
      ...(label && !isSensitiveField(el) ? { label } : {}),
    };
  };

  const resolveTarget = ({ ref, snapshotId, selector }) => {
    if (typeof ref === 'string' && ref.trim()) {
      const cleanRef = ref.trim().replace(/^@/, '');
      const store = globalThis.__piAgentRefStore;
      if (snapshotId) {
        if (!store || String(store.token || '') !== String(snapshotId)) {
          return { matched: false, staleToken: true };
        }
      }
      if (!store || !(store.refs instanceof Map) || !store.refs.has(cleanRef)) {
        return { matched: false };
      }
      const el = store.refs.get(cleanRef);
      if (!el || !(el instanceof Element) || !el.isConnected) {
        return fail('STALE_ELEMENT_REF', `Element reference @${cleanRef} is detached from the DOM. Call get_browser_tab_text again.`);
      }
      return { matched: true, element: el, resolvedRef: cleanRef };
    }

    if (typeof selector === 'string' && selector.trim()) {
      let el = null;
      try {
        el = document.querySelector(selector);
      } catch (err) {
        return fail('INVALID_REQUEST', `Invalid CSS selector: ${err?.message || selector}`);
      }
      if (!el) return { matched: false };
      return { matched: true, element: el, resolvedRef: '' };
    }

    return { matched: true, element: null, resolvedRef: '' };
  };

  const scrollTargetIntoView = (el) => {
    try {
      el?.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' });
    } catch {
      try {
        el?.scrollIntoView?.(true);
      } catch {
        // Ignore in minimal DOM mocks.
      }
    }
  };

  const dispatchClickSequence = (el) => {
    if (typeof el.focus === 'function') {
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
    }
    const eventOpts = { bubbles: true, cancelable: true, view: window };
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerdown', eventOpts));
    }
    el.dispatchEvent(new MouseEvent('mousedown', eventOpts));
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerup', eventOpts));
    }
    el.dispatchEvent(new MouseEvent('mouseup', eventOpts));
    if (typeof el.click === 'function') {
      el.click();
    } else {
      el.dispatchEvent(new MouseEvent('click', eventOpts));
    }
  };

  const setNativeValue = (el, nextValue) => {
    const tag = el.tagName.toLowerCase();
    const proto =
      tag === 'textarea'
        ? globalThis.HTMLTextAreaElement?.prototype
        : tag === 'select'
          ? globalThis.HTMLSelectElement?.prototype
          : globalThis.HTMLInputElement?.prototype;
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
    if (setter) {
      setter.call(el, nextValue);
    } else {
      el.value = nextValue;
    }
  };

  const dispatchInputChange = (el, data = '') => {
    try {
      if (typeof InputEvent === 'function') {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data, inputType: 'insertText' }));
      } else {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const parseKeySpec = (rawKey) => {
    const parts = String(rawKey || '')
      .split('+')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) return null;

    let ctrlKey = false;
    let shiftKey = false;
    let altKey = false;
    let metaKey = false;
    let key = parts[parts.length - 1];

    for (const mod of parts.slice(0, -1)) {
      const lower = mod.toLowerCase();
      if (lower === 'ctrl' || lower === 'control') ctrlKey = true;
      else if (lower === 'shift') shiftKey = true;
      else if (lower === 'alt' || lower === 'option') altKey = true;
      else if (lower === 'meta' || lower === 'cmd' || lower === 'command' || lower === 'super') metaKey = true;
      else return null;
    }

    if (key === 'Space' || key === 'Spacebar') key = ' ';
    const specialMap = {
      Enter: { code: 'Enter', keyCode: 13 },
      Escape: { code: 'Escape', keyCode: 27 },
      Tab: { code: 'Tab', keyCode: 9 },
      Backspace: { code: 'Backspace', keyCode: 8 },
      Delete: { code: 'Delete', keyCode: 46 },
      ArrowUp: { code: 'ArrowUp', keyCode: 38 },
      ArrowDown: { code: 'ArrowDown', keyCode: 40 },
      ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
      ArrowRight: { code: 'ArrowRight', keyCode: 39 },
      Home: { code: 'Home', keyCode: 36 },
      End: { code: 'End', keyCode: 35 },
      PageUp: { code: 'PageUp', keyCode: 33 },
      PageDown: { code: 'PageDown', keyCode: 34 },
      ' ': { code: 'Space', keyCode: 32 },
    };
    const special = specialMap[key];
    let code = special?.code || '';
    let keyCode = special?.keyCode || 0;
    if (!special && key.length === 1) {
      const upper = key.toUpperCase();
      keyCode = upper.charCodeAt(0);
      if (/^[a-z]$/i.test(key)) code = `Key${upper}`;
      else if (/^[0-9]$/.test(key)) code = `Digit${key}`;
      else code = key;
    }

    return { key, code, keyCode, ctrlKey, shiftKey, altKey, metaKey };
  };

  const dispatchKeyPress = (target, spec) => {
    const init = {
      key: spec.key,
      code: spec.code,
      keyCode: spec.keyCode,
      which: spec.keyCode,
      ctrlKey: spec.ctrlKey,
      shiftKey: spec.shiftKey,
      altKey: spec.altKey,
      metaKey: spec.metaKey,
      bubbles: true,
      cancelable: true,
    };
    const downNotCancelled = target.dispatchEvent(new KeyboardEvent('keydown', init));
    if (spec.key.length === 1 || spec.key === 'Enter') {
      target.dispatchEvent(new KeyboardEvent('keypress', init));
    }
    target.dispatchEvent(new KeyboardEvent('keyup', init));

    if (
      downNotCancelled &&
      spec.key === 'Enter' &&
      !spec.ctrlKey &&
      !spec.shiftKey &&
      !spec.altKey &&
      !spec.metaKey &&
      target.form
    ) {
      if (typeof target.form.requestSubmit === 'function') {
        target.form.requestSubmit();
      } else {
        target.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }
    }
  };

  const action = String(params.action || '');

  if (action === 'click') {
    if (!params.ref && !params.selector) {
      return fail('INVALID_REQUEST', 'click requires ref or selector.');
    }
    const target = resolveTarget(params);
    if (!target.matched || target.errorCode) return target;
    scrollTargetIntoView(target.element);
    const blocked = assertInteractable(target.element);
    if (blocked) return blocked;
    dispatchClickSequence(target.element);
    return {
      matched: true,
      action: 'click',
      element: describeElement(target.element, target.resolvedRef),
      url: location.href,
    };
  }

  if (action === 'fill') {
    if (!params.ref && !params.selector) {
      return fail('INVALID_REQUEST', 'fill requires ref or selector.');
    }
    if (typeof params.value !== 'string') {
      return fail('INVALID_REQUEST', 'fill requires string value.');
    }
    const target = resolveTarget(params);
    if (!target.matched || target.errorCode) return target;
    const el = target.element;
    scrollTargetIntoView(el);
    const blocked = assertInteractable(el);
    if (blocked) return blocked;

    const tag = el.tagName.toLowerCase();
    const inputType = String(el.getAttribute('type') || '').toLowerCase();
    const isContentEditable =
      el.isContentEditable === true ||
      el.getAttribute('contenteditable') === '' ||
      el.getAttribute('contenteditable') === 'true';

    if (tag === 'select') {
      return fail('ELEMENT_NOT_INTERACTABLE', 'Use action="select" to choose an option in a <select> element.');
    }
    if (tag === 'input' && ['file', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image'].includes(inputType)) {
      return fail('ELEMENT_NOT_INTERACTABLE', `Cannot fill input[type="${inputType}"]; use click instead.`);
    }
    if (tag !== 'input' && tag !== 'textarea' && !isContentEditable) {
      return fail('ELEMENT_NOT_INTERACTABLE', `Element <${tag}> is not a fillable text control.`);
    }
    if (el.readOnly === true || el.getAttribute('aria-readonly') === 'true') {
      return fail('ELEMENT_NOT_INTERACTABLE', 'Target input is read-only.');
    }
    if (isSensitiveField(el) && params.allowSensitive !== true) {
      return fail(
        'SENSITIVE_FIELD_BLOCKED',
        'Refusing to fill a password or credential field without allowSensitive=true.',
      );
    }

    el.focus?.({ preventScroll: true });
    const shouldClear = params.clear !== false;

    if (isContentEditable) {
      const nextText = shouldClear ? params.value : `${el.textContent || ''}${params.value}`;
      el.textContent = nextText;
    } else {
      const nextValue = shouldClear ? params.value : `${el.value || ''}${params.value}`;
      setNativeValue(el, nextValue);
    }
    dispatchInputChange(el, params.value);

    if (params.submit === true) {
      dispatchKeyPress(el, {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        metaKey: false,
      });
    }

    return {
      matched: true,
      action: 'fill',
      cleared: shouldClear,
      submitted: params.submit === true,
      element: describeElement(el, target.resolvedRef),
      url: location.href,
    };
  }

  if (action === 'select') {
    if (!params.ref && !params.selector) {
      return fail('INVALID_REQUEST', 'select requires ref or selector.');
    }
    if (typeof params.value !== 'string') {
      return fail('INVALID_REQUEST', 'select requires string value.');
    }
    const target = resolveTarget(params);
    if (!target.matched || target.errorCode) return target;
    const el = target.element;
    scrollTargetIntoView(el);
    const blocked = assertInteractable(el);
    if (blocked) return blocked;

    const tag = el.tagName.toLowerCase();
    const desired = params.value;
    const desiredLower = desired.trim().toLowerCase();

    if (tag === 'select') {
      const options = Array.from(el.options || el.querySelectorAll('option'));
      const matchedOption =
        options.find((opt) => opt.value === desired) ||
        options.find((opt) => String(opt.textContent || opt.label || '').trim() === desired.trim()) ||
        options.find((opt) => String(opt.textContent || opt.label || '').trim().toLowerCase() === desiredLower);

      if (!matchedOption) {
        return fail('ELEMENT_NOT_FOUND', `No <option> matching "${oneLine(desired, 80)}" was found.`);
      }
      if (matchedOption.disabled) {
        return fail('ELEMENT_NOT_INTERACTABLE', 'Matching <option> is disabled.');
      }

      el.focus?.({ preventScroll: true });
      matchedOption.selected = true;
      setNativeValue(el, matchedOption.value);
      dispatchInputChange(el);
      return {
        matched: true,
        action: 'select',
        selectedLabel: oneLine(matchedOption.textContent || matchedOption.label || matchedOption.value, 120),
        element: describeElement(el, target.resolvedRef),
        url: location.href,
      };
    }

    const findAriaOptions = () => {
      const controlledId = el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '';
      const scopes = [];
      for (const id of controlledId.split(/\s+/).filter(Boolean)) {
        const linked = document.getElementById(id);
        if (linked) scopes.push(linked);
      }
      scopes.push(el);
      const localOptions = [];
      for (const scope of scopes) {
        localOptions.push(...scope.querySelectorAll('[role="option"], [role="menuitemradio"], [role="menuitem"]'));
      }
      if (localOptions.length > 0) return localOptions;
      return Array.from(document.querySelectorAll('[role="listbox"] [role="option"], [role="menu"] [role="menuitem"]'));
    };

    let options = findAriaOptions();
    const matchOption = (list) =>
      list.find((opt) => opt.getAttribute('data-value') === desired || opt.getAttribute('value') === desired) ||
      list.find((opt) => oneLine(opt.textContent, 200) === desired.trim()) ||
      list.find((opt) => oneLine(opt.textContent, 200).toLowerCase() === desiredLower);

    let chosen = matchOption(options);
    if (!chosen) {
      dispatchClickSequence(el);
      options = findAriaOptions();
      chosen = matchOption(options);
    }

    if (!chosen) {
      return fail('ELEMENT_NOT_FOUND', `No selectable option matching "${oneLine(desired, 80)}" was found.`);
    }
    const optionBlocked = assertInteractable(chosen);
    if (optionBlocked) return optionBlocked;
    dispatchClickSequence(chosen);
    return {
      matched: true,
      action: 'select',
      selectedLabel: oneLine(chosen.textContent, 120),
      element: describeElement(el, target.resolvedRef),
      url: location.href,
    };
  }

  if (action === 'press_key') {
    if (typeof params.key !== 'string' || !params.key.trim()) {
      return fail('INVALID_REQUEST', 'press_key requires non-empty key.');
    }
    const spec = parseKeySpec(params.key);
    if (!spec) {
      return fail('INVALID_REQUEST', `Unsupported key specification: ${params.key}`);
    }

    let keyTarget = null;
    let resolvedRef = '';
    if (params.ref || params.selector) {
      const target = resolveTarget(params);
      if (!target.matched || target.errorCode) return target;
      scrollTargetIntoView(target.element);
      const blocked = assertInteractable(target.element);
      if (blocked) return blocked;
      keyTarget = target.element;
      resolvedRef = target.resolvedRef;
      keyTarget.focus?.({ preventScroll: true });
    } else {
      keyTarget =
        document.activeElement && document.activeElement !== document.documentElement
          ? document.activeElement
          : document.body || document.documentElement;
    }

    if (!keyTarget) {
      return fail('ELEMENT_NOT_FOUND', 'No active element available to receive keypress.');
    }

    dispatchKeyPress(keyTarget, spec);
    return {
      matched: true,
      action: 'press_key',
      key: params.key,
      element: describeElement(keyTarget, resolvedRef),
      url: location.href,
    };
  }

  const findBestScrollContainer = () => {
    const docScroller = document.scrollingElement || document.documentElement || document.body;
    const winHeight = window.innerHeight || docScroller?.clientHeight || 0;
    if (docScroller && (docScroller.scrollHeight || 0) > winHeight + 2) {
      if (typeof getComputedStyle !== 'function') return null;
      const docOverflowY = String(getComputedStyle(docScroller)?.overflowY || '').toLowerCase();
      if (docOverflowY !== 'hidden') return null;
    }

    if (typeof document.querySelectorAll !== 'function' || typeof getComputedStyle !== 'function') {
      return null;
    }

    let bestEl = null;
    let bestScore = -1;
    const candidates = document.querySelectorAll('main, [role="main"], article, section, div');
    for (const el of candidates) {
      if (!isVisibleElement(el)) continue;
      const overflowY = String(getComputedStyle(el)?.overflowY || '').toLowerCase();
      if (overflowY !== 'auto' && overflowY !== 'scroll' && overflowY !== 'overlay') continue;

      const clientHeight = el.clientHeight || 0;
      const clientWidth = el.clientWidth || 0;
      const scrollHeight = el.scrollHeight || 0;
      if (clientHeight < 100 || clientWidth < 150 || scrollHeight <= clientHeight + 4) continue;

      let score = clientWidth * clientHeight;
      const tag = String(el.tagName || '').toLowerCase();
      const role = String(el.getAttribute?.('role') || '').toLowerCase();
      if (tag === 'main' || role === 'main' || el.closest?.('main, [role="main"]')) {
        score *= 2;
      } else if (
        tag === 'nav' ||
        tag === 'aside' ||
        el.closest?.('nav, aside, [role="navigation"], [role="tree"]')
      ) {
        score *= 0.25;
      }

      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }
    return bestEl;
  };

  if (action === 'scroll') {
    const direction = params.direction || (params.ref || params.selector ? 'into_view' : 'down');
    if (direction === 'into_view') {
      if (!params.ref && !params.selector) {
        return fail('INVALID_REQUEST', 'scroll direction="into_view" requires ref or selector.');
      }
      const target = resolveTarget(params);
      if (!target.matched || target.errorCode) return target;
      if (!isVisibleElement(target.element)) {
        return fail('ELEMENT_NOT_INTERACTABLE', 'Target element is hidden.');
      }
      scrollTargetIntoView(target.element);
      return {
        matched: true,
        action: 'scroll',
        direction: 'into_view',
        element: describeElement(target.element, target.resolvedRef),
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0,
      };
    }

    const hasExplicitTarget = Boolean(params.ref || params.selector);
    let container = null;
    let resolvedRef = '';
    if (hasExplicitTarget) {
      const target = resolveTarget(params);
      if (!target.matched || target.errorCode) return target;
      container = target.element;
      resolvedRef = target.resolvedRef;
    } else {
      container = findBestScrollContainer();
    }

    const scroller = container || document.scrollingElement || document.documentElement || document.body;
    const viewportH = container
      ? container.clientHeight || window.innerHeight || 800
      : window.innerHeight || scroller?.clientHeight || 800;
    const step =
      Number.isInteger(params.amount) && params.amount > 0
        ? params.amount
        : Math.max(300, Math.round(viewportH * 0.8));
    const scrollHeight = scroller?.scrollHeight || document.body?.scrollHeight || 0;
    const maxTop = Math.max(0, scrollHeight - viewportH);
    const prevScrollY = container ? container.scrollTop || 0 : window.scrollY || scroller?.scrollTop || 0;

    const applyScroll = (topValue, isDelta) => {
      if (container) {
        if (typeof container.scrollBy === 'function' && isDelta) {
          container.scrollBy({ top: topValue, left: 0 });
        } else if (typeof container.scrollTo === 'function' && !isDelta) {
          container.scrollTo({ top: topValue, left: 0 });
        } else {
          const targetTop = isDelta ? (container.scrollTop || 0) + topValue : topValue;
          container.scrollTop = Math.min(maxTop, Math.max(0, targetTop));
        }
        return;
      }
      if (isDelta && typeof window.scrollBy === 'function') {
        window.scrollBy({ top: topValue, left: 0 });
      } else if (!isDelta && typeof window.scrollTo === 'function') {
        window.scrollTo({ top: topValue, left: 0 });
      } else if (scroller) {
        const targetTop = isDelta ? (scroller.scrollTop || 0) + topValue : topValue;
        scroller.scrollTop = Math.min(maxTop, Math.max(0, targetTop));
      }
    };

    if (direction === 'top') applyScroll(0, false);
    else if (direction === 'bottom') applyScroll(maxTop, false);
    else if (direction === 'up') applyScroll(-step, true);
    else applyScroll(step, true);

    const nextScrollY = container ? container.scrollTop || 0 : window.scrollY || scroller?.scrollTop || 0;
    const atTop = nextScrollY <= 1;
    const atBottom = scrollHeight > 0 ? nextScrollY + viewportH >= scrollHeight - 2 : false;

    return {
      matched: true,
      action: 'scroll',
      direction,
      targetType: container ? (hasExplicitTarget ? 'element' : 'auto_container') : 'window',
      ...(container ? { element: describeElement(container, resolvedRef) } : {}),
      scrollX: container ? container.scrollLeft || 0 : window.scrollX || 0,
      scrollY: nextScrollY,
      prevScrollY,
      scrolled: nextScrollY !== prevScrollY,
      clientHeight: viewportH,
      scrollHeight,
      atTop,
      atBottom,
    };
  }

  if (action === 'wait') {
    const condition =
      params.condition ||
      (params.selector ? 'selector' : params.text ? 'text' : params.urlContains ? 'url' : '');
    if (!['selector', 'text', 'url', 'gone'].includes(condition)) {
      return fail('INVALID_REQUEST', 'wait requires condition (selector|text|url|gone) with matching parameter.');
    }
    if ((condition === 'selector' || condition === 'gone') && typeof params.selector !== 'string') {
      return fail('INVALID_REQUEST', `wait condition="${condition}" requires selector.`);
    }
    if (condition === 'text' && (typeof params.text !== 'string' || !params.text)) {
      return fail('INVALID_REQUEST', 'wait condition="text" requires text.');
    }
    if (condition === 'url' && (typeof params.urlContains !== 'string' || !params.urlContains)) {
      return fail('INVALID_REQUEST', 'wait condition="url" requires urlContains.');
    }

    if (condition === 'selector' || condition === 'gone') {
      try {
        document.querySelector(params.selector);
      } catch (err) {
        return fail('INVALID_REQUEST', `Invalid CSS selector: ${err?.message || params.selector}`);
      }
    }

    const timeoutMs = Math.min(
      Math.max(Number.isFinite(params.timeoutMs) ? Number(params.timeoutMs) : DEFAULT_WAIT_TIMEOUT_MS, 1),
      MAX_WAIT_TIMEOUT_MS,
    );
    const startedAt = Date.now();

    const checkCondition = () => {
      if (condition === 'selector') {
        const el = document.querySelector(params.selector);
        return Boolean(el && isVisibleElement(el));
      }
      if (condition === 'gone') {
        const el = document.querySelector(params.selector);
        return !el || !isVisibleElement(el);
      }
      if (condition === 'text') {
        const bodyText = String(document.body?.innerText || document.body?.textContent || '');
        return bodyText.includes(params.text);
      }
      if (condition === 'url') {
        return String(location.href || '').includes(params.urlContains);
      }
      return false;
    };

    while (!checkCondition()) {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) {
        return fail(
          'WAIT_CONDITION_TIMEOUT',
          `Timed out after ${timeoutMs}ms waiting for condition="${condition}".`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_INTERVAL_MS, timeoutMs - elapsed)));
    }

    return {
      matched: true,
      action: 'wait',
      condition,
      waitedMs: Date.now() - startedAt,
      url: location.href,
    };
  }

  return fail('INVALID_ACTION', `Unsupported interaction action: ${action}`);
}
