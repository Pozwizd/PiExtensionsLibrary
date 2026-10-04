import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWebUI } from '../web-ui.mjs';

test('dialogs replay while pending, validate choices and settle exactly once', async () => {
  const ui = createWebUI();
  const result = ui.context.select('Pick', ['a', 'b']);
  const [view] = ui.snapshot().dialogs;
  assert.equal(ui.snapshot().dialogs[0].id, view.id);
  assert.throws(() => ui.answer({ id: view.id, value: 'c' }), /INVALID_DIALOG_OPTION/);
  ui.answer({ id: view.id, value: 'b' });
  assert.equal(await result, 'b');
  assert.equal(ui.snapshot().dialogs.length, 0);
  assert.throws(() => ui.answer({ id: view.id, value: 'b' }), /DIALOG_EXPIRED/);
});

test('confirm fails closed on timeout, abort, disposal, and stale answer', async () => {
  const ui = createWebUI({ defaultTimeout: 5 });
  assert.equal(await ui.context.confirm('Allow?', 'danger'), false);
  const signal = new AbortController();
  const pending = ui.context.confirm('Allow?', 'danger', { signal: signal.signal, timeout: 1000 });
  signal.abort(); assert.equal(await pending, false);
  const last = ui.context.confirm('Allow?', 'danger');
  const id = ui.snapshot().dialogs[0].id;
  ui.dispose(); assert.equal(await last, false);
  assert.throws(() => ui.answer({ id, confirmed: true }), /DIALOG_EXPIRED/);
  assert.equal(await ui.context.confirm('closed', ''), false);
});

test('input/editor cancel without a value, custom terminal widgets fail explicitly', async () => {
  const ui = createWebUI();
  const input = ui.context.input('Name');
  const editor = ui.context.editor('Edit', 'seed');
  assert.equal(ui.snapshot().dialogs[1].prefill, 'seed');
  ui.cancelAll();
  assert.equal(await input, undefined); assert.equal(await editor, undefined);
  await assert.rejects(ui.context.custom(), /TUI_COMPONENT_UNSUPPORTED/);
  for (let i = 0; i < 30; i++) ui.context.notify(String(i));
  assert.equal(ui.snapshot().notices.length, 20);
});
