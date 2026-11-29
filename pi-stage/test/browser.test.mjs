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
  const sent = [], answers = [], controls = [], pending = new Map(); let sequence = 0, session;
  let ownedId = 'browser-fixture', finishReplacement, finishLogout;
  const management = { settings: { compactionEnabled: true, retryEnabled: true, hideThinkingBlock: false, transport: 'auto', scope: 'global', projectOverrides: [] },
    providers: [{ id: 'oauth-fixture', name: 'Fixture subscription', oauth: true, subscription: true, oauthLabel: 'Fixture OAuth login', apiKey: false, storedType: null, configured: false }], flow: null };
  try {
    server = await startStageServer({ port, token: createAccessToken(), agents: {
      owns: (id) => id === ownedId,
      prompt: async (_id, text) => {
        sent.push(text);
        if (text === '/resume') return { picker: 'resume' };
        if (text === '/settings') return { picker: 'settings' };
        if (text === '/login' || text === '/logout') return { picker: 'accounts' };
        if (text !== '/new') throw new Error('FIXTURE_SEND_FAILED');
        const result = new Promise((resolve) => { finishReplacement = resolve; });
        server.hub.disconnect(ownedId);
        ownedId = 'replacement';
        server.hub.upsert({ id: ownedId, mode: 'sdk', ready: false, cwd: 'fixture', commands: HOST_COMMANDS, events: [],
          ui: { dialogs: [{ id: 'startup', method: 'input', title: 'Replacement startup', expiresAt: Date.now() + 10000 }], notices: [] } });
        return result;
      },
      preferences: async () => management,
      console: async () => ({ id: ownedId, management, sessions: ownedId === 'browser-fixture' ? [] : [
        { id: ownedId, path: '/fixture/current.jsonl' },
        { id: 'saved-a', name: 'Saved A', path: '/fixture/a.jsonl', cwd: 'fixture' },
        { id: 'saved-b', name: 'Saved B', path: '/fixture/b.jsonl', cwd: 'fixture' },
      ] }),
      control: async (_id, body) => {
        if (body.action === 'settings') {
          Object.assign(management.settings, body.patch);
          server.hub.upsert({ ...server.hub.get(ownedId), management });
          return { ok: true };
        }
        if (body.action === 'login') {
          management.flow = { id: 'oauth-flow', providerId: body.providerId, status: 'running', events: [{ type: 'device_code', userCode: 'ABCD-1234', url: 'https://example.com/device' }], prompt: { id: 'auth-prompt', type: 'secret', message: 'Fixture secret' } };
          server.hub.upsert({ ...server.hub.get(ownedId), running: true, management });
          return { accepted: true, picker: 'accounts' };
        }
        if (body.action === 'auth-response') {
          assert.equal(body.value, 'BROWSER_SECRET');
          management.flow = { ...management.flow, status: 'succeeded', events: [], prompt: null, message: 'Fixture login saved' };
          management.providers[0].storedType = 'oauth';
          server.hub.upsert({ ...server.hub.get(ownedId), running: false, management });
          return { ok: true };
        }
        if (body.action === 'logout') {
          server.hub.upsert({ ...server.hub.get(ownedId), ui: { dialogs: [{ id: 'logout', method: 'confirm', title: 'Logout fixture', expiresAt: Date.now() + 10000 }], notices: [] } });
          return new Promise((resolve) => { finishLogout = resolve; });
        }
        controls.push(body);
        const result = new Promise((resolve) => { finishReplacement = resolve; });
        server.hub.disconnect(ownedId);
        ownedId = 'saved-b';
        server.hub.upsert({ id: ownedId, name: 'Saved B', mode: 'sdk', ready: false, cwd: 'fixture', commands: HOST_COMMANDS, events: [],
          ui: { dialogs: [{ id: 'startup', method: 'input', title: 'Resumed startup', expiresAt: Date.now() + 10000 }], notices: [] } });
        return result;
      },
      answer: async (_id, body) => {
        answers.push(body);
        server.hub.upsert({ ...server.hub.get(ownedId), ready: true, ui: { dialogs: [], notices: [] } });
        if (body.id === 'startup') finishReplacement({ id: ownedId });
        if (body.id === 'logout') {
          if (body.confirmed) management.providers[0].storedType = null;
          server.hub.upsert({ ...server.hub.get(ownedId), management });
          finishLogout({ ok: true, cancelled: !body.confirmed });
        }
        return { ok: true };
      },
    }});
    server.hub.upsert({ id: 'browser-fixture', mode: 'sdk', ready: true, cwd: 'fixture', commands: HOST_COMMANDS, events: [], management });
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
      throw new Error('Browser condition timed out: ' + expression + '\nPage: ' + String(await evaluate('document.body.innerText')).slice(-6000));
    }
    async function key(key, code = key) {
      const windowsVirtualKeyCode = { Tab: 9, Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38 }[key];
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
    await evaluate("const settingsBox = document.querySelector('.composer textarea'); settingsBox.value = '/settings'; settingsBox.dispatchEvent(new Event('input', {bubbles:true})); settingsBox.focus()");
    await key('Enter');
    await until("document.querySelector('dialog.preferences')?.open && !!document.querySelector('.preferences input[type=checkbox]')");
    await evaluate("document.querySelectorAll('.preferences input[type=checkbox]')[2].click()");
    await until("document.querySelectorAll('.preferences input[type=checkbox]')[2].checked && !document.querySelector('.preferences fieldset').disabled");
    assert.equal(management.settings.hideThinkingBlock, true);
    await key('Escape');
    await until("!document.querySelector('dialog.preferences')?.open");
    await evaluate("const loginBox = document.querySelector('.composer textarea'); loginBox.value = '/login'; loginBox.dispatchEvent(new Event('input', {bubbles:true})); loginBox.focus()");
    await key('Enter');
    await until("document.querySelector('dialog.preferences')?.open && !!document.querySelector('.providers button')");
    await evaluate("document.querySelector('.providers button').click()");
    await until("document.querySelector('.auth-flow input')?.type === 'password'");
    assert.equal(await evaluate("document.querySelector('.auth-flow a').href"), 'https://example.com/device');
    assert.ok(await evaluate("document.querySelector('.device-code').textContent.includes('ABCD-1234')"));
    await evaluate("document.querySelector('.auth-flow input').focus()");
    await call('Input.insertText', { text: 'BROWSER_SECRET' });
    await until("document.querySelector('.auth-flow input')?.value === 'BROWSER_SECRET' && document.querySelector('.auth-flow button[type=submit]')?.disabled === false");
    await evaluate("document.querySelector('.auth-flow button[type=submit]').click()");
    await until("document.querySelector('.auth-flow')?.getAttribute('data-status') === 'succeeded'");
    assert.equal(await evaluate("document.body.textContent.includes('BROWSER_SECRET')"), false);
    assert.equal(await evaluate("document.querySelector('.auth-flow input')"), null);
    await until("[...document.querySelectorAll('.providers button')].some(b => /Logout|Выйти/.test(b.textContent))");
    await evaluate("[...document.querySelectorAll('.providers button')].find(b => /Logout|Выйти/.test(b.textContent)).click()");
    await until("document.querySelector('app-extension-ui dialog')?.open && document.querySelector('app-extension-ui h2')?.textContent === 'Logout fixture'");
    await evaluate("document.querySelector('app-extension-ui button[type=submit]').click()");
    await until("!document.querySelector('app-extension-ui dialog')?.open && ![...document.querySelectorAll('.providers button')].some(b => /Logout|Выйти/.test(b.textContent))");
    await key('Escape');
    await until("!document.querySelector('dialog.preferences')?.open");
    assert.equal(await evaluate("document.querySelectorAll('form form').length"), 0);
    await evaluate("const resumeBox = document.querySelector('.composer textarea'); resumeBox.value = '/resume'; resumeBox.dispatchEvent(new Event('input', {bubbles:true})); resumeBox.focus()");
    await key('Enter');
    await until("document.querySelector('.resume-pop')?.textContent.includes('No other saved') || document.querySelector('.resume-pop')?.textContent.includes('Других сохранённых')");
    await key('Escape');
    await until("!document.querySelector('.resume-pop')");
    await evaluate("const box2 = document.querySelector('.composer textarea'); box2.value = '/new'; box2.dispatchEvent(new Event('input', {bubbles:true})); box2.focus()");
    await key('Enter');
    await until("document.querySelector('dialog')?.open && document.querySelector('dialog h2')?.textContent === 'Replacement startup'");
    await evaluate("const input = document.querySelector('dialog textarea'); input.value = 'replacement answer'; input.dispatchEvent(new Event('input', {bubbles:true})); document.querySelector('dialog button[type=submit]').click()");
    await until("!document.querySelector('dialog')?.open && document.querySelector('h1')?.textContent.includes('replacem')");
    assert.equal(answers.at(-1).value, 'replacement answer');
    await evaluate("const resumeBox2 = document.querySelector('.composer textarea'); resumeBox2.value = '/resume'; resumeBox2.dispatchEvent(new Event('input', {bubbles:true})); resumeBox2.focus()");
    await key('Enter');
    await until("document.querySelectorAll('.resume-pop button').length === 2");
    await key('ArrowDown');
    await until("document.querySelector('.resume-pop button.on')?.textContent.includes('Saved B')");
    await key('Enter');
    await until("document.querySelector('dialog')?.open && document.querySelector('dialog h2')?.textContent === 'Resumed startup'");
    assert.deepEqual(controls, [{ action: 'switch', path: '/fixture/b.jsonl' }]);
    await evaluate("const resumeAnswer = document.querySelector('dialog textarea'); resumeAnswer.value = 'resumed'; resumeAnswer.dispatchEvent(new Event('input', {bubbles:true})); document.querySelector('dialog button[type=submit]').click()");
    await until("!document.querySelector('dialog')?.open && document.querySelector('h1')?.textContent === 'Saved B'");
    await until("!document.querySelector('.resume-pop')");
    t.diagnostic('commands, drafts, dialogs, resume, settings, OAuth secret input and logout confirmation passed');
    await call('Browser.close', {}, null).catch(() => {});
  } finally {
    ws?.close(); chrome?.kill(); await server?.close();
    // Chrome may finish profile cleanup shortly after closing; retry filesystem cleanup only.
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* temp profile only */ }
  }
});
