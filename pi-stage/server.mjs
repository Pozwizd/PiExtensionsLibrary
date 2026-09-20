import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stageState } from "./state.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const MAX_BODY_BYTES = 64 * 1024;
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

function requestToken(req, url) {
  const header = String(req.headers.authorization || "");
  if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  const custom = String(req.headers["x-stage-token"] || "").trim();
  if (custom) return custom;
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

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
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

export function startStageServer(options) {
  const { port, token, onPrompt, onAbort } = options;
  const clients = new Set();
  const unsubscribe = stageState.onEvent((event) => {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) res.write(frame);
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    if (!safeEqual(requestToken(req, url), token)) {
      json(res, 401, { ok: false, error: "STAGE_AUTH_REQUIRED" });
      return;
    }

    if (url.pathname === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-content-type-options": "nosniff",
      });
      res.write(`data: ${JSON.stringify({ type: "snapshot", payload: stageState.toJSON() })}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (url.pathname === "/state" && req.method === "GET") {
      json(res, 200, stageState.toJSON());
      return;
    }

    if (url.pathname === "/prompt" && req.method === "POST") {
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
      stageState.push({ type: "user", title: "You", detail: text });
      await onPrompt?.(text);
      json(res, 200, { ok: true });
      return;
    }

    if (url.pathname === "/abort" && req.method === "POST") {
      await onAbort?.();
      stageState.push({ type: "abort", title: "Abort" });
      json(res, 200, { ok: true });
      return;
    }

    if (req.method !== "GET") {
      json(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
      return;
    }

    const filePath = resolvePublicPath(url.pathname);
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
    createReadStream(filePath).pipe(res);
  });

  return new Promise((resolveListen, reject) => {
    server.once("error", (error) => {
      server.close();
      reject(error);
    });
    server.listen(port, "127.0.0.1", () => {
      resolveListen({
        port,
        token,
        url: `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
        close: () =>
          new Promise((resolveClose) => {
            unsubscribe();
            for (const client of clients) client.end();
            clients.clear();
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

export { DEFAULT_PORT, WEB_ROOT };
