import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOST_COMMANDS, availableCommands, parseHostCommand } from '../commands.mjs';

test('only implemented host commands are advertised; arguments are preserved', () => {
  assert.equal(HOST_COMMANDS.some((c) => ['web', 'quit'].includes(c.name)), false);
  assert.deepEqual(parseHostCommand('/model provider/model/variant', HOST_COMMANDS), { action: 'model', provider: 'provider', modelId: 'model/variant' });
  assert.deepEqual(parseHostCommand('/name My session', HOST_COMMANDS), { action: 'name', name: 'My session' });
  assert.deepEqual(parseHostCommand('/thinking high', HOST_COMMANDS), { action: 'thinking', level: 'high' });
  assert.deepEqual(parseHostCommand('/compact Preserve paths', HOST_COMMANDS), { action: 'compact', text: 'Preserve paths' });
  assert.deepEqual(parseHostCommand('/resume', HOST_COMMANDS), { picker: 'resume' });
  assert.throws(() => parseHostCommand('/new unexpected', HOST_COMMANDS), /NO_ARGUMENTS/);
  assert.deepEqual(parseHostCommand('/settings', HOST_COMMANDS), { picker: 'settings' });
  assert.deepEqual(parseHostCommand('/login', HOST_COMMANDS), { picker: 'accounts' });
  assert.deepEqual(parseHostCommand('/login openai-codex', HOST_COMMANDS), { action: 'login', providerId: 'openai-codex', method: 'oauth' });
  assert.deepEqual(parseHostCommand('/login provider api_key', HOST_COMMANDS), { action: 'login', providerId: 'provider', method: 'api_key' });
  assert.deepEqual(parseHostCommand('/logout provider', HOST_COMMANDS), { action: 'logout', providerId: 'provider' });
  assert.throws(() => parseHostCommand('/logout provider extra', HOST_COMMANDS), /INVALID_AUTH_COMMAND/);
  assert.throws(() => parseHostCommand('/settings unsupported', HOST_COMMANDS), /NO_ARGUMENTS/);
  assert.throws(() => parseHostCommand('/quit', HOST_COMMANDS), /UNSUPPORTED/);
  assert.equal(parseHostCommand('hello', HOST_COMMANDS), null);
});

test('discovered commands, templates and skills are included; stage names win', () => {
  const commands = availableCommands({
    extensionRunner: { getRegisteredCommands: () => [{ invocationName: 'ask', description: 'Ask' }, { invocationName: 'tree' }] },
    promptTemplates: [{ name: 'review' }], resourceLoader: { getSkills: () => ({ skills: [{ name: 'test' }] }) },
  });
  assert.equal(parseHostCommand('/ask hello', commands), null);
  assert.equal(parseHostCommand('/review', commands), null);
  assert.equal(parseHostCommand('/skill:test', commands), null);
  assert.deepEqual(parseHostCommand('/tree', commands), { tree: true });
});
