import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discoverRecentSessions } from "../catalog.mjs";

test("recent session files become listable sessions", () => {
  const root = mkdtempSync(join(tmpdir(), "stage-sessions-"));
  const dir = join(root, "--demo--");
  mkdirSync(dir);
  const file = join(dir, "2026-10-03T00-00-00-000Z_session-two.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", version: 3, id: "session-two", cwd: "C:/demo", timestamp: "2026-10-03T00:00:00.000Z" }),
      JSON.stringify({ type: "model_change", id: "m1", parentId: null, modelId: "test-model" }),
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: "m1",
        timestamp: "2026-10-03T00:00:01.000Z",
        message: { role: "user", content: "second chat", timestamp: 1 },
      }),
    ].join("\n"),
  );

  const found = discoverRecentSessions({ root, now: Date.now() });
  assert.equal(found.length, 1);
  assert.equal(found[0].id, "session-two");
  assert.equal(found[0].model, "test-model");
  assert.equal(found[0].events.at(-1).detail, "second chat");
});
