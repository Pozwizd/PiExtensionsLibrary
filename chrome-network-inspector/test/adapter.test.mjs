import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const requireFromBridge = createRequire(new URL("../bridge/package.json", import.meta.url));
const WebSocket = requireFromBridge("ws");

import {
  actionableBridgeError,
  BridgeError,
  createBridgeClient,
} from "../adapter/bridge-client.ts";
import { createBridgeProcessManager } from "../adapter/bridge-process.ts";
import { createFormatters, utf8Prefix } from "../adapter/formatters.ts";
import { CONTEXT_ENTRY_TYPE } from "../adapter/session-context.ts";
import { createBrowserExtension } from "../adapter/tools/index.ts";
import { createBridgeServer } from "../bridge/app.mjs";
import {
  BRIDGE_PROTOCOL_VERSION,
  CAPABILITIES,
} from "../extension/protocol/constants.js";

const TOKEN = "adapter-test-token-".padEnd(64, "x");
const EXTENSION_ID = "b".repeat(32);
const ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const BROWSER_A = "aaaa1111-1111-4111-8111-111111111111:regular";
const BROWSER_B = "bbbb2222-2222-4222-8222-222222222222:incognito";
const SILENT_LOGGER = { log() {}, warn() {}, error() {} };

const TypeStub = {
  Object: (properties, options = {}) => ({ type: "object", properties, ...options }),
  Optional: (schema) => ({ optional: true, schema }),
  String: (options = {}) => ({ type: "string", ...options }),
  Integer: (options = {}) => ({ type: "integer", ...options }),
  Boolean: (options = {}) => ({ type: "boolean", ...options }),
  Literal: (value, options = {}) => ({ const: value, ...options }),
  Union: (schemas, options = {}) => ({ anyOf: schemas, ...options }),
  Array: (items, options = {}) => ({ type: "array", items, ...options }),
};

function stubTruncateHead(text, { maxLines = 2000, maxBytes = 48 * 1024 } = {}) {
  const lines = text.split("\n");
  const firstLineBytes = Buffer.byteLength(lines[0] || "", "utf8");
  if (firstLineBytes > maxBytes) {
    return {
      content: "",
      truncated: true,
      truncatedBy: "bytes",
      outputLines: 0,
      outputBytes: 0,
      firstLineExceedsLimit: true,
    };
  }

  const kept = [];
  let bytes = 0;
  let truncated = false;
  let truncatedBy = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (i >= maxLines) {
      truncated = true;
      truncatedBy = "lines";
      break;
    }
    const line = lines[i];
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      truncated = true;
      truncatedBy = "bytes";
      break;
    }
    kept.push(line);
    bytes += lineBytes;
  }

  const content = kept.join("\n");
  return {
    content,
    truncated,
    truncatedBy,
    outputLines: kept.length,
    outputBytes: Buffer.byteLength(content, "utf8"),
    firstLineExceedsLimit: false,
  };
}

function stubFormatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  return `${(bytes / 1024).toFixed(1)}KB`;
}

function waitForWsMessage(socket, type, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`WebSocket message timeout: ${type}`));
    }, timeoutMs);
    const onMessage = (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type !== type) return;
      cleanup();
      resolve(msg);
    };
    const onClose = (code, reason) => {
      cleanup();
      reject(new Error(`WebSocket closed before ${type}: ${code} ${String(reason)}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    socket.on("message", onMessage);
    socket.on("close", onClose);
  });
}

async function startInProcessBridge(t, overrides = {}) {
  const bridge = createBridgeServer({
    wsPort: 0,
    httpPort: 0,
    token: TOKEN,
    expectedExtensionOrigin: ORIGIN,
    extensionConnectTimeoutMs: 500,
    requestTimeoutMs: 2_000,
    logger: SILENT_LOGGER,
    ...overrides,
  });
  await bridge.start();
  t.after(async () => {
    await bridge.close();
  });
  return bridge;
}

async function connectMockBrowser(
  t,
  wsPort,
  {
    browserId = BROWSER_A,
    label = "Chrome Work",
    product = "Chrome",
    context = "regular",
    accessMode = "tab-control",
    capabilities = [...CAPABILITIES],
    originPolicySummary = { mode: "denylist", protectedCount: 2, allowedCount: 0 },
    onRequest,
  } = {},
) {
  const socket = new WebSocket(`ws://127.0.0.1:${wsPort}/extension`, {
    headers: { origin: ORIGIN },
  });
  t.after(() => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
  });

  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  const authOkPromise = waitForWsMessage(socket, "AUTH_OK");
  socket.send(
    JSON.stringify({
      type: "AUTH",
      token: TOKEN,
      extensionId: EXTENSION_ID,
      version: "1.4.0",
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      browser: { browserId, label, product, context },
      accessMode,
      enabled: accessMode !== "off",
      capabilities,
      originPolicySummary,
    }),
  );
  await authOkPromise;

  const received = [];
  socket.on("message", async (raw) => {
    const message = JSON.parse(String(raw));
    if (!message.id || message.type === "PING" || message.type === "PONG" || message.type === "GET_STATE") {
      return;
    }
    received.push(message);
    try {
      const response = onRequest ? await onRequest(message) : { ok: true };
      socket.send(
        JSON.stringify({
          type: "RESPONSE",
          id: message.id,
          ...response,
        }),
      );
    } catch (error) {
      socket.send(
        JSON.stringify({
          type: "RESPONSE",
          id: message.id,
          ok: false,
          error: error?.message || "INTERNAL_ERROR",
          errorCode: error?.errorCode,
          details: error?.details,
        }),
      );
    }
  });

  return { socket, received };
}

function createMockPiHarness({ bridgeUrl, token = TOKEN, bridgeTokenFile, requestTimeoutMs = 2_000 } = {}) {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const entries = [];

  const pi = {
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
  };

  const handle = createBrowserExtension(pi, {
    Type: TypeStub,
    truncateHead: stubTruncateHead,
    formatSize: stubFormatSize,
    bridgeUrl,
    bridgeToken: token,
    bridgeTokenFile,
    bridgeAutoStart: false,
    requestTimeoutMs,
    ensureBridgeRunning: async () => {},
  });

  async function emit(event, payload, ctx) {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, ctx);
    }
  }

  async function runTool(name, params, ctx, signal) {
    const tool = tools.get(name);
    assert.ok(tool, `Expected tool ${name} to be registered`);
    return tool.execute(`call-${name}`, params, signal, undefined, ctx);
  }

  async function runCommand(name, args, ctx) {
    const cmd = commands.get(name);
    assert.ok(cmd, `Expected command ${name} to be registered`);
    return cmd.handler(args, ctx);
  }

  return { pi, handle, tools, commands, entries, emit, runTool, runCommand };
}

function createMockContext({
  hasUI = true,
  mode = "rpc",
  sessionId = "sess-123",
  branch = [],
  selectResponses = [],
  confirmResponses = [],
} = {}) {
  const selectCalls = [];
  const confirmCalls = [];
  const notifications = [];
  const statuses = [];
  let selectIdx = 0;
  let confirmIdx = 0;

  return {
    hasUI,
    mode,
    selectCalls,
    confirmCalls,
    notifications,
    statuses,
    ui: {
      async select(title, options) {
        selectCalls.push({ title, options });
        const next = selectResponses[selectIdx++];
        return typeof next === "function" ? next(options, title) : next;
      },
      async confirm(title, message) {
        confirmCalls.push({ title, message });
        const next = confirmResponses[confirmIdx++];
        return typeof next === "function" ? next(title, message) : Boolean(next);
      },
      notify(message, level = "info") {
        notifications.push({ message, level });
      },
      setStatus(key, text) {
        statuses.push({ key, text });
      },
      theme: {
        fg(color, text) {
          return `[${color}]${text}`;
        },
      },
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branch,
    },
  };
}

test("BridgeError semantic error parsing and actionableBridgeError guidance", () => {
  const cases = [
    ["ACCESS_DISABLED", /accessMode=off|read-only|tab-control/i],
    ["CONTROL_MODE_REQUIRED", /tab-control/i],
    ["ORIGIN_BLOCKED", /Protected Origins|Allowlist/i],
    ["SCHEME_BLOCKED", /scheme|http:\/\/|https:\/\//i],
    ["TAB_LOCKED_BY_OTHER_SESSION", /locked by another Pi session/i],
    ["TAB_CLOSE_PROTECTED", /force: true|confirmation/i],
    ["EXPLICIT_TAB_ID_REQUIRED", /explicit tabId|list_browser_tabs/i],
    ["BROWSER_SELECTION_REQUIRED", /\/browser|select_browser_context/i],
    ["BROWSER_UPDATE_REQUIRED", /protocol version|Reload/i],
    ["EXTENSION_NOT_CONNECTED", /reconnect|popup/i],
    ["SNAPSHOT_EXPIRED", /snapshot expired/i],
    ["ACTION_RATE_LIMITED", /rate|Too many/i],
    ["AGENT_TAB_QUOTA_EXCEEDED", /quota|maximum/i],
    ["PAGE_LOAD_TIMEOUT", /timeoutMs|waitForLoad/i],
    ["TAB_DISCARDED", /discarded[\s\S]*manage_browser_tab/i],
    ["FULL_CONTROL_MODE_REQUIRED", /Full Control|Полный/i],
    ["ELEMENT_NOT_FOUND", /get_browser_tab_text/i],
    ["ELEMENT_NOT_INTERACTABLE", /hidden|disabled|read-only/i],
    ["STALE_ELEMENT_REF", /get_browser_tab_text/i],
    ["SENSITIVE_FIELD_BLOCKED", /allowSensitive/i],
    ["WAIT_CONDITION_TIMEOUT", /timeoutMs/i],
    ["NOT_FOUND", /bridge process may still be running/i],
    ["SCREENSHOT_READBACK_FAILED", /focusWindow|unminimize/i],
    ["SCREENSHOT_CAPTURE_FAILED", /visible and focused/i],
  ];

  for (const [code, pattern] of cases) {
    const err = new BridgeError({ errorCode: code, httpStatus: 403 });
    assert.equal(err.errorCode, code);
    assert.equal(err.httpStatus, 403);
    assert.match(err.actionableMessage, pattern, `Expected actionable message for ${code}`);
    assert.equal(actionableBridgeError(err), err.actionableMessage);
    assert.match(actionableBridgeError(code), pattern);
  }

  const originErr = new BridgeError({
    errorCode: "ORIGIN_BLOCKED",
    httpStatus: 403,
    details: { origin: "https://mail.google.com" },
  });
  assert.match(originErr.actionableMessage, /mail\.google\.com/);

  const lockErr = new BridgeError({
    errorCode: "TAB_LOCKED_BY_OTHER_SESSION",
    httpStatus: 409,
    details: { ownerClientId: "999:other-sess", expiresAt: "2026-11-22T15:00:00Z" },
  });
  assert.match(lockErr.actionableMessage, /999:other-sess/);
  assert.match(lockErr.actionableMessage, /2026-11-22T15:00:00Z/);
});

test("bridge-process manages token generation/validation and protocol version probing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-proc-"));
  let mockServer;
  let staleBridge;
  let startedReplacementPort = null;

  t.after(async () => {
    if (startedReplacementPort) {
      try {
        const res = await fetch(`http://127.0.0.1:${startedReplacementPort}/admin/shutdown`, {
          method: "POST",
        });
        await res.text().catch(() => {});
      } catch {
        // Replacement server already stopped.
      }
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try {
          const probe = await fetch(`http://127.0.0.1:${startedReplacementPort}/status`);
          await probe.text().catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 40));
        } catch {
          break;
        }
      }
    }

    if (staleBridge) {
      await new Promise((resolve) => {
        staleBridge.closeAllConnections?.();
        staleBridge.close(() => resolve());
      });
    }
    if (mockServer) {
      await new Promise((resolve) => {
        mockServer.closeAllConnections?.();
        mockServer.close(() => resolve());
      });
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const tokenFile = join(dir, "bridge-token");
  const manager = createBridgeProcessManager({
    bridgeUrl: "http://127.0.0.1:1",
    bridgeToken: "",
    bridgeTokenFile: tokenFile,
    bridgeAutoStart: false,
  });

  const token = await manager.getBridgeToken();
  assert.equal(token.length, 64);
  const persisted = (await readFile(tokenFile, "utf8")).trim();
  assert.equal(persisted, token);

  const info = manager.getBridgeRuntimeInfo();
  assert.equal(info.bridgeProtocolVersion, BRIDGE_PROTOCOL_VERSION);
  assert.equal(info.pairingTokenFile, tokenFile);
  assert.equal(info.autoStart, false);

  const badTokenManager = createBridgeProcessManager({
    bridgeToken: "too-short",
    bridgeAutoStart: false,
  });
  await assert.rejects(() => badTokenManager.getBridgeToken(), /between 32 and 512/);

  // Mock HTTP server returning wrong protocol version -> BRIDGE_UPDATE_REQUIRED
  let statusCode = 200;
  let statusPayload = { ok: true, bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION - 1 };
  mockServer = createServer((req, res) => {
    res.writeHead(statusCode, { "content-type": "application/json" });
    res.end(JSON.stringify(statusPayload));
  });
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));

  const addr = mockServer.address();
  const probeManager = createBridgeProcessManager({
    bridgeUrl: `http://127.0.0.1:${addr.port}`,
    bridgeToken: TOKEN,
    bridgeAutoStart: false,
  });

  await assert.rejects(() => probeManager.probeBridgeStatus(), /BRIDGE_UPDATE_REQUIRED/);

  statusCode = 401;
  await assert.rejects(() => probeManager.probeBridgeStatus(), /BRIDGE_AUTH_FAILED/);

  statusCode = 200;
  statusPayload = { ok: true, bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION, connected: true };
  await assert.rejects(() => probeManager.probeBridgeStatus(), /BRIDGE_UPDATE_REQUIRED/);

  statusPayload = {
    ok: true,
    bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION,
    bridgeCapabilities: [...CAPABILITIES],
    connected: true,
  };
  const okStatus = await probeManager.probeBridgeStatus();
  assert.equal(okStatus?.bridgeProtocolVersion, BRIDGE_PROTOCOL_VERSION);

  // Stale bridge without /admin/shutdown fails clearly instead of spawning onto occupied port
  let shutdownStatusCode = 404;
  staleBridge = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/admin/shutdown") {
      if (shutdownStatusCode === 200) {
        res.once("finish", () => {
          setImmediate(() => {
            staleBridge.closeAllConnections?.();
            staleBridge.close();
          });
        });
      }
      res.writeHead(shutdownStatusCode, { "content-type": "application/json" });
      res.end(JSON.stringify(shutdownStatusCode === 200 ? { ok: true } : { ok: false, errorCode: "NOT_FOUND" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION, connected: true }));
  });
  await new Promise((resolve) => staleBridge.listen(0, "127.0.0.1", resolve));
  const stalePort = staleBridge.address().port;

  const replacementScript = join(dir, "mock-new-bridge.mjs");
  await writeFile(
    replacementScript,
    [
      "import { createServer } from 'node:http';",
      `const caps = ${JSON.stringify([...CAPABILITIES])};`,
      "const s = createServer((req, res) => {",
      "  if (req.method === 'POST' && req.url === '/admin/shutdown') {",
      "    res.once('finish', () => { setImmediate(() => { s.closeAllConnections?.(); s.close(() => process.exit(0)); }); });",
      "    res.writeHead(200, { 'content-type': 'application/json' });",
      "    res.end('{\"ok\":true}');",
      "    return;",
      "  }",
      "  res.writeHead(200, { 'content-type': 'application/json' });",
      `  res.end(JSON.stringify({ ok: true, bridgeProtocolVersion: ${BRIDGE_PROTOCOL_VERSION}, bridgeCapabilities: caps, connected: true }));`,
      "});",
      `s.listen(${stalePort}, '127.0.0.1');`,
      "setTimeout(() => process.exit(0), 15000).unref();",
    ].join("\n"),
    "utf8",
  );

  const autoRestartManager = createBridgeProcessManager({
    bridgeUrl: `http://127.0.0.1:${stalePort}`,
    bridgeToken: TOKEN,
    bridgeAutoStart: true,
    serverPath: replacementScript,
  });
  await assert.rejects(() => autoRestartManager.ensureBridgeRunning(), /BRIDGE_UPDATE_REQUIRED/);

  shutdownStatusCode = 200;
  startedReplacementPort = stalePort;
  await autoRestartManager.ensureBridgeRunning();
  const restartedStatus = await autoRestartManager.probeBridgeStatus();
  assert.deepEqual(restartedStatus?.bridgeCapabilities, [...CAPABILITIES]);
});

test("bridge-client forwards auth, clientId, JSON body, browserId and parses semantic errors", async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyRaw = Buffer.concat(chunks).toString("utf8");
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: bodyRaw ? JSON.parse(bodyRaw) : undefined,
    });

    if (req.url?.startsWith("/fail-origin")) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error: "Origin blocked",
          errorCode: "ORIGIN_BLOCKED",
          details: { origin: "https://bank.example.com" },
        }),
      );
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, echo: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  const client = createBridgeClient({
    bridgeUrl: `http://127.0.0.1:${port}`,
    getBridgeToken: async () => TOKEN,
    ensureBridgeRunning: async () => {},
    requestTimeoutMs: 2_000,
  });

  await client.callBridge("/tabs", undefined, {
    browserId: BROWSER_A,
    clientId: "123:abc",
  });
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].url, `/tabs?browserId=${encodeURIComponent(BROWSER_A)}`);
  assert.equal(requests[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(requests[0].headers["x-pi-client-id"], "123:abc");

  await client.callBridge("/tabs/open", undefined, {
    method: "POST",
    body: { url: "https://example.com" },
    browserId: BROWSER_A,
    clientId: "123:abc",
  });
  assert.equal(requests[1].method, "POST");
  assert.equal(requests[1].url, "/tabs/open");
  assert.equal(requests[1].headers["content-type"], "application/json");
  assert.deepEqual(requests[1].body, {
    url: "https://example.com",
    browserId: BROWSER_A,
  });

  await assert.rejects(
    () => client.callBridge("/fail-origin", undefined, { clientId: "123:abc" }),
    (err) => {
      assert.ok(err instanceof BridgeError);
      assert.equal(err.errorCode, "ORIGIN_BLOCKED");
      assert.equal(err.httpStatus, 403);
      assert.equal(err.details?.origin, "https://bank.example.com");
      assert.match(err.actionableMessage, /bank\.example\.com/);
      return true;
    },
  );
});

test("formatters handle UTF-8 truncation, tab locks/readability, and window list formatting", () => {
  const emoji = "🔥🚀✅";
  assert.equal(utf8Prefix(emoji, 5), "🔥");

  const formatters = createFormatters({
    truncateHead: stubTruncateHead,
    formatSize: stubFormatSize,
  });

  const tabResult = formatters.formatTabList(
    {
      browserId: BROWSER_A,
      tabs: [
        {
          tabId: 10,
          windowId: 1,
          active: true,
          readable: true,
          title: "Agent Workspace",
          url: "https://example.com/work",
          lock: { locked: true, ownedByCurrentClient: true, createdByAgent: true },
        },
        {
          tabId: 11,
          windowId: 1,
          active: false,
          pinned: true,
          readable: false,
          title: "Chrome Settings",
          url: "chrome://settings",
          lock: { locked: true, ownedByCurrentClient: false, ownerClientId: "99:other" },
        },
      ],
    },
    { browserId: BROWSER_A, browserLabel: "Chrome Work", accessMode: "tab-control" },
  );

  assert.equal(tabResult.tabCount, 2);
  assert.match(tabResult.text, /\[owned · agent-tab\]/);
  assert.match(tabResult.text, /\[locked by 99:other\]/);
  assert.match(tabResult.text, /unreadable/);
  assert.match(tabResult.text, /readable/);

  const winResult = formatters.formatWindowList(
    {
      browserId: BROWSER_A,
      windows: [
        {
          windowId: 7,
          type: "normal",
          state: "maximized",
          focused: true,
          incognito: false,
          tabs: [
            { tabId: 10, active: true, title: "Docs", url: "https://docs.example.com" },
          ],
        },
      ],
    },
    { browserId: BROWSER_A, browserLabel: "Chrome Work" },
  );
  assert.equal(winResult.windowCount, 1);
  assert.match(winResult.text, /windowId=7 type=normal state=maximized focused tabs=1/);
  assert.match(winResult.text, /tabId=10 active/);
});

test("/browser works interactively in pi-stage mode='rpc' with hasUI=true and shows accessMode", async (t) => {
  const bridge = await startInProcessBridge(t);

  await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    label: "Chrome Work",
    accessMode: "tab-control",
    onRequest: (msg) => {
      if (msg.type === "GET_TABS") {
        return {
          ok: true,
          browserId: BROWSER_A,
          tabs: [
            {
              tabId: 42,
              windowId: 1,
              active: true,
              title: "Dashboard",
              url: "https://app.example.com",
              lock: { locked: true, ownedByCurrentClient: true, createdByAgent: false },
            },
          ],
        };
      }
      return { ok: true };
    },
  });

  await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_B,
    label: "Edge Personal",
    product: "Edge",
    context: "incognito",
    accessMode: "read-only",
  });

  const harness = createMockPiHarness({
    bridgeUrl: `http://127.0.0.1:${bridge.httpPort}`,
  });

  // In pi-stage, ctx.mode === "rpc" and ctx.hasUI === true
  const rpcCtx = createMockContext({
    hasUI: true,
    mode: "rpc",
    sessionId: "rpc-stage-1",
    selectResponses: [
      (options) => options.find((opt) => opt.includes("Chrome Work")),
      (options) => options.find((opt) => opt.includes("Dashboard")),
    ],
  });

  await harness.emit("session_start", {}, rpcCtx);
  await harness.runCommand("browser", "", rpcCtx);

  assert.equal(rpcCtx.selectCalls.length, 2);
  assert.ok(rpcCtx.selectCalls[0].options.some((opt) => opt.includes("Chrome Work [tab-control]")));
  assert.ok(rpcCtx.selectCalls[0].options.some((opt) => opt.includes("Edge Personal [read-only]")));
  assert.ok(rpcCtx.selectCalls[1].options.some((opt) => opt.includes("[owned]")));

  const selected = harness.handle.session.getSelectedContext();
  assert.equal(selected?.browserId, BROWSER_A);
  assert.equal(selected?.accessMode, "tab-control");
  assert.equal(selected?.tabId, 42);

  // Verify persistence entry and footer status including accessMode
  assert.equal(harness.entries.length, 1);
  assert.equal(harness.entries[0].customType, CONTEXT_ENTRY_TYPE);
  const lastStatus = rpcCtx.statuses.at(-1);
  assert.equal(lastStatus?.key, "chrome-browser");
  assert.match(lastStatus?.text || "", /Chrome Work \[tab-control\] › Dashboard/);

  // Verify no-UI context gets BROWSER_SELECTION_REQUIRED when multiple browsers are connected
  const headlessHarness = createMockPiHarness({
    bridgeUrl: `http://127.0.0.1:${bridge.httpPort}`,
  });
  const noUiCtx = createMockContext({ hasUI: false, mode: "print" });
  await assert.rejects(
    () => headlessHarness.runTool("list_browser_tabs", {}, noUiCtx),
    (err) => err instanceof BridgeError && err.errorCode === "BROWSER_SELECTION_REQUIRED",
  );

  // Verify get_agent_access_status reports bridgeProtocolVersion, browsers, selectedContext, clientId
  const statusResult = await harness.runTool("get_agent_access_status", {}, rpcCtx);
  assert.equal(statusResult.details.bridgeProtocolVersion, BRIDGE_PROTOCOL_VERSION);
  assert.equal(statusResult.details.browserCount, 2);
  assert.equal(statusResult.details.clientId, `${process.pid}:rpc-stage-1`);
  assert.equal(statusResult.details.selectedContext.browserId, BROWSER_A);
  assert.equal(statusResult.details.browsers.find((b) => b.browserId === BROWSER_A).accessMode, "tab-control");
});

test("manage_browser_tab covers all 11 actions and TAB_CLOSE_PROTECTED confirm approve/deny", async (t) => {
  const bridge = await startInProcessBridge(t);
  let protectedCloseReject = true;

  const browser = await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    accessMode: "tab-control",
    onRequest: (msg) => {
      if (msg.type === "CLOSE_TAB" && msg.tabId === 55 && msg.force !== true && protectedCloseReject) {
        const err = new Error("TAB_CLOSE_PROTECTED");
        err.errorCode = "TAB_CLOSE_PROTECTED";
        err.details = {
          tabId: 55,
          title: "Important User Doc",
          url: "https://docs.example.com/spec",
          pinned: true,
          createdByAgent: false,
        };
        throw err;
      }
      return {
        ok: true,
        handledType: msg.type,
        echo: msg,
      };
    },
  });

  const harness = createMockPiHarness({
    bridgeUrl: `http://127.0.0.1:${bridge.httpPort}`,
  });
  const ctx = createMockContext({
    hasUI: true,
    mode: "rpc",
    sessionId: "tab-ctrl-1",
    confirmResponses: [true, false],
  });
  await harness.emit("session_start", {}, ctx);

  // Validation errors before calling bridge
  await assert.rejects(
    () => harness.runTool("manage_browser_tab", { action: "open" }, ctx),
    (err) => err instanceof BridgeError && err.errorCode === "INVALID_URL",
  );
  await assert.rejects(
    () => harness.runTool("manage_browser_tab", { action: "navigate", url: "https://example.com" }, ctx),
    (err) => err instanceof BridgeError && err.errorCode === "EXPLICIT_TAB_ID_REQUIRED",
  );
  await assert.rejects(
    () => harness.runTool("manage_browser_tab", { action: "update", tabId: 10 }, ctx),
    (err) => err instanceof BridgeError && err.errorCode === "INVALID_REQUEST",
  );

  // 1. open (with settleMs)
  const opened = await harness.runTool(
    "manage_browser_tab",
    { action: "open", url: "https://example.com", active: true, group: "Pi · test", waitForLoad: true, timeoutMs: 5000, settleMs: 1200 },
    ctx,
  );
  assert.equal(opened.details.handledType, "OPEN_TAB");
  assert.equal(opened.details.echo.url, "https://example.com");
  assert.equal(opened.details.echo.group, "Pi · test");
  assert.equal(opened.details.echo.settleMs, 1200);

  // 2. navigate (with settleMs)
  const navigated = await harness.runTool(
    "manage_browser_tab",
    { action: "navigate", tabId: 10, url: "https://example.com/next", waitForLoad: false, settleMs: 800 },
    ctx,
  );
  assert.equal(navigated.details.handledType, "NAVIGATE_TAB");
  assert.equal(navigated.details.echo.tabId, 10);
  assert.equal(navigated.details.echo.settleMs, 800);

  // 3. reload (with settleMs)
  const reloaded = await harness.runTool(
    "manage_browser_tab",
    { action: "reload", tabId: 10, bypassCache: true, waitForLoad: false, settleMs: 500 },
    ctx,
  );
  assert.equal(reloaded.details.handledType, "RELOAD_TAB");
  assert.equal(reloaded.details.echo.bypassCache, true);
  assert.equal(reloaded.details.echo.settleMs, 500);

  // 4. back & 5. forward (with settleMs)
  const back = await harness.runTool("manage_browser_tab", { action: "back", tabId: 10, waitForLoad: false, settleMs: 300 }, ctx);
  assert.equal(back.details.handledType, "TAB_HISTORY");
  assert.equal(back.details.echo.direction, "back");
  assert.equal(back.details.echo.settleMs, 300);

  const forward = await harness.runTool(
    "manage_browser_tab",
    { action: "forward", tabId: 10, waitForLoad: false },
    ctx,
  );
  assert.equal(forward.details.handledType, "TAB_HISTORY");
  assert.equal(forward.details.echo.direction, "forward");

  // 6. activate
  const activated = await harness.runTool(
    "manage_browser_tab",
    { action: "activate", tabId: 10, focusWindow: true },
    ctx,
  );
  assert.equal(activated.details.handledType, "ACTIVATE_TAB");
  assert.equal(activated.details.echo.focusWindow, true);

  // 7. update
  const updated = await harness.runTool(
    "manage_browser_tab",
    { action: "update", tabId: 10, pinned: true, muted: false },
    ctx,
  );
  assert.equal(updated.details.handledType, "UPDATE_TAB");
  assert.equal(updated.details.echo.pinned, true);
  assert.equal(updated.details.echo.muted, false);

  // 8. lock & 9. unlock
  const locked = await harness.runTool("manage_browser_tab", { action: "lock", tabId: 10 }, ctx);
  assert.equal(locked.details.handledType, "LOCK_TAB");
  const unlocked = await harness.runTool("manage_browser_tab", { action: "unlock", tabId: 10 }, ctx);
  assert.equal(unlocked.details.handledType, "UNLOCK_TAB");

  // 10. release (with tabId -> UNLOCK_TAB, without tabId -> RELEASE_SESSION)
  const releaseOne = await harness.runTool("manage_browser_tab", { action: "release", tabId: 10 }, ctx);
  assert.equal(releaseOne.details.handledType, "UNLOCK_TAB");
  const releaseAll = await harness.runTool("manage_browser_tab", { action: "release" }, ctx);
  assert.equal(releaseAll.details.handledType, "RELEASE_SESSION");

  // 11a. close protected tab -> user approves confirm -> retries with force: true
  const closedApproved = await harness.runTool("manage_browser_tab", { action: "close", tabId: 55 }, ctx);
  assert.equal(closedApproved.details.handledType, "CLOSE_TAB");
  assert.equal(closedApproved.details.echo.force, true);
  assert.equal(ctx.confirmCalls.length, 1);
  assert.equal(ctx.confirmCalls[0].title, "Закрыть вкладку браузера?");
  assert.match(ctx.confirmCalls[0].message, /Important User Doc/);
  assert.match(ctx.confirmCalls[0].message, /#55/);

  // 11b. close protected tab -> user denies confirm -> throws cancelled TAB_CLOSE_PROTECTED without retrying
  const closeRequestsBefore = browser.received.filter((m) => m.type === "CLOSE_TAB").length;
  await assert.rejects(
    () => harness.runTool("manage_browser_tab", { action: "close", tabId: 55 }, ctx),
    (err) => err instanceof BridgeError && err.errorCode === "TAB_CLOSE_PROTECTED" && err.details?.cancelled === true,
  );
  const closeRequestsAfter = browser.received.filter((m) => m.type === "CLOSE_TAB").length;
  assert.equal(closeRequestsAfter - closeRequestsBefore, 1);
  assert.equal(ctx.confirmCalls.length, 2);
});

test("manage_browser_window covers list/open/focus/close and TAB_CLOSE_PROTECTED guardrail", async (t) => {
  const bridge = await startInProcessBridge(t);

  await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    accessMode: "tab-control",
    onRequest: (msg) => {
      if (msg.type === "LIST_WINDOWS") {
        return {
          ok: true,
          browserId: BROWSER_A,
          windows: [
            {
              windowId: 3,
              type: "normal",
              state: "normal",
              focused: true,
              tabs: [{ tabId: 99, active: true, title: "Home", url: "https://example.com" }],
            },
          ],
        };
      }
      if (msg.type === "CLOSE_WINDOW" && msg.windowId === 3 && msg.force !== true) {
        const err = new Error("TAB_CLOSE_PROTECTED");
        err.errorCode = "TAB_CLOSE_PROTECTED";
        err.details = {
          windowId: 3,
          tabCount: 2,
          protectedTabCount: 1,
          protectedTabs: [{ tabId: 99, title: "Home", url: "https://example.com" }],
        };
        throw err;
      }
      return { ok: true, handledType: msg.type, echo: msg };
    },
  });

  const harness = createMockPiHarness({
    bridgeUrl: `http://127.0.0.1:${bridge.httpPort}`,
  });
  const ctx = createMockContext({
    hasUI: true,
    mode: "rpc",
    sessionId: "win-ctrl-1",
    confirmResponses: [true, false],
  });
  await harness.emit("session_start", {}, ctx);

  const listed = await harness.runTool("manage_browser_window", { action: "list", populate: true }, ctx);
  assert.equal(listed.details.windowCount, 1);
  assert.match(listed.content[0].text, /windowId=3/);
  assert.match(listed.content[0].text, /tabId=99/);

  const opened = await harness.runTool(
    "manage_browser_window",
    { action: "open", url: "https://example.com", type: "popup", focused: true, state: "normal", waitForLoad: false },
    ctx,
  );
  assert.equal(opened.details.handledType, "OPEN_WINDOW");
  assert.equal(opened.details.echo.windowType, "popup");

  const focused = await harness.runTool(
    "manage_browser_window",
    { action: "focus", windowId: 3, focused: true },
    ctx,
  );
  assert.equal(focused.details.handledType, "FOCUS_WINDOW");
  assert.equal(focused.details.echo.windowId, 3);

  // Close protected window -> approve -> retries with force: true
  const closedOk = await harness.runTool("manage_browser_window", { action: "close", windowId: 3 }, ctx);
  assert.equal(closedOk.details.handledType, "CLOSE_WINDOW");
  assert.equal(closedOk.details.echo.force, true);
  assert.equal(ctx.confirmCalls.length, 1);
  assert.equal(ctx.confirmCalls[0].title, "Закрыть окно браузера?");
  assert.match(ctx.confirmCalls[0].message, /Окно #3/);

  // Close protected window -> deny -> throws cancelled
  await assert.rejects(
    () => harness.runTool("manage_browser_window", { action: "close", windowId: 3 }, ctx),
    (err) => err instanceof BridgeError && err.errorCode === "TAB_CLOSE_PROTECTED" && err.details?.cancelled === true,
  );
});

test("session_shutdown sends best-effort POST /session/release with clientId", async (t) => {
  const bridge = await startInProcessBridge(t);
  const browser = await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    onRequest: (msg) => ({ ok: true, released: msg.type === "RELEASE_SESSION" }),
  });

  const harness = createMockPiHarness({
    bridgeUrl: `http://127.0.0.1:${bridge.httpPort}`,
  });
  const ctx = createMockContext({ sessionId: "shutdown-sess-77" });

  await harness.emit("session_start", {}, ctx);
  await harness.emit("session_shutdown", {}, ctx);

  const releaseMsg = browser.received.find((m) => m.type === "RELEASE_SESSION");
  assert.ok(releaseMsg, "Expected RELEASE_SESSION to be dispatched on session_shutdown");
  assert.equal(releaseMsg.clientId, `${process.pid}:shutdown-sess-77`);
  assert.equal(releaseMsg.reason, "session_shutdown");
});

test("optional tabId is forwarded on images, screenshot, list filters, and manage_browser_network", async (t) => {
  const bridge = await startInProcessBridge(t);
  const pngBase64 = Buffer.from("fake-png-bytes").toString("base64");

  const browser = await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    onRequest: (msg) => {
      if (msg.type === "GET_TABS") {
        return { ok: true, browserId: BROWSER_A, tabs: [] };
      }
      if (msg.type === "GET_ACTIVE_TAB_IMAGES") {
        return { ok: true, tabId: msg.tabId, title: "Images", url: "https://example.com", images: [], imageCount: 0 };
      }
      if (msg.type === "GET_ACTIVE_TAB_IMAGE") {
        return {
          ok: true,
          tabId: msg.tabId,
          title: "Images",
          url: "https://example.com",
          data: pngBase64,
          mimeType: "image/png",
          width: 10,
          height: 10,
        };
      }
      if (msg.type === "CAPTURE_ACTIVE_TAB") {
        return {
          ok: true,
          tabId: msg.tabId,
          title: "Shot",
          url: "https://example.com",
          data: pngBase64,
          mimeType: "image/png",
        };
      }
      return {
        ok: true,
        tabId: msg.tabId,
        captureId: "cap-1",
        active: true,
        requests: [],
        summary: { id: "req-1" },
      };
    },
  });

  const harness = createMockPiHarness({
    bridgeUrl: `http://127.0.0.1:${bridge.httpPort}`,
  });
  const ctx = createMockContext({ sessionId: "sym-1" });
  await harness.emit("session_start", {}, ctx);

  // Consolidated compact tool surface: 11 tools total, old duplicate names removed
  assert.equal(harness.tools.size, 11);
  assert.equal(harness.tools.has("interact_with_page"), true);
  for (const removed of [
    "get_active_tab_text",
    "start_active_tab_network_capture",
    "get_active_tab_network_capture_status",
    "get_active_tab_network_requests",
    "get_active_tab_network_exchange",
    "stop_active_tab_network_capture",
  ]) {
    assert.equal(harness.tools.has(removed), false, `Expected ${removed} not to be registered`);
  }

  // list_browser_tabs filters
  await harness.runTool("list_browser_tabs", { windowId: 2, query: "github", onlyOwned: true }, ctx);
  const getTabsMsg = browser.received.find((m) => m.type === "GET_TABS");
  assert.equal(getTabsMsg.windowId, 2);
  assert.equal(getTabsMsg.query, "github");
  assert.equal(getTabsMsg.onlyOwned, true);

  // Inspection tools with explicit tabId
  await harness.runTool("get_active_tab_images", { tabId: 301 }, ctx);
  await harness.runTool("get_active_tab_image", { tabId: 302, frameId: 0, index: 1 }, ctx);
  await harness.runTool("capture_active_tab", { tabId: 303 }, ctx);

  assert.equal(browser.received.find((m) => m.type === "GET_ACTIVE_TAB_IMAGES")?.tabId, 301);
  assert.equal(browser.received.find((m) => m.type === "GET_ACTIVE_TAB_IMAGE")?.tabId, 302);
  assert.equal(browser.received.find((m) => m.type === "CAPTURE_ACTIVE_TAB")?.tabId, 303);

  // Validation: manage_browser_network action='exchange' requires id
  await assert.rejects(
    () => harness.runTool("manage_browser_network", { action: "exchange", tabId: 404 }, ctx),
    (err) => err instanceof BridgeError && err.errorCode === "NETWORK_REQUEST_ID_REQUIRED",
  );

  // All 5 manage_browser_network actions with explicit tabId
  await harness.runTool(
    "manage_browser_network",
    { action: "start", tabId: 401, maxRequests: 100, captureTtlMs: 120_000 },
    ctx,
  );
  await harness.runTool("manage_browser_network", { action: "status", tabId: 402 }, ctx);
  await harness.runTool(
    "manage_browser_network",
    { action: "requests", tabId: 403, limit: 20, method: "POST" },
    ctx,
  );
  await harness.runTool(
    "manage_browser_network",
    { action: "exchange", tabId: 404, id: "req-1", includeBodies: true, includeSensitive: false },
    ctx,
  );
  await harness.runTool("manage_browser_network", { action: "stop", tabId: 405 }, ctx);

  const startNet = browser.received.find((m) => m.type === "START_NETWORK_CAPTURE");
  assert.equal(startNet?.tabId, 401);
  assert.equal(startNet?.options?.maxRequests, 100);
  assert.equal(startNet?.options?.captureTtlMs, 120_000);

  assert.equal(browser.received.find((m) => m.type === "GET_NETWORK_CAPTURE_STATUS")?.tabId, 402);
  assert.equal(browser.received.find((m) => m.type === "GET_NETWORK_REQUESTS")?.tabId, 403);
  assert.equal(browser.received.find((m) => m.type === "GET_NETWORK_EXCHANGE")?.tabId, 404);
  assert.equal(browser.received.find((m) => m.type === "STOP_NETWORK_CAPTURE")?.tabId, 405);
});

test("select_browser_context, branch restore (new + legacy), and tabId precedence on get_browser_tab_text", async (t) => {
  const bridge = await startInProcessBridge(t);

  const browser = await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    label: "Chrome Work",
    accessMode: "read-only",
    onRequest: (msg) => {
      if (msg.type === "GET_TABS") {
        return {
          ok: true,
          browserId: BROWSER_A,
          tabs: [{ tabId: 88, windowId: 1, active: false, title: "Pinned Tab", url: "https://pinned.example.com" }],
        };
      }
      if (msg.type === "GET_TAB_TEXT") {
        return {
          ok: true,
          browserId: BROWSER_A,
          tabId: msg.tabId,
          snapshotId: "snap-1",
          title: "Doc",
          url: "https://pinned.example.com",
          text: "Hello world",
          offset: msg.offset ?? 0,
          sourceTextLength: 11,
        };
      }
      return { ok: true };
    },
  });

  const harness = createMockPiHarness({
    bridgeUrl: `http://127.0.0.1:${bridge.httpPort}`,
  });

  // Restore legacy entry type via session_tree
  const ctx = createMockContext({
    sessionId: "restore-1",
    branch: [
      {
        type: "custom",
        customType: "chrome-browser-context-v1",
        data: { browserId: BROWSER_A, browserLabel: "Old Label", tabId: 88, tabTitle: "Legacy Tab" },
      },
    ],
  });
  await harness.emit("session_start", {}, ctx);
  assert.equal(harness.handle.session.getSelectedContext()?.tabId, 88);

  // select_browser_context returns accessMode in details
  const selected = await harness.runTool(
    "select_browser_context",
    { browserId: BROWSER_A, tabId: 88 },
    ctx,
  );
  assert.equal(selected.details.accessMode, "read-only");
  assert.equal(selected.details.tabId, 88);

  // get_browser_tab_text uses pinned tabId when omitted, explicit tabId when provided, and active tab when unpinned
  await harness.runTool("get_browser_tab_text", {}, ctx);
  await harness.runTool("get_browser_tab_text", { tabId: 777, offset: 0 }, ctx);
  await harness.runTool("select_browser_context", { browserId: BROWSER_A }, ctx);
  await harness.runTool("get_browser_tab_text", {}, ctx);

  const textCalls = browser.received.filter((m) => m.type === "GET_TAB_TEXT");
  assert.equal(textCalls.length, 3);
  assert.equal(textCalls[0].tabId, 88);
  assert.equal(textCalls[1].tabId, 777);
  assert.equal(textCalls[2].tabId, undefined);
});

test("close guardrail does not prompt when force=false or hasUI=false", async (t) => {
  const bridge = await startInProcessBridge(t);

  await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    accessMode: "tab-control",
    onRequest: (msg) => {
      if (msg.type === "CLOSE_TAB") {
        const err = new Error("TAB_CLOSE_PROTECTED");
        err.errorCode = "TAB_CLOSE_PROTECTED";
        err.details = { tabId: msg.tabId, createdByAgent: false };
        throw err;
      }
      return { ok: true };
    },
  });

  const harness = createMockPiHarness({
    bridgeUrl: `http://127.0.0.1:${bridge.httpPort}`,
  });

  const uiCtx = createMockContext({ hasUI: true, confirmResponses: [true] });
  await harness.emit("session_start", {}, uiCtx);

  await assert.rejects(
    () => harness.runTool("manage_browser_tab", { action: "close", tabId: 12, force: false }, uiCtx),
    (err) => err instanceof BridgeError && err.errorCode === "TAB_CLOSE_PROTECTED" && !err.details?.cancelled,
  );
  assert.equal(uiCtx.confirmCalls.length, 0);

  const headlessCtx = createMockContext({ hasUI: false });
  await assert.rejects(
    () => harness.runTool("manage_browser_tab", { action: "close", tabId: 12 }, headlessCtx),
    (err) => err instanceof BridgeError && err.errorCode === "TAB_CLOSE_PROTECTED" && !err.details?.cancelled,
  );
  assert.equal(headlessCtx.confirmCalls.length, 0);
});

test("interact_with_page forwards all 6 actions, settleMs/timeoutMs, and validates required fields", async (t) => {
  const bridge = await startInProcessBridge(t);
  await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    accessMode: "full-control",
    onRequest: (msg) => ({
      ok: true,
      handledType: msg.type,
      echo: msg,
    }),
  });

  const harness = createMockPiHarness({
    bridgeUrl: `http://127.0.0.1:${bridge.httpPort}`,
  });
  const ctx = createMockContext({ sessionId: "interact-1" });
  await harness.emit("session_start", {}, ctx);

  // Validation before hitting bridge
  await assert.rejects(
    () => harness.runTool("interact_with_page", { tabId: 10, action: "click" }, ctx),
    (err) => err instanceof BridgeError && err.errorCode === "INVALID_REQUEST",
  );
  await assert.rejects(
    () => harness.runTool("interact_with_page", { tabId: 10, action: "fill", ref: "@e1" }, ctx),
    (err) => err instanceof BridgeError && err.errorCode === "INVALID_REQUEST",
  );
  await assert.rejects(
    () => harness.runTool("interact_with_page", { tabId: 10, action: "press_key" }, ctx),
    (err) => err instanceof BridgeError && err.errorCode === "INVALID_REQUEST",
  );
  await assert.rejects(
    () => harness.runTool("interact_with_page", { tabId: 10, action: "wait" }, ctx),
    (err) => err instanceof BridgeError && err.errorCode === "INVALID_REQUEST",
  );

  const clicked = await harness.runTool(
    "interact_with_page",
    { tabId: 10, action: "click", ref: "@e1", snapshotId: "snap-1", frameId: 0, settleMs: 400 },
    ctx,
  );
  assert.equal(clicked.details.handledType, "INTERACT_PAGE");
  assert.equal(clicked.details.echo.tabId, 10);
  assert.equal(clicked.details.echo.action, "click");
  assert.equal(clicked.details.echo.ref, "@e1");
  assert.equal(clicked.details.echo.snapshotId, "snap-1");
  assert.equal(clicked.details.echo.settleMs, 400);

  const filled = await harness.runTool(
    "interact_with_page",
    { tabId: 10, action: "fill", selector: "input[name='q']", value: "ml", clear: false, submit: true, allowSensitive: true },
    ctx,
  );
  assert.equal(filled.details.echo.action, "fill");
  assert.equal(filled.details.echo.value, "ml");
  assert.equal(filled.details.echo.clear, false);
  assert.equal(filled.details.echo.submit, true);
  assert.equal(filled.details.echo.allowSensitive, true);

  const selected = await harness.runTool(
    "interact_with_page",
    { tabId: 10, action: "select", ref: "@e3", value: "Option B" },
    ctx,
  );
  assert.equal(selected.details.echo.action, "select");
  assert.equal(selected.details.echo.value, "Option B");

  const pressed = await harness.runTool(
    "interact_with_page",
    { tabId: 10, action: "press_key", key: "Control+Enter" },
    ctx,
  );
  assert.equal(pressed.details.echo.action, "press_key");
  assert.equal(pressed.details.echo.key, "Control+Enter");

  const scrolled = await harness.runTool(
    "interact_with_page",
    { tabId: 10, action: "scroll", direction: "down", amount: 500 },
    ctx,
  );
  assert.equal(scrolled.details.echo.action, "scroll");
  assert.equal(scrolled.details.echo.direction, "down");
  assert.equal(scrolled.details.echo.amount, 500);

  const waited = await harness.runTool(
    "interact_with_page",
    { tabId: 10, action: "wait", text: "Course Completed", timeoutMs: 12_000, settleMs: 250 },
    ctx,
  );
  assert.equal(waited.details.echo.action, "wait");
  assert.equal(waited.details.echo.condition, "text");
  assert.equal(waited.details.echo.text, "Course Completed");
  assert.equal(waited.details.echo.timeoutMs, 12_000);
  assert.equal(waited.details.echo.settleMs, 250);
});

test("/browser setup syncs unpacked extension without tests and reports pairing details", async (t) => {
  const bridge = await startInProcessBridge(t);
  await connectMockBrowser(t, bridge.wsPort, {
    browserId: BROWSER_A,
    accessMode: "read-only",
  });

  const dir = await mkdtemp(join(tmpdir(), "pi-browser-setup-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const tokenFile = join(dir, "bridge-token");
  const expectedExtensionDir = join(dir, "extension");
  const harness = createMockPiHarness({
    bridgeUrl: `http://127.0.0.1:${bridge.httpPort}`,
    bridgeTokenFile: tokenFile,
  });
  const ctx = createMockContext({ sessionId: "setup-1" });
  await harness.emit("session_start", {}, ctx);

  await harness.runCommand("browser", "setup", ctx);
  const setupNote = ctx.notifications.at(-1);
  assert.equal(setupNote?.level, "info");
  assert.ok(setupNote?.message.includes(expectedExtensionDir));
  assert.ok(setupNote?.message.includes(TOKEN));
  assert.match(setupNote?.message || "", /Connected profiles:\s*1/);

  // Alias `/browser onboard` also succeeds
  await harness.runCommand("browser", "onboard", ctx);
  assert.equal(ctx.notifications.at(-1)?.level, "info");

  // Runtime extension files exist while tests are excluded
  assert.ok((await stat(join(expectedExtensionDir, "manifest.json"))).isFile());
  assert.ok((await stat(join(expectedExtensionDir, "background.js"))).isFile());
  assert.ok((await stat(join(expectedExtensionDir, "popup.html"))).isFile());
  assert.ok((await stat(join(expectedExtensionDir, "core", "permissions-guard.js"))).isFile());
  await assert.rejects(() => stat(join(expectedExtensionDir, "test")));

  // Tool status exposes extensionDir + onboardingCommand but never leaks pairingToken
  const status = await harness.runTool("get_agent_access_status", {}, ctx);
  assert.equal(status.details.extensionDir, expectedExtensionDir);
  assert.equal(status.details.onboardingCommand, "/browser setup");
  assert.equal(JSON.stringify(status.details).includes(TOKEN), false);
});
