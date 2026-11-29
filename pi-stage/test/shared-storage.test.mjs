import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createSdkAgent } from '../sdk-agent.mjs';
import { resolvePiCli } from '../sdk-utils.mjs';
import { createHub } from '../hub.mjs';

test('installed SDK: Stage and console use the same default project store and overrides', {
  skip: process.env.STAGE_SDK_TEST !== '1', timeout: 60000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'stage-shared-test-'));
  const saved = Object.fromEntries(['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'].map((key) => [key, process.env[key]]));
  let agent;
  try {
    process.env.PI_CODING_AGENT_DIR = root;
    delete process.env.PI_CODING_AGENT_SESSION_DIR;
    const sdk = await import(pathToFileURL(join(dirname(resolvePiCli()), '..', 'index.js')).href);
    const cwd = root;
    const consoleManager = sdk.SessionManager.create(cwd);
    consoleManager.appendMessage({ role: 'user', content: 'Console-created shared history', timestamp: Date.now() });
    const servicesOptions = { resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true } };
    agent = createSdkAgent({ sdk, cwd, servicesOptions });
    const initial = await agent.start(createHub());
    const panel = await agent.console(initial.id);
    assert.ok(panel.sessions.some((item) => item.path === consoleManager.getSessionFile()));
    // Persist a Stage-created session by appending a fixture entry, not invoking an LLM.
    const seededSdk = { ...sdk, createAgentSessionFromServices: async (options) => {
      const result = await sdk.createAgentSessionFromServices(options);
      result.session.sessionManager.appendMessage({ role: 'user', content: 'Stage-created shared history', timestamp: Date.now() });
      return result;
    }};
    await agent.stop();
    agent = createSdkAgent({ sdk: seededSdk, cwd, servicesOptions });
    const stage = await agent.start(createHub());
    const consoleList = await sdk.SessionManager.list(cwd);
    assert.ok(consoleList.some((item) => item.id === stage.id), 'console lists Stage-written JSONL');
    await agent.stop();
    // The same precedence as Pi: environment beats the settings directory.
    const configuredDir = join(root, 'configured');
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ sessionDir: configuredDir }));
    const envDir = join(root, 'env-store');
    process.env.PI_CODING_AGENT_SESSION_DIR = envDir;
    agent = createSdkAgent({ sdk: seededSdk, cwd, servicesOptions });
    const override = await agent.start(createHub());
    assert.ok((await sdk.SessionManager.list(cwd, envDir)).some((item) => item.id === override.id));
    await agent.stop();
    delete process.env.PI_CODING_AGENT_SESSION_DIR;
    agent = createSdkAgent({ sdk: seededSdk, cwd, servicesOptions });
    const configured = await agent.start(createHub());
    assert.ok((await sdk.SessionManager.list(cwd, configuredDir)).some((item) => item.id === configured.id));
  } finally {
    await agent?.stop();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  }
});
