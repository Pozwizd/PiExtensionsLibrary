import assert from "node:assert/strict";
import { createServer } from "node:net";
import { once } from "node:events";
import { test } from "node:test";
import { createAccessToken, resolvePublicPath, startStageServer } from "../server.mjs";
import { stageState } from "../state.mjs";

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  server.close();
  await once(server, "close");
  return port;
}

test("stage server requires a token and rejects path traversal", async (t) => {
  const port = await freePort();
  const token = createAccessToken();
  const prompts = [];
  stageState.reset();
  const server = await startStageServer({
    port,
    token,
    onPrompt: async (text) => {
      prompts.push(text);
    },
  });
  t.after(() => server.close());

  const unauthorized = await fetch(`http://127.0.0.1:${port}/state`);
  assert.equal(unauthorized.status, 401);

  const headers = { authorization: `Bearer ${token}` };
  const state = await fetch(`http://127.0.0.1:${port}/state`, { headers });
  assert.equal(state.status, 200);

  assert.equal(resolvePublicPath("/../../package.json"), null);
  assert.equal(resolvePublicPath("/..\\..\\package.json"), null);

  const posted = await fetch(`http://127.0.0.1:${port}/prompt`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ text: "hello from cockpit" }),
  });
  assert.equal(posted.status, 200);
  assert.deepEqual(prompts, ["hello from cockpit"]);
  assert.equal(stageState.events.at(-1).type, "user");
});
