import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStageLauncher } from '../launcher.mjs';

test('stage launcher opens, deduplicates, and stops child via IPC shutdown', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-launcher-ok-'));
  const fixture = join(dir, 'fake-host.mjs');
  writeFileSync(
    fixture,
    `process.stdout.write('http://127.0.0.1:31499/?token=test123\\n');
process.on('message', (msg) => {
  if (msg && msg.type === 'shutdown') process.exit(0);
});
setInterval(() => {}, 1000);
`,
    'utf8',
  );

  const launcher = createStageLauncher({ hostScript: fixture });
  t.after(async () => {
    await launcher.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  assert.deepEqual(launcher.status(), { running: false, url: null, pid: null, cwd: null });

  const first = await launcher.open({ cwd: dir });
  assert.equal(first.url, 'http://127.0.0.1:31499/?token=test123');
  assert.equal(first.alreadyRunning, false);
  assert.equal(typeof first.pid, 'number');
  assert.equal(launcher.status().running, true);

  const second = await launcher.open({ cwd: dir });
  assert.equal(second.alreadyRunning, true);
  assert.equal(second.pid, first.pid);
  assert.equal(second.url, first.url);

  const stopped = await launcher.stop();
  assert.deepEqual(stopped, { stopped: true });
  assert.deepEqual(launcher.status(), { running: false, url: null, pid: null, cwd: null });

  const secondStop = await launcher.stop();
  assert.deepEqual(secondStop, { stopped: false });
});

test('stage launcher surfaces stderr errors and cleans up when child exits early', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-launcher-fail-'));
  const fixture = join(dir, 'fail-host.mjs');
  writeFileSync(
    fixture,
    `process.stderr.write('STAGE_STORE_IN_USE\\n');
process.exit(1);
`,
    'utf8',
  );

  const launcher = createStageLauncher({ hostScript: fixture });
  t.after(async () => {
    await launcher.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await assert.rejects(() => launcher.open({ cwd: dir }), /STAGE_STORE_IN_USE/);
  assert.equal(launcher.status().running, false);
});
