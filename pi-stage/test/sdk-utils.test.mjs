import assert from "node:assert/strict";
import { test } from "node:test";
import { flattenTree } from "../sdk-utils.mjs";

test("flattenTree keeps depth and skips nodes without an entry id", () => {
  const nodes = flattenTree([
    {
      entry: { id: "root", type: "message", message: { role: "user", content: "hello" } },
      children: [{ entry: { id: "child", parentId: "root", type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }, children: [] }],
    },
    { children: [] },
  ]);
  assert.deepEqual(nodes.map((node) => [node.id, node.depth, node.label]), [
    ["root", 0, "hello"],
    ["child", 1, "ok"],
  ]);
});
