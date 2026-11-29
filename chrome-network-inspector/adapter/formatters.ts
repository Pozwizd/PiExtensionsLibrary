import { oneLine } from "../extension/protocol/redaction.js";
import type {
  BrowserSelection,
  FormatSizeFn,
  JsonObject,
  PiToolResult,
  TruncateHeadFn,
} from "./types.ts";

export const PAGE_TEXT_MAX_BYTES = 42 * 1024;
export const TOOL_OUTPUT_MAX_BYTES = 48 * 1024;
export const TOOL_OUTPUT_MAX_LINES = 2_000;

export function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function requiredNonNegativeInteger(value: unknown, name: string): number {
  if (!Number.isInteger(value) || Number(value) < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return Number(value);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function requiredImagePayload(data: JsonObject): { imageData: string; mimeType: string } {
  const imageData = typeof data.data === "string" ? data.data : "";
  const mimeType = typeof data.mimeType === "string" ? data.mimeType : "";
  if (!imageData || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mimeType)) {
    throw new Error("Bridge returned an invalid or unsupported image payload.");
  }
  return { imageData, mimeType };
}

export function utf8Prefix(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return value;

  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

export function appendPathQuery(
  path: string,
  values: Record<string, string | number | boolean | undefined>,
): string {
  const url = new URL(path, "http://bridge.local");
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
  }
  return `${url.pathname}${url.search}`;
}

export function queryPath(
  path: string,
  values: Record<string, string | number | boolean | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") query.set(key, String(value));
  }
  const encoded = query.toString();
  return encoded ? `${path}?${encoded}` : path;
}

export function compactObject<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export function formatTabLockBadge(lock: unknown): string {
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) return "";
  const view = lock as JsonObject;
  if (view.locked !== true) return "";
  if (view.ownedByCurrentClient === true) {
    return view.createdByAgent === true ? "[owned · agent-tab]" : "[owned]";
  }
  const owner = oneLine(view.ownerClientId, 48);
  return owner ? `[locked by ${owner}]` : "[locked]";
}

export type AdapterFormatters = {
  boundedJson: (value: unknown) => string;
  tabTextToolResult: (data: JsonObject) => PiToolResult;
  requiredImagePayload: (data: JsonObject) => { imageData: string; mimeType: string };
  formatTabList: (
    data: JsonObject,
    selectedContext?: BrowserSelection,
  ) => { text: string; tabCount: number; truncated: boolean; browserId?: string };
  formatWindowList: (
    data: JsonObject,
    selectedContext?: BrowserSelection,
  ) => { text: string; windowCount: number; truncated: boolean; browserId?: string };
  truncateOutput: (text: string) => { content: string; truncated: boolean; outputBytes: number };
};

export function createFormatters({
  truncateHead,
  formatSize,
}: {
  truncateHead: TruncateHeadFn;
  formatSize: FormatSizeFn;
}): AdapterFormatters {
  function truncateOutput(text: string): { content: string; truncated: boolean; outputBytes: number } {
    const output = truncateHead(text, {
      maxLines: TOOL_OUTPUT_MAX_LINES,
      maxBytes: TOOL_OUTPUT_MAX_BYTES,
    });
    if (!output.firstLineExceedsLimit) {
      return {
        content: output.content,
        truncated: output.truncated,
        outputBytes: output.outputBytes,
      };
    }
    const content = `${utf8Prefix(text, TOOL_OUTPUT_MAX_BYTES - 100)}\n[output truncated at ${formatSize(TOOL_OUTPUT_MAX_BYTES)}]`;
    return {
      content,
      truncated: true,
      outputBytes: Buffer.byteLength(content, "utf8"),
    };
  }

  function boundedJson(value: unknown): string {
    const raw = JSON.stringify(value, null, 2);
    return truncateOutput(raw).content;
  }

  function tabTextToolResult(data: JsonObject): PiToolResult {
    const sourceText = typeof data.text === "string" ? data.text : "";
    const offset = optionalNumber(data.offset) ?? 0;
    const sourceTextLength = optionalNumber(data.sourceTextLength) ?? sourceText.length;
    const initialPage = truncateHead(sourceText, {
      maxLines: TOOL_OUTPUT_MAX_LINES - 20,
      maxBytes: PAGE_TEXT_MAX_BYTES,
    });
    const page = initialPage.firstLineExceedsLimit
      ? (() => {
          const content = utf8Prefix(sourceText, PAGE_TEXT_MAX_BYTES);
          return {
            ...initialPage,
            content,
            outputLines: content ? 1 : 0,
            outputBytes: Buffer.byteLength(content, "utf8"),
          };
        })()
      : initialPage;
    const consumedChars = page.content.length;
    const nextOffset = offset + consumedChars < sourceTextLength ? offset + consumedChars : undefined;
    const sourceWasTruncated = data.truncated === true;
    const sourceTruncationReasons = Array.isArray(data.truncationReasons)
      ? data.truncationReasons.filter((value): value is string => typeof value === "string")
      : [];

    const header = [
      `[browser-tab] ${oneLine(data.title, 500) || "(untitled)"}`,
      `[browser-id] ${oneLine(data.browserId, 100) || "unknown"}`,
      `[tab-id] ${optionalNumber(data.tabId) ?? "unknown"}`,
      `[snapshot-id] ${oneLine(data.snapshotId, 200) || "unknown"}`,
      `[url] ${oneLine(data.url, 2_000) || "(unknown)"}`,
      `[range] ${offset}-${offset + consumedChars} of ${sourceTextLength} characters`,
      "",
    ].join("\n");

    const notices: string[] = [];
    if (nextOffset !== undefined) {
      notices.push(
        `[output truncated; call again with snapshotId=${String(data.snapshotId)} and offset=${nextOffset}]`,
      );
    }
    if (sourceWasTruncated) {
      const reasonText = sourceTruncationReasons.length ? `: ${sourceTruncationReasons.join(", ")}` : "";
      notices.push(`[the Chrome extractor reported that the page snapshot itself was truncated${reasonText}]`);
    }

    const output = `${header}${page.content || "(No readable page text.)"}${
      notices.length ? `\n\n${notices.join("\n")}` : ""
    }`;
    const safeOutput = truncateHead(output, {
      maxLines: TOOL_OUTPUT_MAX_LINES,
      maxBytes: TOOL_OUTPUT_MAX_BYTES,
    });

    return {
      content: [{ type: "text", text: safeOutput.content }],
      details: {
        browserId: typeof data.browserId === "string" ? data.browserId : undefined,
        snapshotId: typeof data.snapshotId === "string" ? data.snapshotId : undefined,
        tabId: optionalNumber(data.tabId),
        windowId: optionalNumber(data.windowId),
        url: typeof data.url === "string" ? data.url : undefined,
        title: typeof data.title === "string" ? data.title : undefined,
        capturedAt: typeof data.capturedAt === "string" ? data.capturedAt : undefined,
        expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : undefined,
        textMode: typeof data.textMode === "string" ? data.textMode : undefined,
        sourceTextLength,
        offset,
        returnedCharacters: consumedChars,
        returnedBytes: page.outputBytes,
        nextOffset,
        truncated: nextOffset !== undefined || page.truncated || safeOutput.truncated || sourceWasTruncated,
        truncatedBy: page.truncatedBy,
        sourceWasTruncated,
        sourceTruncationReasons,
        extraction: data.extraction,
        frameCount: optionalNumber(data.frameCount),
        usefulFrameCount: optionalNumber(data.usefulFrameCount),
        skippedNoisyFrameCount: optionalNumber(data.skippedNoisyFrameCount),
        stats: data.stats,
        outputSize: formatSize(safeOutput.outputBytes),
      },
    };
  }

  function formatTabList(
    data: JsonObject,
    selectedContext?: BrowserSelection,
  ): { text: string; tabCount: number; truncated: boolean; browserId?: string } {
    const tabs = Array.isArray(data.tabs)
      ? data.tabs.filter((value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value))
      : [];
    const browserId =
      typeof data.browserId === "string" && data.browserId ? data.browserId : selectedContext?.browserId;
    const lines = [
      `[browser] ${selectedContext?.browserLabel || oneLine(browserId, 100) || "unknown"}`,
      `[browser-id] ${oneLine(browserId, 100) || "unknown"}`,
      `[browser-tabs] ${tabs.length} tab(s)`,
      "",
    ];

    for (const tab of tabs) {
      const states = [
        tab.active === true ? "active" : "background",
        tab.pinned === true ? "pinned" : "",
        tab.muted === true ? "muted" : "",
        tab.audible === true ? "audible" : "",
        tab.discarded === true ? "discarded" : "",
        tab.readable === false ? "unreadable" : tab.readable === true ? "readable" : "",
      ].filter(Boolean);
      const lockBadge = formatTabLockBadge(tab.lock);
      const lockSuffix = lockBadge ? ` ${lockBadge}` : "";
      lines.push(
        `[tab tabId=${optionalNumber(tab.tabId) ?? "unknown"} windowId=${optionalNumber(tab.windowId) ?? "unknown"} ${states.join(" ")}]${lockSuffix} ${oneLine(tab.title, 500) || "(untitled)"}`,
        `  ${oneLine(tab.url, 2_000) || "(unknown URL)"}`,
      );
    }

    const output = truncateOutput(lines.join("\n"));
    return {
      text: output.content,
      tabCount: tabs.length,
      truncated: output.truncated,
      browserId,
    };
  }

  function formatWindowList(
    data: JsonObject,
    selectedContext?: BrowserSelection,
  ): { text: string; windowCount: number; truncated: boolean; browserId?: string } {
    const windows = Array.isArray(data.windows)
      ? data.windows.filter(
          (value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value),
        )
      : [];
    const browserId =
      typeof data.browserId === "string" && data.browserId ? data.browserId : selectedContext?.browserId;
    const lines = [
      `[browser] ${selectedContext?.browserLabel || oneLine(browserId, 100) || "unknown"}`,
      `[browser-id] ${oneLine(browserId, 100) || "unknown"}`,
      `[browser-windows] ${windows.length} window(s)`,
      "",
    ];

    for (const win of windows) {
      const id = optionalNumber(win.windowId) ?? optionalNumber(win.id) ?? "unknown";
      const type = oneLine(win.type, 30) || "normal";
      const state = oneLine(win.state, 30) || "normal";
      const tabs = Array.isArray(win.tabs)
        ? win.tabs.filter((value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value))
        : undefined;
      const tabCount = optionalNumber(win.tabCount) ?? tabs?.length;
      const flags = [
        win.focused === true ? "focused" : "",
        win.incognito === true ? "incognito" : "",
        tabCount !== undefined ? `tabs=${tabCount}` : "",
      ].filter(Boolean);

      lines.push(`[window windowId=${id} type=${type} state=${state}${flags.length ? ` ${flags.join(" ")}` : ""}]`);

      if (tabs) {
        for (const tab of tabs) {
          const states = [
            tab.active === true ? "active" : "background",
            tab.pinned === true ? "pinned" : "",
            tab.readable === false ? "unreadable" : "",
          ].filter(Boolean);
          const lockBadge = formatTabLockBadge(tab.lock);
          const lockSuffix = lockBadge ? ` ${lockBadge}` : "";
          lines.push(
            `  [tab tabId=${optionalNumber(tab.tabId) ?? "unknown"} ${states.join(" ")}]${lockSuffix} ${oneLine(tab.title, 200) || "(untitled)"}`,
            `    ${oneLine(tab.url, 1_000) || "(unknown URL)"}`,
          );
        }
      }
    }

    const output = truncateOutput(lines.join("\n"));
    return {
      text: output.content,
      windowCount: windows.length,
      truncated: output.truncated,
      browserId,
    };
  }

  return {
    boundedJson,
    tabTextToolResult,
    requiredImagePayload,
    formatTabList,
    formatWindowList,
    truncateOutput,
  };
}
