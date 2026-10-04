import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolvePiCli } from '../sdk-utils.mjs';
import { test } from 'node:test';
import { createSdkAgent } from '../sdk-agent.mjs';
import { createHub } from '../hub.mjs';

// Opt-in: uses the installed SDK but never sends a model request or loads user extensions.
test('installed SDK: startup, dialogs, commands, session replacement and shutdown', { skip: process.env.STAGE_SDK_TEST !== '1', timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'stage-sdk-test-'));
  const hub = createHub();
  let answer, binds = 0;
  const startupAnswers = [];
  const fixture = (pi) => {
    pi.on('session_start', async (_event, ctx) => {
      binds++;
      startupAnswers.push(await ctx.ui.input('Startup dialog', 'fixture text'));
    });
    pi.registerCommand('stage-test-ask', {
      description: 'Integration test only',
      handler: async (_args, ctx) => { answer = await ctx.ui.confirm('Test confirmation', 'No model or tools will run.'); },
    });
  };
  const installed = await import(pathToFileURL(join(dirname(resolvePiCli()), '..', 'index.js')).href);
  const sdk = { ...installed, createAgentSessionFromServices: async (options) => {
    const result = await installed.createAgentSessionFromServices(options);
    // Setup-only sessions aren't persisted by Pi. Seed a fixture user entry without
    // prompting a model so resume can exercise an actual JSONL file.
    result.session.sessionManager.appendMessage({ role: 'user', content: 'SDK fixture: no inference', timestamp: Date.now() });
    return result;
  }};
  const agent = createSdkAgent({ sdk, sessionDir: root, servicesOptions: { resourceLoaderOptions: {
    noExtensions: true, noSkills: true, noPromptTemplates: true, extensionFactories: [fixture],
  }}});
  async function waitDialog(sessionId) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error('Dialog not published')); }, 4000);
      const inspect = () => {
        const row = sessionId ? hub.get(sessionId) : hub.list().find((item) => item.connected);
        const view = row && hub.get(row.id)?.ui?.dialogs?.[0];
        if (view) { clearTimeout(timer); off(); resolve({ sessionId: row.id, ...view }); }
      };
      const off = hub.on(inspect); inspect();
    });
  }
  try {
    const starting = agent.start(hub);
    const startFailure = starting.catch(() => {});
    const startupDialog = await waitDialog();
    assert.equal(hub.get(startupDialog.sessionId).ready, false);
    await assert.rejects(agent.prompt(startupDialog.sessionId, '/stage-test-ask'), /AGENT_BUSY/);
    await agent.answer(startupDialog.sessionId, { id: startupDialog.id, value: 'initial' });
    const initial = await starting;
    await startFailure;
    assert.equal(initial.ready, true);
    assert.equal(binds, 1);
    assert.ok(initial.commands.some((item) => item.name === 'stage-test-ask'));
    await assert.rejects(agent.prompt(initial.id, '/settings'), /UNSUPPORTED_COMMAND/);
    const prompt = agent.prompt(initial.id, '/stage-test-ask');
    // Observe the prompt immediately so a startup error cannot become unhandled.
    let failure;
    const observed = prompt.catch((error) => { failure = error; });
    const dialog = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(failure || new Error('Dialog not published')); }, 4000);
      const inspect = () => {
        const view = hub.get(initial.id)?.ui?.dialogs?.[0];
        if (view) { clearTimeout(timer); off(); resolve(view); }
      };
      const off = hub.on(inspect); inspect();
    });
    await assert.rejects(agent.control(initial.id, { action: 'new' }), /AGENT_BUSY/);
    await agent.answer(initial.id, { id: dialog.id, confirmed: false });
    await observed;
    if (failure) throw failure;
    assert.equal(answer, false);
    // Prompt bookkeeping completes in the next microtask.
    await new Promise((resolve) => setImmediate(resolve));
    await agent.control(initial.id, { action: 'name', name: 'Stage integration fixture' });
    const replacing = agent.control(initial.id, { action: 'new' });
    const replaceFailure = replacing.catch(() => {});
    const newDialog = await waitDialog();
    assert.notEqual(newDialog.sessionId, initial.id);
    await agent.answer(newDialog.sessionId, { id: newDialog.id, value: 'replacement' });
    const next = await replacing;
    await replaceFailure;
    assert.deepEqual(startupAnswers, ['initial', 'replacement']);
    assert.notEqual(next.id, initial.id);
    assert.equal(binds, 2);
    assert.equal(hub.get(next.id).ready, true);
    assert.equal(hub.get(initial.id).connected, false);
    await assert.rejects(agent.answer(initial.id, { id: dialog.id, confirmed: true }), /STALE_SESSION/);
    assert.ok(Array.isArray((await agent.tree(next.id)).nodes));
    const panel = await agent.console(next.id);
    assert.ok(panel.sessions.some((item) => item.id === initial.id), 'Stage resume catalog includes the previous session');
    assert.ok(panel.sessions.every((item) => item.path.startsWith(root)), 'resume never lists console files');
  } finally { await agent.stop(); rmSync(root, { recursive: true, force: true }); }
});
