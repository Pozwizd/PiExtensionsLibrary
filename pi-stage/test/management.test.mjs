import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createManagement } from '../management.mjs';

function fixture(overrides = {}, options = {}) {
  const stored = [];
  const state = { compactionEnabled: true, retryEnabled: true, hideThinkingBlock: false, transport: 'auto' };
  const writes = [];
  const settings = {
    getCompactionEnabled: () => state.compactionEnabled, setCompactionEnabled: (v) => { state.compactionEnabled = v; writes.push(v); },
    getRetryEnabled: () => state.retryEnabled, setRetryEnabled: (v) => { state.retryEnabled = v; writes.push(v); },
    getHideThinkingBlock: () => state.hideThinkingBlock, setHideThinkingBlock: (v) => { state.hideThinkingBlock = v; writes.push(v); },
    getTransport: () => state.transport, setTransport: (v) => { state.transport = v; writes.push(v); },
    isProjectTrusted: () => true, getProjectSettings: () => ({ retry: { enabled: true } }),
    getOrCreateDeviceId: () => 'fixture-device', flush: async () => {}, drainErrors: () => [],
  };
  const provider = { id: 'fixture', name: 'Fixture subscription', headers: { Authorization: 'DO_NOT_EXPOSE' },
    auth: { oauth: { name: 'Subscription OAuth', isSubscription: true }, apiKey: { login() {} } } };
  const models = {
    getProviders: () => [provider], getProvider: (id) => id === provider.id ? provider : undefined,
    hasConfiguredAuth: () => true, listCredentials: async () => stored,
    logout: async () => { stored.length = 0; },
    ...overrides,
  };
  const manager = createManagement({ models, settings, ...options });
  return { manager, settings, stored, writes, state };
}
async function until(condition) {
  for (let i = 0; i < 100; i++) { if (condition()) return; await new Promise((resolve) => setImmediate(resolve)); }
  throw new Error('Management condition timed out');
}

test('management catalogs whitelist metadata and validate settings before any write', async () => {
  const { manager, stored, writes, state } = fixture();
  stored.push({ providerId: 'fixture', type: 'oauth', refresh: 'SECRET_TOKEN' });
  const catalog = await manager.catalog();
  assert.equal(catalog.providers[0].subscription, true);
  assert.equal(catalog.providers[0].storedType, 'oauth');
  assert.ok(!JSON.stringify(catalog).includes('SECRET_TOKEN'));
  assert.ok(!JSON.stringify(catalog).includes('DO_NOT_EXPOSE'));
  await assert.rejects(manager.updateSettings({ retryEnabled: false, apiKey: 'secret' }), /INVALID_SETTINGS/);
  await assert.rejects(manager.updateSettings({ transport: 'invalid' }), /INVALID_SETTINGS/);
  assert.deepEqual(writes, []);
  await manager.updateSettings({ hideThinkingBlock: true, transport: 'sse' });
  assert.equal(state.hideThinkingBlock, true);
  assert.equal(manager.snapshot().settings.transport, 'sse');
  assert.deepEqual(manager.snapshot().settings.projectOverrides, ['retryEnabled']);
  await manager.logout('fixture');
  assert.equal(manager.snapshot().providers[0].storedType, null);
  assert.equal(manager.snapshot().providers[0].configured, true, 'ambient auth may remain after logout');
  await manager.dispose();
});

test('OAuth interaction exposes links/code but never credentials or submitted secrets', async () => {
  const { manager, stored } = fixture({ login: async (id, method, interaction, options) => {
    assert.equal(id, 'fixture'); assert.equal(method, 'oauth'); assert.equal(options.getDeviceId(), 'fixture-device');
    interaction.notify({ type: 'auth_url', url: 'javascript:alert(1)' });
    interaction.notify({ type: 'device_code', userCode: 'ABCD-1234', verificationUri: 'https://example.com/device' });
    const answer = await interaction.prompt({ type: 'secret', message: 'Fixture secret' });
    assert.equal(answer, 'USER_SECRET');
    stored.push({ providerId: id, type: method });
    return { type: 'oauth', access: 'ACCESS_SECRET', refresh: 'REFRESH_SECRET' };
  }});
  await manager.catalog();
  const accepted = manager.login('fixture');
  assert.equal(accepted.accepted, true);
  assert.throws(() => manager.login('fixture'), /AUTH_BUSY/);
  await until(() => manager.snapshot().flow.prompt);
  const flow = manager.snapshot().flow;
  await assert.rejects(manager.updateSettings({ hideThinkingBlock: true }), /AUTH_BUSY/);
  assert.equal(flow.events.length, 1);
  assert.equal(flow.events[0].userCode, 'ABCD-1234');
  assert.throws(() => manager.answer({ flowId: flow.id, promptId: 'old', value: 'USER_SECRET' }), /EXPIRED/);
  manager.answer({ flowId: flow.id, promptId: flow.prompt.id, value: 'USER_SECRET' });
  await until(() => !manager.busy);
  assert.equal(manager.snapshot().flow.status, 'succeeded');
  const rendered = JSON.stringify(manager.snapshot());
  for (const secret of ['USER_SECRET', 'ACCESS_SECRET', 'REFRESH_SECRET', 'ABCD-1234']) assert.ok(!rendered.includes(secret));
  assert.throws(() => manager.answer({ flowId: flow.id, promptId: flow.prompt.id, value: 'again' }), /EXPIRED/);
  await manager.dispose();
});

test('OAuth selection, cancellation, per-prompt abort, and errors fail closed', async () => {
  const { manager } = fixture({ login: async (_id, _method, interaction) => {
    const abort = new AbortController();
    const skipped = interaction.prompt({ type: 'manual_code', message: 'callback raced', signal: abort.signal });
    abort.abort();
    await assert.rejects(skipped, /PROMPT_CANCELLED/);
    await interaction.prompt({ type: 'select', message: 'account', options: [{ id: 'one', label: 'One' }] });
    throw new Error('Raw access_token=DO_NOT_LEAK');
  }});
  manager.login('fixture');
  await until(() => manager.snapshot().flow.prompt?.type === 'select');
  const flow = manager.snapshot().flow;
  assert.throws(() => manager.answer({ flowId: flow.id, promptId: flow.prompt.id, value: 'bad' }), /OPTION_INVALID/);
  manager.answer({ flowId: flow.id, promptId: flow.prompt.id, value: 'one' });
  await until(() => !manager.busy);
  assert.equal(manager.snapshot().flow.status, 'failed');
  assert.ok(!JSON.stringify(manager.snapshot()).includes('DO_NOT_LEAK'));
  await manager.dispose();
  const second = fixture({ login: async (_id, _method, interaction) => interaction.prompt({ type: 'secret', message: 'cancel me' }) }).manager;
  second.login('fixture'); await until(() => second.snapshot().flow.prompt);
  second.cancel(second.snapshot().flow.id); await until(() => !second.busy);
  assert.equal(second.snapshot().flow.status, 'cancelled');
  assert.equal(second.snapshot().flow.prompt, null);
  await second.dispose();
});

test('OAuth deadlines/disposal cancel pending prompts and errors remain sanitized', async () => {
  const login = async (_id, _method, interaction) => interaction.prompt({ type: 'manual_code', message: 'Waiting for callback' });
  const timed = fixture({ login }, { timeoutMs: 1 }).manager;
  timed.login('fixture');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(timed.snapshot().flow.status, 'cancelled');
  assert.equal(timed.busy, false);
  await timed.dispose();
  const disposed = fixture({ login }).manager;
  disposed.login('fixture'); await until(() => disposed.snapshot().flow.prompt);
  await disposed.dispose();
  assert.equal(disposed.snapshot().flow.status, 'cancelled');
  assert.equal(disposed.snapshot().flow.prompt, null);
  const broken = fixture({ listCredentials: async () => { throw new Error('ACCESS_TOKEN_PRIVATE'); } }).manager;
  await assert.rejects(broken.catalog(), { message: 'AUTH_STATUS_UNAVAILABLE' });
  await broken.dispose();
});
