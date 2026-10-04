// Adapted from deepseek-harness (MIT, copyright 2026 DeepSeek):
// packages/llm/token-meter/src/estimate.ts
// packages/client/ui-conversation/src/client/context-occupancy.ts
// Occupancy stays on the provider figure. The breakdown is a fixed 4-chars/token
// composition and is not expected to sum to that figure.

const CHARS_PER_TOKEN = 4;
const BLOCK_OVERHEAD = 4;
const ROLE_OVERHEAD = 4;

function chars(value) {
  return Math.ceil(String(value ?? "").length / CHARS_PER_TOKEN);
}

export function estimateSystemPrompt(text) {
  const value = typeof text === "string" ? text : "";
  if (!value) return 0;
  return chars(value) + ROLE_OVERHEAD;
}

export function estimateTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  return chars(JSON.stringify(tools)) + BLOCK_OVERHEAD;
}

function estimateBlocks(blocks) {
  let tokens = 0;
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" || block.type === "reasoning") {
      tokens += chars(block.text) + BLOCK_OVERHEAD;
      continue;
    }
    if (block.type === "thinking") {
      tokens += chars(block.thinking) + BLOCK_OVERHEAD;
      continue;
    }
    if (block.type === "toolCall" || block.type === "tool-call") {
      const args = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});
      tokens += chars(block.name) + chars(args) + BLOCK_OVERHEAD;
      continue;
    }
    tokens += chars(JSON.stringify(block)) + BLOCK_OVERHEAD;
  }
  return tokens;
}

export function estimatePiMessage(message) {
  if (!message || typeof message !== "object") return 0;
  if (message.role === "bashExecution") {
    const text = `${message.command || ""}\n${message.output || ""}`;
    return text.trim() ? chars(text) + ROLE_OVERHEAD : 0;
  }
  if (typeof message.content === "string") {
    return message.content ? chars(message.content) + ROLE_OVERHEAD : 0;
  }
  const blocks = Array.isArray(message.content) ? message.content : [];
  if (!blocks.length) return 0;
  return estimateBlocks(blocks) + ROLE_OVERHEAD;
}

export function estimateBranch(branch) {
  if (!Array.isArray(branch)) return 0;
  let tokens = 0;
  for (const entry of branch) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "compaction" && entry.summary) {
      tokens += chars(entry.summary) + ROLE_OVERHEAD;
      continue;
    }
    if (entry.type === "message") tokens += estimatePiMessage(entry.message);
  }
  return tokens;
}

export function contextOccupancy(pressure) {
  const usedTokens = pressure?.projectedTokens ?? pressure?.pressureTokens ?? pressure?.tokens;
  const contextWindow = pressure?.contextWindow;
  if (typeof usedTokens !== "number" || typeof contextWindow !== "number" || contextWindow <= 0) return null;
  return {
    percent: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
    usedTokens,
    contextWindow,
  };
}

export function buildContext({ systemPrompt = "", tools = [], branch = [], usage } = {}) {
  return {
    occupancy: contextOccupancy(usage),
    breakdown: {
      systemTokens: estimateSystemPrompt(systemPrompt),
      toolsTokens: estimateTools(tools),
      messageTokens: estimateBranch(branch),
    },
  };
}
