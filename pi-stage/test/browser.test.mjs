import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { createAccessToken, startStageServer } from '../server.mjs';
import { HOST_COMMANDS } from '../commands.mjs';

// Uses a disposable Chrome profile, never the user's running browser.
test('browser: commands, retained drafts and extension dialogs', { skip: process.env.STAGE_BROWSER_TEST !== '1', timeout: 45_000 }, async (t) => {
  const net = createServer(); net.listen(0, '127.0.0.1'); await once(net, 'listening');
  const port = net.address().port; net.close(); await once(net, 'close');
  const dir = mkdtempSync(join(tmpdir(), 'stage-browser-'));
  let chrome, ws, server;
  const sent = [], answers = [], pending = new Map(); let sequence = 0, session;
  let ownedId = 'browser-fixture', finishReplacement;
  try {
    server = await startStageServer({ port, token: createAccessToken(), agents: {
      owns: (id) => id === ownedId,
      prompt: async (_id, text) => {
        sent.push(text);
        if (text !== '/new') throw new Error('FIXTURE_SEND_FAILED');
        const result = new Promise((resolve) => { finishReplacement = resolve; });
        server.hub.disconnect(ownedId);
        ownedId = 'replacement';
        server.hub.upsert({ id: ownedId, mode: 'sdk', ready: false, cwd: 'fixture', commands: HOST_COMMANDS, events: [],
          ui: { dialogs: [{ id: 'startup', method: 'input', title: 'Replacement startup', expiresAt: Date.now() + 10000 }], notices: [] } });
        return result;
      },
      answer: async (_id, body) => {
        answers.push(body);
        server.hub.upsert({ ...server.hub.get(ownedId), ready: true, ui: { dialogs: [], notices: [] } });
        if (body.id === 'startup') finishReplacement({ id: ownedId });
        return { ok: true };
      },
    }});
    server.hub.upsert({ id: 'browser-fixture', mode: 'sdk', ready: true, cwd: 'fixture', commands: HOST_COMMANDS, events: [] });
    const executable = process.env.STAGE_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
    chrome = spawn(executable, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome startup timeout')), 10_000);
      let output = '';
      chrome.once('error', (error) => { clearTimeout(timer); reject(error); });
      chrome.stderr.on('data', (data) => { output += data; const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
    });
    ws = new WebSocket(endpoint); await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
    ws.addEventListener('message', ({ data }) => { const message = JSON.parse(data); const job = pending.get(message.id); if (job) { pending.delete(message.id); if (message.error) job.reject(new Error(message.error.message)); else job.resolve(message.result); } });
    function call(method, params = {}, sessionId = session) {
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 5000);
        pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    }
    const target = await call('Target.createTarget', { url: 'about:blank' });
    session = (await call('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
    await call('Runtime.enable');
    await call('Page.navigate', { url: server.url });
    async function evaluate(expression) {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + ': ' + result.exceptionDetails.exception?.description);
      return result.result.value;
    }
    async function until(expression) {
      const end = Date.now() + 8000;
      while (Date.now() < end) { if (await evaluate(expression)) return; await new Promise((resolve) => setTimeout(resolve, 30)); }
      throw new Error('Browser condition timed out: ' + expression);
    }
    async function key(key, code = key) {
      const windowsVirtualKeyCode = { Tab: 9, Enter: 13, Escape: 27 }[key];
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
    }
    await until("document.querySelector('.composer textarea') && document.querySelector('h1').textContent.includes('fixture')");
    await evaluate("document.querySelector('.composer textarea').focus()");
    await call('Input.insertText', { text: '/new' });
    await until("document.querySelector('.commands button')?.textContent.includes('/new')");
    await key('Tab');
    await until("document.querySelector('.composer textarea').value === '/new '");
    assert.equal(await evaluate("document.querySelector('.composer textarea').value"), '/new ');
    assert.deepEqual(sent, []); // completion never executes /new
    await evaluate("const box = document.querySelector('.composer textarea'); box.value = 'retained draft'; box.dispatchEvent(new Event('input', {bubbles:true})); box.focus()");
    await key('Enter');
    await until("document.body.textContent.includes('FIXTURE_SEND_FAILED')");
    assert.equal(await evaluate("document.querySelector('.composer textarea').value"), 'retained draft');
    server.hub.upsert({ ...server.hub.get('browser-fixture'), ui: { dialogs: [{ id: 'dialog', method: 'confirm', title: 'Fixture approval', message: 'Deny by default', expiresAt: Date.now() + 10000 }], notices: [] } });
    await until("document.querySelector('dialog')?.open === true");
    await key('Escape');
    await until("document.querySelector('dialog')?.open === false");
    assert.equal(answers[0].cancelled, true);
    assert.equal(await evaluate("document.querySelectorAll('form form').length"), 0);
    await evaluate("const box2 = document.querySelector('.composer textarea'); box2.value = '/new'; box2.dispatchEvent(new Event('input', {bubbles:true})); box2.focus()");
    await key('Enter');
    await until("document.querySelector('dialog')?.open && document.querySelector('dialog h2')?.textContent === 'Replacement startup'");
    await evaluate("const input = document.querySelector('dialog textarea'); input.value = 'replacement answer'; input.dispatchEvent(new Event('input', {bubbles:true})); document.querySelector('dialog button[type=submit]').click()");
    await until("!document.querySelector('dialog')?.open && document.querySelector('h1')?.textContent.includes('replacem')");
    assert.equal(answers.at(-1).value, 'replacement answer');
    t.diagnostic('command completion, retained draft, cancellation and replacement startup dialog passed');
    await call('Browser.close', {}, null).catch(() => {});
  } finally {
    ws?.close(); chrome?.kill(); await server?.close();
    // Chrome may finish profile cleanup shortly after closing; retry filesystem cleanup only.
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* temp profile only */ }
  }
});
