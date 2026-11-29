import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
test('global CLI supports help/version from another cwd and rejects unknown args', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'stage-cli-test-'));
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 10000 });
  try {
    const help = run(['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /current working directory/);
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.bin['pi-stage'], './pi-stage/cli.mjs');
    assert.ok(readFileSync(cli, 'utf8').startsWith('#!/usr/bin/env node\n'));
    const version = run(['--version']);
    assert.equal(version.status, 0, version.stderr);
    assert.ok(version.stdout.includes(pkg.version));
    const unknown = run(['--mode', 'web']);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /Unsupported arguments/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
