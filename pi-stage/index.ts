import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAccessToken, readPort, startStageServer } from "./server.mjs";
import { clip, MAX_MESSAGE_CHARS, stageState } from "./state.mjs";

type StageServerHandle = {
  port: number;
  token: string;
  url: string;
  close: () => Promise<void>;
};

let server: StageServerHandle | null = null;
let liveCtx: ExtensionContext | undefined;
let abortCurrent: (() => void) | undefined;

function openBrowser(url: string) {
  if (process.platform === "win32") {
    spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    return;
  }
  spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
}

function modelLabel(ctx: ExtensionContext) {
  return ctx.model?.name ?? ctx.model?.id;
}

function usageView(usage: unknown) {
  if (!usage || typeof usage !== "object") return undefined;
  const record = usage as Record<string, unknown>;
  const tokens = typeof record.tokens === "number" ? record.tokens : undefined;
  const contextWindow = typeof record.contextWindow === "number" ? record.contextWindow : undefined;
  return { tokens, contextWindow, raw: usage };
}

function captureSnapshot(pi: ExtensionAPI, ctx: ExtensionContext) {
  let usage: unknown;
  let promptChars = 0;
  try {
    usage = ctx.getContextUsage?.();
  } catch {
    usage = undefined;
  }
  try {
    promptChars = (ctx.getSystemPrompt?.() ?? "").length;
  } catch {
    promptChars = 0;
  }
  stageState.mergeSnapshot({
    cwd: ctx.cwd,
    sessionName: pi.getSessionName?.() ?? null,
    model: modelLabel(ctx),
    thinkingLevel: String(ctx.thinkingLevel ?? ""),
    usage: usageView(usage),
    promptChars,
    running: !ctx.isIdle?.(),
  });
}

function contentBlocks(message: unknown) {
  if (!message || typeof message !== "object") return [] as Array<{ type?: string; text?: string; thinking?: string }>;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function messageText(message: unknown, type = "text") {
  return contentBlocks(message)
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      if (type === "thinking") return block.type === "thinking" ? block.thinking ?? "" : "";
      return block.type === "text" ? block.text ?? "" : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

function messageId(message: unknown, fallback: string) {
  if (!message || typeof message !== "object") return fallback;
  const record = message as { id?: unknown; timestamp?: unknown };
  if (typeof record.id === "string" && record.id) return record.id;
  if (typeof record.timestamp === "number") return `${fallback}:${record.timestamp}`;
  return fallback;
}

function publishAssistant(message: unknown, streaming: boolean) {
  const text = messageText(message, "text");
  const thinking = messageText(message, "thinking");
  if (!text && !thinking) return;
  stageState.upsert({
    id: `assistant:${messageId(message, "stream")}`,
    type: "assistant",
    title: "Assistant",
    detail: text,
    thinking,
    streaming,
    maxDetailChars: MAX_MESSAGE_CHARS,
  });
}

async function ensureServer(pi: ExtensionAPI) {
  if (server) return server;
  const preferred = readPort(process.env.STAGE_PORT);
  const token = createAccessToken();
  let lastError: unknown;
  for (let port = preferred; port < preferred + 8; port++) {
    try {
      server = await startStageServer({
        port,
        token,
        onPrompt: async (text) => {
          if (!liveCtx || liveCtx.isIdle()) pi.sendUserMessage(text);
          else pi.sendUserMessage(text, { deliverAs: "followUp" });
        },
        onAbort: async () => {
          abortCurrent?.();
        },
      });
      return server;
    } catch (error) {
      lastError = error;
      if ((error as { code?: string })?.code !== "EADDRINUSE") throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("STAGE_PORT_IN_USE");
}

async function stopServer() {
  if (!server) return false;
  await server.close();
  server = null;
  return true;
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    liveCtx = ctx;
    captureSnapshot(pi, ctx);
    stageState.push({ type: "session_start", title: "Session", detail: ctx.cwd });
    if (ctx.hasUI) ctx.ui.setStatus("stage", "Stage · /web");
  });

  pi.on("session_shutdown", async () => {
    liveCtx = undefined;
    abortCurrent = undefined;
    await stopServer();
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    liveCtx = ctx;
    captureSnapshot(pi, ctx);
    stageState.push({
      type: "assemble",
      title: "Assemble prompt",
      detail: `${stageState.snapshot.promptChars ?? 0} system chars · ${modelLabel(ctx) ?? "model"}`,
    });
  });

  pi.on("agent_start", async (_event, ctx) => {
    liveCtx = ctx;
    abortCurrent = () => ctx.abort();
    captureSnapshot(pi, ctx);
    stageState.push({ type: "agent_start", title: "Agent start" });
    if (ctx.hasUI) ctx.ui.setStatus("stage", "Stage · running");
  });

  pi.on("turn_start", async () => {
    stageState.push({ type: "turn_start", title: "Turn" });
  });

  pi.on("tool_call", async (event, ctx) => {
    const name = event.toolName || "tool";
    stageState.push({
      type: "tool_call",
      title: name,
      detail: clip(event.input),
    });
    if (ctx.hasUI) ctx.ui.setStatus("stage", `Stage · ${name}`);
  });

  pi.on("tool_result", async (event) => {
    const text = Array.isArray(event.content)
      ? event.content
          .map((block) => (block && typeof block === "object" && "text" in block ? String(block.text ?? "") : ""))
          .filter(Boolean)
          .join("\n")
      : "";
    stageState.push({
      type: "tool_result",
      title: event.toolName || "tool",
      detail: clip(text || (event.isError ? "error" : "ok")),
    });
  });

  pi.on("message_update", async (event) => {
    const message = event.message as { role?: string };
    if (message.role === "assistant") publishAssistant(event.message, true);
  });

  pi.on("message_end", async (event) => {
    const message = event.message as { role?: string };
    if (message.role === "user") {
      const text = messageText(event.message, "text");
      if (!text) return;
      const last = stageState.events.at(-1);
      if (last?.type === "user" && last.detail === clip(text, MAX_MESSAGE_CHARS)) return;
      stageState.push({ type: "user", title: "You", detail: text, maxDetailChars: MAX_MESSAGE_CHARS });
      return;
    }
    if (message.role === "assistant") publishAssistant(event.message, false);
  });

  pi.on("turn_end", async () => {
    stageState.push({ type: "turn_end", title: "Turn settled" });
  });

  pi.on("agent_end", async (_event, ctx) => {
    abortCurrent = undefined;
    captureSnapshot(pi, ctx);
    stageState.push({ type: "agent_end", title: "Agent end" });
    if (ctx.hasUI) ctx.ui.setStatus("stage", server ? `Stage ${server.url}` : "Stage · /web");
  });

  pi.on("session_compact", async (_event, ctx) => {
    captureSnapshot(pi, ctx);
    stageState.push({ type: "compact", title: "Compact" });
  });

  pi.registerCommand("web", {
    description: "Open the Stage web cockpit in a browser",
    handler: async (_args, ctx) => {
      try {
        liveCtx = ctx;
        const started = await ensureServer(pi);
        captureSnapshot(pi, ctx);
        openBrowser(started.url);
        ctx.ui.notify(`Stage ${started.url}`, "info");
        ctx.ui.setStatus("stage", `Stage ${started.url}`);
      } catch (error) {
        ctx.ui.notify(`Stage failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  pi.registerCommand("stage", {
    description: "Show current Stage context in the TUI",
    handler: async (_args, ctx) => {
      captureSnapshot(pi, ctx);
      const usage = stageState.snapshot.usage as { tokens?: number; contextWindow?: number } | undefined;
      const line =
        usage?.tokens != null
          ? `${usage.tokens}${usage.contextWindow ? ` / ${usage.contextWindow}` : ""} tokens`
          : `${stageState.snapshot.promptChars ?? 0} system chars`;
      ctx.ui.setWidget("stage", [
        `Stage · ${stageState.snapshot.cwd ?? ctx.cwd}`,
        `${stageState.snapshot.model ?? "model"} · ${line}`,
        `${stageState.events.length} events · /web for cockpit`,
      ]);
      ctx.ui.notify("Stage widget updated", "info");
    },
  });

  pi.registerCommand("stage-stop", {
    description: "Stop the Stage web server",
    handler: async (_args, ctx) => {
      const stopped = await stopServer();
      ctx.ui.setStatus("stage", stopped ? undefined : "Stage · /web");
      ctx.ui.notify(stopped ? "Stage stopped" : "Stage is not running", "info");
    },
  });
}
