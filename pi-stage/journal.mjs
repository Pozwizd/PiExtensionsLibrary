import { clip, MAX_DETAIL_CHARS, MAX_MESSAGE_CHARS } from "./state.mjs";

export function contentBlocks(message) {
  if (!message || typeof message !== "object") return [];
  const content = message.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

export function messageText(message, type = "text") {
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

function tsOf(entry, message) {
  if (typeof message?.timestamp === "number") return message.timestamp;
  const parsed = Date.parse(entry?.timestamp || "");
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function event(partial) {
  return {
    id: partial.id,
    ts: partial.ts,
    type: partial.type,
    title: partial.title,
    detail: partial.detail ? clip(partial.detail, partial.maxDetailChars ?? MAX_DETAIL_CHARS) : undefined,
    thinking: partial.thinking ? clip(partial.thinking, MAX_DETAIL_CHARS) : undefined,
    streaming: partial.streaming === true,
  };
}

export function eventsFromSessionBranch(branch) {
  const events = [];
  if (!Array.isArray(branch)) return events;

  for (const entry of branch) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "compaction") {
      events.push(
        event({
          id: `entry:${entry.id}`,
          type: "compact",
          title: "Compact",
          detail: entry.summary,
          ts: tsOf(entry),
        }),
      );
      continue;
    }
    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;

    const message = entry.message;
    const ts = tsOf(entry, message);
    if (message.role === "user") {
      const detail = messageText(message);
      if (!detail) continue;
      events.push(
        event({
          id: `entry:${entry.id}`,
          type: "user",
          title: "You",
          detail,
          ts,
          maxDetailChars: MAX_MESSAGE_CHARS,
        }),
      );
      continue;
    }
    if (message.role === "assistant") {
      const detail = messageText(message, "text");
      const thinking = messageText(message, "thinking");
      if (detail || thinking) {
        events.push(
          event({
            id: `entry:${entry.id}`,
            type: "assistant",
            title: "Assistant",
            detail,
            thinking,
            ts,
            maxDetailChars: MAX_MESSAGE_CHARS,
          }),
        );
      }
      for (const block of contentBlocks(message)) {
        if (block?.type !== "toolCall") continue;
        events.push(
          event({
            id: `tool:${block.id || `${entry.id}:${block.name}`}`,
            type: "tool_call",
            title: block.name || "tool",
            detail: block.arguments,
            ts,
          }),
        );
      }
      continue;
    }
    if (message.role === "toolResult") {
      events.push(
        event({
          id: `tool-result:${message.toolCallId || entry.id}`,
          type: "tool_result",
          title: message.toolName || "tool",
          detail: messageText(message) || (message.isError ? "error" : "ok"),
          ts,
        }),
      );
      continue;
    }
    if (message.role === "bashExecution") {
      events.push(
        event({
          id: `entry:${entry.id}`,
          type: "tool_result",
          title: "bash",
          detail: `$ ${message.command || ""}\n${message.output || ""}`,
          ts,
        }),
      );
    }
  }

  return events;
}
