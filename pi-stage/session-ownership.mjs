import { mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export function stageSessionDir() { return join(homedir(), '.pi', 'agent', 'stage', 'sessions'); }

// Cooperative, exclusive ownership among Stage hosts. Never steal a lock automatically.
export function acquireSessionStore(directory = stageSessionDir()) {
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
    assertOwned(path) {
      const resolved = realpathSync(path);
      if (dirname(resolved) !== root || !resolved.endsWith('.jsonl')) throw new Error('SESSION_NOT_OWNED_BY_STAGE');
      return resolved;
    },
    release() {
      if (released) return;
      released = true;
      try { if (JSON.parse(readFileSync(lock, 'utf8')).nonce === nonce) unlinkSync(lock); } catch { /* already removed */ }
    },
  };
}
