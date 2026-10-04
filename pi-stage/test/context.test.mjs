import assert from "node:assert/strict";
import { test } from "node:test";
import { buildContext, contextOccupancy, estimateSystemPrompt, estimateTools } from "../context.mjs";

test("occupancy uses the provider figure and hides until both sides exist", () => {
  assert.equal(contextOccupancy({ tokens: 4500 }), null);
  assert.equal(contextOccupancy({ contextWindow: 10000 }), null);
  assert.deepEqual(contextOccupancy({ tokens: 4500, contextWindow: 10000 }), {
    percent: 45,
    usedTokens: 4500,
    contextWindow: 10000,
  });
  assert.equal(contextOccupancy({ projectedTokens: 120, pressureTokens: 80, contextWindow: 100 }).usedTokens, 120);
});

test("breakdown prices system, tool schemas, and messages separately", () => {
  const context = buildContext({
    systemPrompt: "a".repeat(40),
    tools: [{ name: "ls", description: "list", parameters: { type: "object" } }],
    branch: [
      { type: "message", message: { role: "user", content: "b".repeat(40) } },
      { type: "compaction", summary: "kept" },
    ],
    usage: { tokens: 90, contextWindow: 100 },
  });
  assert.equal(context.breakdown.systemTokens, estimateSystemPrompt("a".repeat(40)));
  assert.equal(context.breakdown.toolsTokens, estimateTools([{ name: "ls", description: "list", parameters: { type: "object" } }]));
  assert.equal(context.breakdown.messageTokens, 10 + 4 + 1 + 4);
  assert.equal(context.occupancy.percent, 90);
  assert.notEqual(
    context.breakdown.systemTokens + context.breakdown.toolsTokens + context.breakdown.messageTokens,
    context.occupancy.usedTokens,
  );
});
