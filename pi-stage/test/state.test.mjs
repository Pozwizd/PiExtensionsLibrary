import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_EVENTS, StageState, clip } from "../state.mjs";

test("clip truncates long event details", () => {
  assert.equal(clip("short"), "short");
  assert.equal(clip("x".repeat(5000)).length, 2000);
  assert.match(clip({ secret: "value" }), /secret/);
});

test("upsert replaces a streaming assistant event by id", () => {
  const state = new StageState();
  state.upsert({ id: "assistant:1", type: "assistant", detail: "Hel", streaming: true, maxDetailChars: 1000 });
  state.upsert({ id: "assistant:1", type: "assistant", detail: "Hello from Stage", streaming: false, maxDetailChars: 1000 });
  assert.equal(state.events.length, 1);
  assert.equal(state.events[0].detail, "Hello from Stage");
  assert.equal(state.events[0].streaming, false);
});

test("stage state keeps a bounded event window", () => {
  const state = new StageState();
  for (let i = 0; i < MAX_EVENTS + 25; i++) state.push({ type: "turn_start", title: String(i) });
  assert.equal(state.events.length, MAX_EVENTS);
  assert.equal(state.events[0].title, "25");
  assert.equal(state.events.at(-1).title, String(MAX_EVENTS + 24));
});
