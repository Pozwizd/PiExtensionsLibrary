import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverRecentSessions } from "./catalog.mjs";
import { createHub } from "./hub.mjs";
import { stageState } from "./state.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

const MAX_BODY_BYTES = 64 * 1024;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const DEFAULT_PORT = 31415;
const WEB_ROOT = resolve(fileURLToPath(new URL("./web", import.meta.url)));

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""), "utf8");
  const b = Buffer.from(String(right || ""), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createAccessToken() {
  return randomBytes(24).toString("hex");
}

export function readPort(value, fallback = DEFAULT_PORT) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

function splitTokenPath(pathname) {
  const match = String(pathname || "/").match(/^\/t\/([a-fA-F0-9]{32,})(\/.*)?$/);
  if (!match) return { token: "", path: pathname || "/" };
  return { token: match[1], path: match[2] || "/" };
}

function requestToken(req, url) {
  const header = String(req.headers.authorization || "");
  if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  const custom = String(req.headers["x-stage-token"] || "").trim();
  if (custom) return custom;
  const fromPath = splitTokenPath(url.pathname).token;
  if (fromPath) return fromPath;
  return String(url.searchParams.get("token") || "").trim();
}

function json(res, status, payload) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(payload));
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isInsideWebRoot(filePath) {
  const relativePath = relative(WEB_ROOT, filePath);
  return relativePath !== "" && !relativePath.startsWith("..") && !relativePath.startsWith(`..${sep}`);
}

export function resolvePublicPath(pathname) {
  const requested = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/g, "");
  const filePath = resolve(WEB_ROOT, normalize(requested));
  if (!isInsideWebRoot(filePath)) return null;
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    const indexPath = join(WEB_ROOT, "index.html");
    return isInsideWebRoot(indexPath) ? indexPath : null;
  }
  return filePath;
}

function sessionIdFromPath(pathname) {
  const match = String(pathname || "").match(/^\/sessions\/([^/]+)(?:\/(snapshot|inbox|prompt|abort|bye|tree|console|control|ui-response|management|library))?$/);
  if (!match) return null;
  return { id: decodeURIComponent(match[1]), action: match[2] || "" };
}

async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw) return {};
  return JSON.parse(raw);
}

export function startStageServer(options) {
  const { port, token, onPrompt, onAbort } = options;
  const hub = createHub();
  const clients = new Set();
  const broadcast = (event) => {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) res.write(frame);
  };
  const unsubscribeHub = hub.on(broadcast);
  const seenFiles = new Map();
  const catalogTimer = options.mode === "sdk" ? null : setInterval(() => {
    try {
      for (const found of discoverRecentSessions()) {
        const existing = hub.get(found.id);
        if (existing?.connected) continue;
        const fingerprint = `${found.mtime}:${found.size}`;
        if (seenFiles.get(found.id) === fingerprint && existing) continue;
        seenFiles.set(found.id, fingerprint);
        hub.upsert({
          id: found.id,
          name: found.name,
          cwd: found.cwd,
          model: found.model,
          events: found.events,
          running: false,
          connected: false,
        });
      }
    } catch {
      /* discovery must not take down the cockpit */
    }
  }, 2000);
  catalogTimer?.unref?.();
  const unsubscribe = stageState.onEvent((event) => {
    broadcast(event);
  });

  const handleRequest = async (req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    const routed = splitTokenPath(url.pathname);
    const pathname = routed.path || "/";
    if (pathname === "/health") {
      if (!safeEqual(requestToken(req, url), token)) {
        json(res, 401, { ok: false, error: "STAGE_AUTH_REQUIRED" });
        return;
      }
      json(res, 200, { ok: true, mode: options.mode || "extension" });
      return;
    }
    const staticExt = extname(pathname).toLowerCase();
    // Session ids may themselves end in .js/.html; API paths are never public assets.
    const apiPath = pathname === '/sessions' || pathname.startsWith('/sessions/') || ['/events', '/state', '/prompt', '/abort', '/health'].includes(pathname);
    const staticAsset = !apiPath && (req.method === "GET" || req.method === "HEAD") && (
      pathname === "/" ||
      [".js", ".css", ".map", ".woff", ".woff2", ".ico", ".svg", ".html"].includes(staticExt)
    );
    if (!staticAsset && !safeEqual(requestToken(req, url), token)) {
      json(res, 401, { ok: false, error: "STAGE_AUTH_REQUIRED" });
      return;
    }

    if (pathname === "/sessions" && req.method === "GET") {
      json(res, 200, { sessions: hub.list() });
      return;
    }

    if (pathname === "/sessions/hello" && req.method === "POST") {
      if (options.agents) { json(res, 410, { ok: false, error: 'CONSOLE_BRIDGE_REMOVED' }); return; }
      let body;
      try {
        body = await readJson(req, MAX_SNAPSHOT_BYTES);
      } catch (error) {
        json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { ok: false, error: error?.message || "INVALID_BODY" });
        return;
      }
      const row = hub.upsert(body);
      if (!row) {
        json(res, 400, { ok: false, error: "SESSION_ID_REQUIRED" });
        return;
      }
      json(res, 200, { ok: true });
      return;
    }

    const sessionRoute = sessionIdFromPath(pathname);
    // A standalone host never accepts console publishers or a console inbox.
    if (options.agents && (pathname === '/sessions/hello' || pathname === '/prompt' || pathname === '/abort' || ['inbox', 'bye', 'snapshot'].includes(sessionRoute?.action))) {
      json(res, 410, { ok: false, error: 'CONSOLE_BRIDGE_REMOVED' });
      return;
    }
    if (sessionRoute && req.method === "GET" && sessionRoute.action === "") {
      const row = hub.get(sessionRoute.id);
      if (!row) {
        json(res, 404, { ok: false, error: "SESSION_NOT_FOUND" });
        return;
      }
      json(res, 200, row);
      return;
    }
    if (sessionRoute?.action === "inbox" && req.method === "GET") {
      const data = await hub.waitInbox(sessionRoute.id);
      if (res.writableEnded || res.destroyed) return;
      json(res, 200, data);
      return;
    }
    if (sessionRoute?.action === "prompt" && req.method === "POST") {
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { ok: false, error: error?.message || "INVALID_BODY" });
        return;
      }
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) {
        json(res, 400, { ok: false, error: "EMPTY_PROMPT" });
        return;
      }
      if (options.agents?.owns(sessionRoute.id)) {
        const result = await options.agents.prompt(sessionRoute.id, text);
        json(res, 200, { ok: true, ...result });
        return;
      }
      if (options.agents || !hub.enqueuePrompt(sessionRoute.id, text)) {
        json(res, 409, { ok: false, error: "SESSION_OFFLINE" });
        return;
      }
      json(res, 200, { ok: true });
      return;
    }
    if (sessionRoute?.action === "abort" && req.method === "POST") {
      if (options.agents?.owns(sessionRoute.id)) {
        await options.agents.abort(sessionRoute.id);
        json(res, 200, { ok: true });
        return;
      }
      if (options.agents || !hub.enqueueAbort(sessionRoute.id)) {
        json(res, 409, { ok: false, error: "SESSION_OFFLINE" });
        return;
      }
      json(res, 200, { ok: true });
      return;
    }
    if (sessionRoute?.action === "tree" && req.method === "GET") {
      if (!options.agents?.owns(sessionRoute.id)) {
        json(res, 409, { ok: false, error: "TREE_REQUIRES_HOST" });
        return;
      }
      json(res, 200, await options.agents.tree(sessionRoute.id));
      return;
    }
    if ((sessionRoute?.action === "console" || sessionRoute?.action === "control") && !options.agents?.owns(sessionRoute.id)) {
      json(res, 409, { ok: false, error: "HOST_REQUIRED" });
      return;
    }
    if (sessionRoute?.action === 'ui-response' && req.method === 'POST') {
      if (!options.agents?.owns(sessionRoute.id)) { json(res, 409, { ok: false, error: 'STALE_SESSION' }); return; }
      json(res, 200, await options.agents.answer(sessionRoute.id, await readJson(req)));
      return;
    }
    if (sessionRoute?.action === 'library' && req.method === 'GET') {
      if (!options.agents?.owns(sessionRoute.id) || !options.agents.library) { json(res, 409, { ok: false, error: 'HOST_REQUIRED' }); return; }
      json(res, 200, await options.agents.library(sessionRoute.id));
      return;
    }
    if (sessionRoute?.action === 'management' && req.method === 'GET') {
      if (!options.agents?.owns(sessionRoute.id)) { json(res, 409, { ok: false, error: 'HOST_REQUIRED' }); return; }
      json(res, 200, await options.agents.preferences(sessionRoute.id));
      return;
    }
    if (sessionRoute?.action === "console" && req.method === "GET") {
      json(res, 200, await options.agents.console(sessionRoute.id));
      return;
    }
    if (sessionRoute?.action === "control" && req.method === "POST") {
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { ok: false, error: error?.message || "INVALID_BODY" });
        return;
      }
      try {
        json(res, 200, await options.agents.control(sessionRoute.id, body));
      } catch (error) {
        json(res, 400, { ok: false, error: error instanceof Error ? error.message : "CONTROL_FAILED" });
      }
      return;
    }
    if (sessionRoute?.action === "bye" && req.method === "POST") {
      hub.disconnect(sessionRoute.id);
      json(res, 200, { ok: true });
      return;
    }

    if (pathname.startsWith('/sessions/')) {
      json(res, 404, { ok: false, error: 'UNKNOWN_SESSION_ROUTE' });
      return;
    }
    if (pathname === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-content-type-options": "nosniff",
      });
      res.write(`data: ${JSON.stringify({ type: "sessions", sessions: hub.list() })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "snapshot", payload: stageState.toJSON() })}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (pathname === "/state" && req.method === "GET") {
      json(res, 200, stageState.toJSON());
      return;
    }

    if (pathname === "/prompt" && req.method === "POST") {
      let raw = "";
      try {
        raw = await readBody(req);
      } catch (error) {
        json(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { ok: false, error: error?.message || "INVALID_BODY" });
        return;
      }
      let text = "";
      try {
        const body = JSON.parse(raw);
        text = typeof body.text === "string" ? body.text.trim() : "";
      } catch {
        text = raw.trim();
      }
      if (!text) {
        json(res, 400, { ok: false, error: "EMPTY_PROMPT" });
        return;
      }
      await onPrompt?.(text);
      json(res, 200, { ok: true });
      return;
    }

    if (pathname === "/abort" && req.method === "POST") {
      await onAbort?.();
      json(res, 200, { ok: true });
      return;
    }

    if (req.method !== "GET") {
      json(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
      return;
    }

    const filePath = resolvePublicPath(pathname);
    if (!filePath) {
      json(res, 403, { ok: false, error: "FORBIDDEN" });
      return;
    }
    const ext = extname(filePath);
    res.writeHead(200, {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
  };
  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      if (res.headersSent) { res.destroy(); return; }
      if (!res.destroyed) json(res, error?.message === 'BODY_TOO_LARGE' ? 413 : 400,
        { ok: false, error: error instanceof Error ? error.message : 'REQUEST_FAILED' });
    });
  });

  return new Promise((resolveListen, reject) => {
    server.once("error", (error) => {
      if (catalogTimer) clearInterval(catalogTimer);
      unsubscribe();
      unsubscribeHub();
      server.close();
      reject(error);
    });
    server.listen(port, "127.0.0.1", () => {
      resolveListen({
        port,
        token,
        hub,
        url: `http://127.0.0.1:${port}/t/${token}/`,
        close: async () => {
          if (catalogTimer) clearInterval(catalogTimer);
          await options.agents?.stop?.();
          unsubscribe();
          unsubscribeHub();
          for (const client of clients) client.end();
          clients.clear();
          await new Promise((resolveClose) => server.close(() => resolveClose()));
        },
      });
    });
  });
}

export { DEFAULT_PORT, WEB_ROOT };
