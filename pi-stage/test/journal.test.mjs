import assert from "node:assert/strict";
import { test } from "node:test";
import { eventsFromSessionBranch } from "../journal.mjs";

test("session branch becomes one chat/trajectory journal", () => {
  const events = eventsFromSessionBranch([
    {
      type: "message",
      id: "u1",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: "list files", timestamp: 1 },
    },
    {
      type: "message",
      id: "a1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "assistant",
        timestamp: 2,
        content: [
          { type: "thinking", thinking: "I should use ls" },
          { type: "text", text: "Checking the directory." },
          { type: "toolCall", id: "c1", name: "ls", arguments: { path: "." } },
        ],
      },
    },
    {
      type: "message",
      id: "t1",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "ls",
        content: [{ type: "text", text: "pi-stage" }],
        isError: false,
        timestamp: 3,
      },
    },
    {
      type: "compaction",
      id: "k1",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "User asked to list files",
    },
  ]);

  assert.deepEqual(
    events.map((item) => item.type),
    ["user", "assistant", "tool_call", "tool_result", "compact"],
  );
  assert.equal(events[0].id, "entry:u1");
  assert.equal(events[1].detail, "Checking the directory.");
  assert.equal(events[1].thinking, "I should use ls");
  assert.equal(events[2].id, "tool:c1");
  assert.equal(events[3].id, "tool-result:c1");
  assert.equal(events[3].detail, "pi-stage");
});
