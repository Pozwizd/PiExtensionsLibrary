import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createSdkAgent } from '../sdk-agent.mjs';
import { createHub } from '../hub.mjs';
import { resolvePiCli } from '../sdk-utils.mjs';

// Real SDK login/logout orchestration with an in-memory credential store and a
// local OAuth provider. Never logs into a real account or calls a model.
test('installed SDK: OAuth login, stale replies, cancellation, logout and settings', {
  skip: process.env.STAGE_SDK_TEST !== '1', timeout: 60000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'stage-auth-sdk-'));
  const sdk = await import(pathToFileURL(join(dirname(resolvePiCli()), '..', 'index.js')).href);
  const { AuthStorage } = await import(pathToFileURL(join(dirname(resolvePiCli()), '..', 'core', 'auth-storage.js')).href);
  const credentials = AuthStorage.inMemory({ unrelated: { type: 'api_key', key: 'UNRELATED_SECRET' } });
  const models = await sdk.ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
  const base = models.getModels()[0];
  const model = { ...base, provider: 'stage-oauth-fixture', id: 'fixture-model', name: 'Fixture model' };
  models.registerNativeProvider({ id: 'stage-oauth-fixture', name: 'Fixture subscription',
    getModels: () => [model], auth: { oauth: { name: 'Fixture subscription login', isSubscription: true,
      login: async (interaction, options) => {
        assert.ok(options.getDeviceId());
        interaction.notify({ type: 'auth_url', url: 'https://example.com/authorize?state=fixture' });
        const answer = await interaction.prompt({ type: 'secret', message: 'Local OAuth fixture' });
        if (answer !== 'fixture answer') throw new Error('Invalid fixture answer');
        return { type: 'oauth', access: 'FIXTURE_ACCESS_SECRET', refresh: 'FIXTURE_REFRESH_SECRET', expires: Date.now() + 3600000 };
      }, refresh: async (value) => value, toAuth: async (value) => ({ apiKey: value.access }),
    } } });
  const settings = sdk.SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: true } });
  const hub = createHub();
  let liveSession;
  const fixtureSdk = { ...sdk, createAgentSessionFromServices: async (options) => {
    const result = await sdk.createAgentSessionFromServices(options); liveSession = result.session; return result;
  }};
  const agent = createSdkAgent({ sdk: fixtureSdk, cwd: root, sessionDir: root, servicesOptions: {
    modelRuntime: models, settingsManager: settings,
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true },
  }});
  function wait(predicate) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error('Auth state not published')); }, 6000);
      const inspect = () => { const row = hub.list().find((item) => item.connected); const detail = row && hub.get(row.id); if (detail && predicate(detail)) { clearTimeout(timer); off(); resolve(detail); } };
      const off = hub.on(inspect); inspect();
    });
  }
  try {
    const initial = await agent.start(hub);
    assert.deepEqual(await agent.prompt(initial.id, '/settings'), { picker: 'settings' });
    assert.deepEqual(await agent.prompt(initial.id, '/login'), { picker: 'accounts' });
    const originalAvailable = models.getAvailable;
    models.getAvailable = async () => { throw new Error('Model catalog unavailable'); };
    assert.ok((await agent.preferences(initial.id)).providers.some((item) => item.id === 'stage-oauth-fixture'), 'login settings do not depend on model catalog');
    models.getAvailable = originalAvailable;
    const accepted = await agent.prompt(initial.id, '/login stage-oauth-fixture');
    assert.equal(accepted.accepted, true);
    const active = await wait((row) => row.management?.flow?.prompt);
    const flow = active.management.flow;
    assert.equal(active.running, true);
    await assert.rejects(agent.control(initial.id, { action: 'new' }), /AGENT_BUSY/);
    await assert.rejects(agent.control(initial.id, { action: 'auth-response', flowId: flow.id, promptId: 'stale', value: 'fixture answer' }), /AUTH_PROMPT_EXPIRED/);
    await agent.control(initial.id, { action: 'auth-response', flowId: flow.id, promptId: flow.prompt.id, value: 'fixture answer' });
    const complete = await wait((row) => row.management?.flow?.status === 'succeeded' && !row.running);
    assert.equal((await credentials.read('stage-oauth-fixture')).type, 'oauth');
    assert.ok((await agent.console(initial.id)).models.some((item) => item.id === model.id));
    for (const secret of ['fixture answer', 'FIXTURE_ACCESS_SECRET', 'FIXTURE_REFRESH_SECRET', 'UNRELATED_SECRET']) assert.ok(!JSON.stringify(complete).includes(secret));
    await agent.control(initial.id, { action: 'settings', patch: { hideThinkingBlock: true, transport: 'sse' } });
    assert.equal(settings.getHideThinkingBlock(), true);
    assert.equal(settings.getTransport(), 'sse');
    assert.equal(liveSession.agent.transport, 'sse', 'transport applies to this agent, not just the next launch');
    await assert.rejects(agent.control(initial.id, { action: 'settings', patch: { httpProxy: 'http://user:secret@proxy' } }), /INVALID_SETTINGS/);
    await agent.control(initial.id, { action: 'login', providerId: 'stage-oauth-fixture' });
    await wait((row) => row.management?.flow?.prompt);
    await agent.abort(initial.id);
    await wait((row) => row.management?.flow?.status === 'cancelled' && !row.running);
    assert.equal((await credentials.read('stage-oauth-fixture')).type, 'oauth', 'cancelled re-login preserves previous credential');
    const loggingOut = agent.prompt(initial.id, '/logout stage-oauth-fixture');
    const observed = loggingOut.catch(() => {});
    const confirmation = await wait((row) => row.ui?.dialogs?.[0]?.method === 'confirm');
    await agent.answer(initial.id, { id: confirmation.ui.dialogs[0].id, confirmed: true });
    assert.equal((await loggingOut).ok, true); await observed;
    assert.equal(await credentials.read('stage-oauth-fixture'), undefined);
    assert.equal((await credentials.read('unrelated')).key, 'UNRELATED_SECRET');
    assert.ok(!(await agent.console(initial.id)).models.some((item) => item.id === model.id));
    assert.equal(hub.get(initial.id).events.length, 0, 'auth does not add journal messages');
  } finally { await agent.stop(); rmSync(root, { recursive: true, force: true }); }
});
