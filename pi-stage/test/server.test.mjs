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
  server.hub.upsert({ id: 'sensitive.js', events: [{ id: 'private', detail: 'Private transcript' }] });
  assert.equal((await fetch(`http://127.0.0.1:${port}/sessions/sensitive.js`)).status, 401);

  const headers = { authorization: `Bearer ${token}` };
  const state = await fetch(`http://127.0.0.1:${port}/state`, { headers });
  assert.equal(state.status, 200);

  const pathAuthed = await fetch(`http://127.0.0.1:${port}/t/${token}/state`);
  assert.equal(pathAuthed.status, 200);

  assert.equal(resolvePublicPath("/../../package.json"), null);
  assert.equal(resolvePublicPath("/..\\..\\package.json"), null);

  const posted = await fetch(`http://127.0.0.1:${port}/prompt`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ text: "hello from cockpit" }),
  });
  assert.equal(posted.status, 200);
  assert.deepEqual(prompts, ["hello from cockpit"]);
});

test("stage hub lists every registered session and routes a prompt to it", async (t) => {
  const port = await freePort();
  const token = createAccessToken();
  const server = await startStageServer({ port, token });
  t.after(() => server.close());
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  for (const id of ["alpha", "beta"]) {
    const hello = await fetch(`http://127.0.0.1:${port}/sessions/hello`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id, cwd: id, model: "m", running: true, events: [{ id: `${id}-1`, type: "user", detail: id }] }),
    });
    assert.equal(hello.status, 200);
  }

  const listed = await fetch(`http://127.0.0.1:${port}/sessions`, { headers });
  const body = await listed.json();
  assert.deepEqual(body.sessions.map((item) => item.id).sort(), ["alpha", "beta"]);

  const waiting = fetch(`http://127.0.0.1:${port}/sessions/beta/inbox`, { headers });
  const posted = await fetch(`http://127.0.0.1:${port}/sessions/beta/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "ping beta" }),
  });
  assert.equal(posted.status, 200);
  const inbox = await waiting.then((response) => response.json());
  assert.deepEqual(inbox.prompts, ["ping beta"]);

  const offline = await fetch(`http://127.0.0.1:${port}/sessions/missing/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "nope" }),
  });
  assert.equal(offline.status, 409);
});

test("rpc host sessions bypass the console inbox", async (t) => {
  const port = await freePort();
  const token = createAccessToken();
  const prompts = [];
  const server = await startStageServer({
    port,
    token,
    mode: "rpc",
    agents: {
      owns: (id) => id === "hosted",
      prompt: async (_id, text) => {
        prompts.push(text);
      },
      abort: async () => {},
      tree: async () => ({ leafId: "leaf", nodes: [{ id: "leaf", depth: 0, label: "root" }] }),
    },
  });
  t.after(() => server.close());
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  const health = await fetch(`http://127.0.0.1:${port}/health`, { headers });
  assert.equal((await health.json()).mode, "rpc");

  const posted = await fetch(`http://127.0.0.1:${port}/sessions/hosted/prompt`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "from web" }),
  });
  assert.equal(posted.status, 200);
  assert.deepEqual(prompts, ["from web"]);

  const tree = await fetch(`http://127.0.0.1:${port}/sessions/hosted/tree`, { headers });
  assert.equal(tree.status, 200);
  assert.equal((await tree.json()).leafId, "leaf");

  const denied = await fetch(`http://127.0.0.1:${port}/sessions/other/tree`, { headers });
  assert.equal(denied.status, 409);
});

test("host control routes model and tree navigation to the agent", async (t) => {
  const port = await freePort();
  const token = createAccessToken();
  const actions = [];
  const server = await startStageServer({
    port,
    token,
    mode: "sdk",
    agents: {
      owns: (id) => id === "hosted",
      control: async (_id, body) => {
        actions.push(body);
        return { ok: true, id: "hosted" };
      },
      console: async () => ({ models: [{ provider: "openai", id: "gpt" }], levels: ["off"] }),
    },
  });
  t.after(() => server.close());
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const posted = await fetch(`http://127.0.0.1:${port}/sessions/hosted/control`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "navigate", entryId: "leaf" }),
  });
  assert.equal(posted.status, 200);
  assert.deepEqual(actions, [{ action: "navigate", entryId: "leaf" }]);
  const panel = await fetch(`http://127.0.0.1:${port}/sessions/hosted/console`, { headers });
  assert.equal(panel.status, 200);
});

test('host rejects console publishers and contains asynchronous agent failures', async (t) => {
  const port = await freePort(); const token = createAccessToken();
  let answer;
  const server = await startStageServer({ port, token, agents: {
    owns: (id) => id === 'owned',
    prompt: async () => { throw new Error('PROMPT_FAILED'); },
    console: async () => { throw new Error('MODEL_LIST_FAILED'); },
    answer: async (_id, body) => { answer = body; return { ok: true }; },
  }});
  t.after(() => server.close());
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const base = `http://127.0.0.1:${port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post('/sessions/hello', { id: 'injected' })).status, 410);
  assert.equal((await post('/prompt', { text: 'wrong route' })).status, 410);
  const failed = await post('/sessions/owned/prompt', { text: 'hello' });
  assert.equal(failed.status, 400); assert.equal((await failed.json()).error, 'PROMPT_FAILED');
  assert.equal((await fetch(base + '/sessions/owned/console', { headers })).status, 400);
  assert.equal((await post('/sessions/stale/ui-response', { id: 'dialog', confirmed: true })).status, 409);
  assert.equal(answer, undefined);
  assert.equal((await post('/sessions/owned/ui-response', { id: 'dialog', confirmed: false })).status, 200);
  assert.equal(answer.confirmed, false);
  assert.equal((await fetch(base + '/health', { headers })).status, 200);
});

test('management API requires auth/current session and never requests model discovery', async (t) => {
  const port = await freePort();
  const token = createAccessToken();
  let calls = 0;
  const server = await startStageServer({ port, token, agents: {
    owns: (id) => id === 'owned',
    preferences: async () => { calls++; return { providers: [{ id: 'fixture', oauth: true }], flow: null }; },
    console: async () => { throw new Error('Model discovery unavailable'); },
  }});
  t.after(() => server.close());
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(base + '/sessions/owned/management')).status, 401);
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await fetch(base + '/sessions/stale/management', { headers })).status, 409);
  const response = await fetch(base + '/sessions/owned/management', { headers });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).providers, [{ id: 'fixture', oauth: true }]);
  assert.equal(calls, 1);
  const unknown = await fetch(base + '/sessions/owned/unknown-api', { headers });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error, 'UNKNOWN_SESSION_ROUTE');
});

test('sdk mode skips catalog polling timer and accepts Authorization Bearer header', async (t) => {
  const port = await freePort();
  const token = createAccessToken();
  const originalSetInterval = globalThis.setInterval;
  let intervalCalls = 0;
  globalThis.setInterval = (...args) => {
    intervalCalls += 1;
    return originalSetInterval(...args);
  };
  t.after(() => {
    globalThis.setInterval = originalSetInterval;
  });

  const server = await startStageServer({
    port,
    token,
    mode: 'sdk',
    agents: {
      owns: (id) => id === 'sdk-1',
    },
  });
  t.after(() => server.close());
  assert.equal(intervalCalls, 0);

  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/health`)).status, 401);
  assert.equal((await fetch(`${base}/sessions`)).status, 401);
  const headers = { authorization: `Bearer ${token}` };
  const health = await fetch(`${base}/health`, { headers });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, mode: 'sdk' });
  const sessions = await fetch(`${base}/sessions`, { headers });
  assert.equal(sessions.status, 200);
  assert.deepEqual(await sessions.json(), { sessions: [] });
});
