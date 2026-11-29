import { mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

// The SDK supplies the console-compatible project directory. This lock is only
// cooperative among Stage hosts; a normal Pi console does not honor it.
export function acquireSessionStore(directory) {
  if (!directory) throw new Error('SESSION_STORE_REQUIRED');
  mkdirSync(directory, { recursive: true });
  const root = realpathSync(directory);
  const lock = join(root, '.stage-owner.json');
  const nonce = randomUUID();
  try { writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce }), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(`STAGE_STORE_IN_USE: ${lock}. Stop the other Stage host; after a crash verify its PID is no longer alive before removing this lock.`);
    throw error;
  }
  let released = false;
  return {
    root,
    assertStored(path) {
      const resolved = realpathSync(path);
      if (dirname(resolved) !== root || !resolved.endsWith('.jsonl')) throw new Error('SESSION_OUTSIDE_STORE');
      return resolved;
    },
    release() {
      if (released) return;
      released = true;
      try { if (JSON.parse(readFileSync(lock, 'utf8')).nonce === nonce) unlinkSync(lock); } catch { /* already removed */ }
    },
  };
}
