import { randomUUID } from 'node:crypto';

// All dialog state is host-owned, session-scoped and replayable after reconnect.
export function createWebUI({ changed = () => {}, theme, defaultTimeout = 120_000 } = {}) {
  const pending = new Map();
  const notices = [];
  const statuses = {};
  let closed = false;
  function notify(message, type = 'info') {
    notices.push({ id: randomUUID(), message: String(message), type });
    if (notices.length > 20) notices.shift();
    changed();
  }
  function ask(method, fields, opts = {}) {
    if (closed || opts.signal?.aborted) return Promise.resolve(method === 'confirm' ? false : undefined);
    if (pending.size >= 16) return Promise.reject(new Error('TOO_MANY_DIALOGS'));
    const id = randomUUID();
    const timeout = Math.min(Math.max(opts.timeout ?? defaultTimeout, 1), 600_000);
    return new Promise((resolve) => {
      const finish = (value) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', abort);
        pending.delete(id);
        resolve(value);
        changed();
      };
      const abort = () => finish(method === 'confirm' ? false : undefined);
      const timer = setTimeout(abort, timeout);
      pending.set(id, { view: { id, method, ...fields, expiresAt: Date.now() + timeout }, finish });
      opts.signal?.addEventListener('abort', abort, { once: true });
      changed();
    });
  }
  const context = {
    select: (title, options, opts) => ask('select', { title, options: [...options] }, opts),
    confirm: (title, message, opts) => ask('confirm', { title, message }, opts),
    input: (title, placeholder, opts) => ask('input', { title, placeholder }, opts),
    editor: (title, prefill) => ask('editor', { title, prefill }),
    notify,
    setStatus: (key, text) => { if (text === undefined) delete statuses[key]; else statuses[key] = String(text); changed(); },
    setWidget: (_key, content) => { if (Array.isArray(content)) notify(content.join('\n')); },
    custom: async () => { throw new Error('STAGE_TUI_COMPONENT_UNSUPPORTED: this command requires a terminal UI'); },
    onTerminalInput: () => () => {},
    setWorkingMessage() {}, setWorkingVisible() {}, setWorkingIndicator() {}, setHiddenThinkingLabel() {},
    setFooter() {}, setHeader() {}, setTitle() {}, setEditorComponent() {}, addAutocompleteProvider() {},
    setToolsExpanded() {}, getToolsExpanded: () => false,
    getEditorComponent: () => undefined, getEditorText: () => '',
    setEditorText: (text) => notify(`Editor text (copy into your draft):\n${text}`),
    pasteToEditor: (text) => notify(`Editor text (copy into your draft):\n${text}`),
    theme, getAllThemes: () => [], getTheme: () => undefined,
    setTheme: () => ({ success: false, error: 'Stage has its own web theme' }),
  };
  return {
    context,
    snapshot: () => ({ dialogs: [...pending.values()].map((item) => item.view), notices: [...notices], statuses: { ...statuses } }),
    answer(body) {
      const item = pending.get(body?.id);
      if (!item) throw new Error('DIALOG_EXPIRED');
      const method = item.view.method;
      if (body.cancelled === true) { item.finish(method === 'confirm' ? false : undefined); return; }
      if (method === 'confirm') {
        if (typeof body.confirmed !== 'boolean') throw new Error('INVALID_DIALOG_RESPONSE');
        item.finish(body.confirmed);
      } else {
        if (typeof body.value !== 'string' || body.value.length > 48_000) throw new Error('INVALID_DIALOG_RESPONSE');
        if (method === 'select' && !item.view.options.includes(body.value)) throw new Error('INVALID_DIALOG_OPTION');
        item.finish(body.value);
      }
    },
    cancelAll() { for (const item of [...pending.values()]) item.finish(item.view.method === 'confirm' ? false : undefined); },
    dispose() { closed = true; this.cancelAll(); },
  };
}
