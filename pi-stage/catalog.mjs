import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { eventsFromSessionBranch } from "./journal.mjs";

const DEFAULT_MAX_AGE_MS = 36 * 60 * 60 * 1000;
const FULL_READ_BYTES = 1_500_000;

function readSessionText(path, size) {
  if (size <= FULL_READ_BYTES) return readFileSync(path, "utf8");
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(8192);
    const tailLen = Math.min(size, 400_000);
    const tail = Buffer.alloc(tailLen);
    readSync(fd, head, 0, head.length, 0);
    readSync(fd, tail, 0, tail.length, Math.max(0, size - tailLen));
    return `${head.toString("utf8")}\n${tail.toString("utf8")}`;
  } finally {
    closeSync(fd);
  }
}

function parseEntries(text) {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      /* a cut tail line is ignored */
    }
  }
  return entries;
}

function currentBranch(entries) {
  const byId = new Map(entries.filter((entry) => entry?.id).map((entry) => [entry.id, entry]));
  const parents = new Set(entries.map((entry) => entry?.parentId).filter(Boolean));
  const leaves = entries.filter((entry) => entry?.id && !parents.has(entry.id));
  let cursor = leaves.at(-1);
  const branch = [];
  const seen = new Set();
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    branch.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return branch.reverse();
}

export function sessionFromFile(path, stat) {
  const entries = parseEntries(readSessionText(path, stat.size));
  const header = entries.find((entry) => entry?.type === "session");
  if (!header?.id) return null;
  const model = [...entries].reverse().find((entry) => entry?.type === "model_change")?.modelId;
  return {
    id: header.id,
    path,
    name: header.name || null,
    cwd: header.cwd || "",
    model: model || "",
    events: eventsFromSessionBranch(currentBranch(entries)),
    mtime: stat.mtimeMs,
    size: stat.size,
  };
}

export function discoverRecentSessions(options = {}) {
  const root = options.root ?? join(homedir(), ".pi", "agent", "sessions");
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options.now ?? Date.now();
  const found = [];
  let dirs = [];
  try {
    dirs = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return found;
  }
  for (const dir of dirs) {
    let files = [];
    try {
      files = readdirSync(join(root, dir.name)).filter((name) => name.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const name of files) {
      const path = join(root, dir.name, name);
      let stat;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      if (now - stat.mtimeMs > maxAgeMs) continue;
      try {
        const session = sessionFromFile(path, stat);
        if (session) found.push(session);
      } catch {
        /* unreadable session stays out of the list */
      }
    }
  }
  return found;
}
