import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatSize,
  truncateHead,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { oneLine } from "./display-utils.mjs";

const DEFAULT_BRIDGE_HTTP_URL = "http://127.0.0.1:17374";
const BRIDGE_HTTP_URL = process.env.CHROME_AGENT_BRIDGE_URL ?? DEFAULT_BRIDGE_HTTP_URL;
const REQUEST_TIMEOUT_MS = readPositiveInteger(process.env.CHROME_AGENT_BRIDGE_TIMEOUT_MS, 23_000);
const PAGE_TEXT_MAX_BYTES = 42 * 1024;
const TOOL_OUTPUT_MAX_BYTES = 48 * 1024;
const TOOL_OUTPUT_MAX_LINES = 2_000;
const BRIDGE_PROTOCOL_VERSION = 4;
const BRIDGE_START_TIMEOUT_MS = 6_000;
const BRIDGE_SERVER_PATH = fileURLToPath(new URL("./bridge/server.mjs", import.meta.url));
const BRIDGE_TOKEN_FILE =
  process.env.CHROME_AGENT_BRIDGE_TOKEN_FILE ?? join(homedir(), ".pi", "agent", "chrome-network-inspector", "bridge-token");
const BRIDGE_AUTOSTART =
  process.env.CHROME_AGENT_BRIDGE_AUTOSTART !== "0" && BRIDGE_HTTP_URL === DEFAULT_BRIDGE_HTTP_URL;

let cachedBridgeToken: string | undefined;
let bridgeStartPromise: Promise<void> | undefined;
let bridgeLastVerifiedAt = 0;

type JsonObject = Record<string, unknown>;

type BrowserDescriptor = {
  browserId: string;
  label: string;
  product: string;
  context: string;
  connected: boolean;
  enabled: boolean;
};

type BrowserSelection = {
  browserId: string;
  browserLabel: string;
  tabId?: number;
  tabTitle?: string;
  windowId?: number;
};

function readPositiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function bridgeUrl(path: string) {
  const base = BRIDGE_HTTP_URL.endsWith("/") ? BRIDGE_HTTP_URL : `${BRIDGE_HTTP_URL}/`;
  return new URL(path.replace(/^\//, ""), base);
}

function nodeErrorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code || "") : "";
}

async function getBridgeToken() {
  if (cachedBridgeToken) return cachedBridgeToken;
  const configured = String(process.env.CHROME_AGENT_BRIDGE_TOKEN || "").trim();
  if (configured) {
    if (configured.length < 32 || configured.length > 512) {
      throw new Error("CHROME_AGENT_BRIDGE_TOKEN must contain between 32 and 512 characters.");
    }
    cachedBridgeToken = configured;
    return configured;
  }

  try {
    const existing = (await readFile(BRIDGE_TOKEN_FILE, "utf8")).trim();
    if (existing.length < 32 || existing.length > 512) throw new Error("BRIDGE_TOKEN_FILE_INVALID");
    cachedBridgeToken = existing;
    return existing;
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") throw error;
  }

  const generated = randomBytes(32).toString("hex");
  await mkdir(dirname(BRIDGE_TOKEN_FILE), { recursive: true, mode: 0o700 });
  try {
    await writeFile(BRIDGE_TOKEN_FILE, `${generated}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(BRIDGE_TOKEN_FILE, 0o600).catch(() => {});
    cachedBridgeToken = generated;
    return generated;
  } catch (error) {
    if (nodeErrorCode(error) !== "EEXIST") throw error;
    const existing = (await readFile(BRIDGE_TOKEN_FILE, "utf8")).trim();
    if (existing.length < 32 || existing.length > 512) throw new Error("BRIDGE_TOKEN_FILE_INVALID");
    cachedBridgeToken = existing;
    return existing;
  }
}

async function probeBridge(token: string, signal?: AbortSignal) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 900);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetch(bridgeUrl("/status"), {
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: controller.signal,
    });
    if (response.status === 401) throw new Error("BRIDGE_AUTH_FAILED");
    if (!response.ok) return false;
    const status = (await response.json().catch(() => null)) as JsonObject | null;
    if (status?.bridgeProtocolVersion !== BRIDGE_PROTOCOL_VERSION) throw new Error("BRIDGE_UPDATE_REQUIRED");
    bridgeLastVerifiedAt = Date.now();
    return true;
  } catch (error) {
    if (signal?.aborted) throw new Error("Browser page request was cancelled.");
    if (error instanceof Error && ["BRIDGE_AUTH_FAILED", "BRIDGE_UPDATE_REQUIRED"].includes(error.message)) throw error;
    return false;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error("Browser page request was cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

async function ensureBridgeRunning(signal?: AbortSignal) {
  if (Date.now() - bridgeLastVerifiedAt < 2_000) return;
  const token = await getBridgeToken();
  if (await probeBridge(token, signal)) return;
  if (!BRIDGE_AUTOSTART) return;

  if (!bridgeStartPromise) {
    bridgeStartPromise = (async () => {
      const child = spawn(process.execPath, [BRIDGE_SERVER_PATH], {
        cwd: dirname(BRIDGE_SERVER_PATH),
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: {
          ...process.env,
          CHROME_AGENT_BRIDGE_TOKEN: token,
          CHROME_AGENT_BRIDGE_TOKEN_FILE: BRIDGE_TOKEN_FILE,
        },
      });
      child.once("error", () => {});
      child.unref();

      const deadline = Date.now() + BRIDGE_START_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (await probeBridge(token, signal)) return;
        await sleep(150, signal);
      }
      throw new Error(`Bridge did not start within ${BRIDGE_START_TIMEOUT_MS}ms.`);
    })().finally(() => {
      bridgeStartPromise = undefined;
    });
  }
  await bridgeStartPromise;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function actionableBridgeError(message: string) {
  const guidance: Record<string, string> = {
    EXTENSION_NOT_CONNECTED:
      "Chrome extension did not reconnect within 10 seconds. Open its popup once to wake it, confirm pairing/access, and retry; the bridge itself does not need manual startup.",
    EXTENSION_DISCONNECTED: "The selected browser extension disconnected while processing the request. Re-enable it and retry.",
    BROWSER_NOT_CONNECTED: "The browser selected for this pi session is no longer connected. Run /browser to choose another browser.",
    BROWSER_SELECTION_REQUIRED: "Multiple browsers are connected. Run /browser in interactive mode or select a browserId explicitly.",
    BROWSER_SELECTION_CANCELLED: "Browser selection was cancelled.",
    EXTENSION_TIMEOUT: "Chrome extension did not answer before the bridge timeout.",
    BRIDGE_AUTH_REQUIRED: "Browser bridge authentication is required. Pair the Chrome extension with the local token.",
    BRIDGE_AUTH_FAILED: "Browser bridge rejected the pairing token. Update the token in the Chrome extension popup.",
    BRIDGE_UPDATE_REQUIRED: "The running browser bridge is an older incompatible version. Stop it once and retry so pi can start the updated bridge.",
    ACCESS_DISABLED: "Browser page access is disabled. Enable the toggle in Agent Page Text Access.",
    NO_ACTIVE_TAB: "Chrome has no readable active tab.",
    NO_READABLE_ACTIVE_TAB: "The focused surface is an AWS helper page and no safe AWS Console tab was found in that window.",
    UNSUPPORTED_PAGE: "The selected tab is restricted and cannot be read (for example, a chrome:// page).",
    TAB_NOT_FOUND: "The selected browser tab no longer exists. Run /browser to choose another tab.",
    SELECTED_TAB_NOT_ACTIVE: "The selected background tab cannot be captured as a screenshot. Activate it in its browser window or run /browser and follow the active tab.",
    NETWORK_CAPTURE_OWNED: "This browser capture belongs to another pi session. Stop it from that session, wait for its TTL, or start a capture in another browser profile.",
    PI_CLIENT_ID_REQUIRED: "The bridge requires a pi session identity for network capture operations.",
    INVALID_TAB_ID: "Chrome tabId must be a non-negative integer.",
    SNAPSHOT_EXPIRED: "The browser snapshot expired. Read the tab again without snapshotId to create a new snapshot.",
    SNAPSHOT_TAB_MISMATCH: "The snapshot belongs to a different browser tab.",
    SNAPSHOT_NOT_OWNED: "The browser snapshot belongs to another pi process/session. Create a new snapshot in this session.",
  };

  return guidance[message] ?? message;
}

async function callBridge(
  path: string,
  signal?: AbortSignal,
  options: { method?: "GET" | "POST"; browserId?: string; clientId?: string } = {},
): Promise<JsonObject> {
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await ensureBridgeRunning(signal);
    const token = await getBridgeToken();
    const targetUrl = bridgeUrl(path);
    if (options.browserId) targetUrl.searchParams.set("browserId", options.browserId);
    const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${token}` };
    if (options.clientId) headers["x-pi-client-id"] = options.clientId;
    const response = await fetch(targetUrl, {
      method: options.method ?? "GET",
      headers,
      signal: controller.signal,
    });
    const body = await response.text();
    let json: unknown;

    try {
      json = body ? JSON.parse(body) : {};
    } catch {
      throw new Error(`Bridge returned invalid JSON (HTTP ${response.status}).`);
    }

    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new Error(`Bridge returned an invalid response (HTTP ${response.status}).`);
    }

    const data = json as JsonObject;
    if (!response.ok || data.ok !== true) {
      const raw = typeof data.error === "string" ? data.error : `BRIDGE_HTTP_${response.status}`;
      throw new Error(actionableBridgeError(raw));
    }

    return data;
  } catch (error) {
    if (signal?.aborted) {
      throw new Error("Browser page request was cancelled.");
    }
    if (timedOut) {
      throw new Error(`Bridge request timed out after ${REQUEST_TIMEOUT_MS}ms.`);
    }
    if (error instanceof TypeError) {
      bridgeLastVerifiedAt = 0;
      throw new Error(
        `Cannot reach the browser bridge at ${BRIDGE_HTTP_URL}. Automatic startup failed; run npm start --prefix chrome-network-inspector/bridge once for diagnostics.`,
      );
    }
    if (error instanceof Error) throw new Error(actionableBridgeError(error.message));
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}

function optionalNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function requiredNonNegativeInteger(value: unknown, name: string) {
  if (!Number.isInteger(value) || Number(value) < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return Number(value);
}

function requiredImagePayload(data: JsonObject) {
  const imageData = typeof data.data === "string" ? data.data : "";
  const mimeType = typeof data.mimeType === "string" ? data.mimeType : "";
  if (!imageData || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mimeType)) {
    throw new Error("Bridge returned an invalid or unsupported image payload.");
  }
  return { imageData, mimeType };
}

function utf8Prefix(value: string, maxBytes: number) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return value;

  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

function boundedJson(value: unknown) {
  const raw = JSON.stringify(value, null, 2);
  const output = truncateHead(raw, {
    maxLines: TOOL_OUTPUT_MAX_LINES,
    maxBytes: TOOL_OUTPUT_MAX_BYTES,
  });
  if (!output.firstLineExceedsLimit) return output.content;
  return `${utf8Prefix(raw, TOOL_OUTPUT_MAX_BYTES - 100)}\n[output truncated at ${formatSize(TOOL_OUTPUT_MAX_BYTES)}]`;
}

function appendPathQuery(path: string, values: Record<string, string | number | boolean | undefined>) {
  const url = new URL(path, "http://bridge.local");
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
  }
  return `${url.pathname}${url.search}`;
}

function queryPath(path: string, values: Record<string, string | number | boolean | undefined>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") query.set(key, String(value));
  }
  const encoded = query.toString();
  return encoded ? `${path}?${encoded}` : path;
}

function tabTextToolResult(data: JsonObject) {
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
    notices.push(`[output truncated; call again with snapshotId=${String(data.snapshotId)} and offset=${nextOffset}]`);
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
    content: [{ type: "text" as const, text: safeOutput.content }],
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

export default function chromeActiveTabText(pi: ExtensionAPI) {
  const CONTEXT_ENTRY_TYPE = "chrome-browser-context-v1";
  let selectedContext: BrowserSelection | undefined;
  let clientId = randomBytes(16).toString("hex");
  let selectionPromise: Promise<BrowserSelection> | undefined;

  function setBrowserStatus(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (!selectedContext) {
      ctx.ui.setStatus("chrome-browser", ctx.ui.theme.fg("dim", "browser: auto"));
      return;
    }
    const tab = selectedContext.tabTitle ? ` › ${oneLine(selectedContext.tabTitle, 32)}` : " › active tab";
    ctx.ui.setStatus(
      "chrome-browser",
      ctx.ui.theme.fg("accent", `browser: ${oneLine(selectedContext.browserLabel, 28)}${tab}`),
    );
  }

  function parseBrowsers(data: JsonObject): BrowserDescriptor[] {
    if (!Array.isArray(data.browsers)) return [];
    return data.browsers
      .filter((value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value))
      .map((value) => ({
        browserId: typeof value.browserId === "string" ? value.browserId : "",
        label: oneLine(value.label, 100) || "Chromium",
        product: oneLine(value.product, 40) || "Chromium",
        context: value.context === "incognito" ? "incognito" : "regular",
        connected: value.connected === true,
        enabled: value.enabled === true,
      }))
      .filter((browser) => !!browser.browserId && browser.connected);
  }

  async function getBrowsers(signal?: AbortSignal) {
    return parseBrowsers(await callBridge("/browsers", signal, { clientId }));
  }

  async function storeSelection(selection: BrowserSelection, ctx: ExtensionContext, persist: boolean) {
    selectedContext = selection;
    if (persist) pi.appendEntry(CONTEXT_ENTRY_TYPE, selection);
    setBrowserStatus(ctx);
    return selection;
  }

  async function selectExplicitContext(
    browserId: string,
    tabId: number | undefined,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ) {
    const browsers = await getBrowsers(signal);
    const browser = browsers.find((item) => item.browserId === browserId);
    if (!browser) throw new Error("BROWSER_NOT_CONNECTED");
    if (!browser.enabled) throw new Error("ACCESS_DISABLED");
    if (tabId === undefined) {
      return storeSelection({ browserId: browser.browserId, browserLabel: browser.label }, ctx, true);
    }

    const data = await callBridge("/tabs", signal, { browserId: browser.browserId, clientId });
    const tabs = Array.isArray(data.tabs)
      ? data.tabs.filter((value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value))
      : [];
    const tab = tabs.find((item) => optionalNumber(item.tabId) === tabId);
    if (!tab) throw new Error("TAB_NOT_FOUND");
    return storeSelection(
      {
        browserId: browser.browserId,
        browserLabel: browser.label,
        tabId,
        tabTitle: oneLine(tab.title, 200),
        windowId: optionalNumber(tab.windowId),
      },
      ctx,
      true,
    );
  }

  async function chooseBrowserContext(ctx: ExtensionContext, signal?: AbortSignal, force = false): Promise<BrowserSelection> {
    if (selectionPromise) return selectionPromise;
    const promise = (async () => {
      const browsers = await getBrowsers(signal);
      if (browsers.length === 0) throw new Error("EXTENSION_NOT_CONNECTED");

      if (!force && selectedContext) {
        const selectedBrowser = browsers.find((browser) => browser.browserId === selectedContext?.browserId);
        if (!selectedBrowser) throw new Error("BROWSER_NOT_CONNECTED");
        if (!selectedBrowser.enabled) throw new Error("ACCESS_DISABLED");
        selectedContext.browserLabel = selectedBrowser.label;
        setBrowserStatus(ctx);
        return selectedContext;
      }

      const enabledBrowsers = browsers.filter((browser) => browser.enabled);
      if (enabledBrowsers.length === 0) throw new Error("ACCESS_DISABLED");
      if (!force && enabledBrowsers.length === 1) {
        return storeSelection(
          { browserId: enabledBrowsers[0].browserId, browserLabel: enabledBrowsers[0].label },
          ctx,
          false,
        );
      }
      if (!ctx.hasUI || ctx.mode !== "tui") throw new Error("BROWSER_SELECTION_REQUIRED");

      const browserOptions = enabledBrowsers.map((browser) =>
        `${browser.label} · ${browser.product}${browser.context === "incognito" ? " · incognito" : ""} · ${browser.browserId.slice(0, 8)}`,
      );
      const browserChoice = await ctx.ui.select("Выберите браузерный профиль", browserOptions);
      if (!browserChoice) throw new Error("BROWSER_SELECTION_CANCELLED");
      const browser = enabledBrowsers[browserOptions.indexOf(browserChoice)];
      if (!browser) throw new Error("BROWSER_SELECTION_CANCELLED");

      const tabData = await callBridge("/tabs", signal, { browserId: browser.browserId, clientId });
      const tabs = Array.isArray(tabData.tabs)
        ? tabData.tabs.filter((value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value))
        : [];
      const followActive = "Активная вкладка — следовать фокусу браузера";
      const tabOptions = [
        followActive,
        ...tabs.map((tab) => {
          const title = oneLine(tab.title, 90) || "(без заголовка)";
          const active = tab.active === true ? "● " : "";
          return `${active}${title} · window ${optionalNumber(tab.windowId) ?? "?"} · tab ${optionalNumber(tab.tabId) ?? "?"}`;
        }),
      ];
      const tabChoice = await ctx.ui.select(`Выберите вкладку · ${browser.label}`, tabOptions);
      if (!tabChoice) throw new Error("BROWSER_SELECTION_CANCELLED");
      if (tabChoice === followActive) {
        return storeSelection({ browserId: browser.browserId, browserLabel: browser.label }, ctx, true);
      }
      const tab = tabs[tabOptions.indexOf(tabChoice) - 1];
      if (!tab) throw new Error("BROWSER_SELECTION_CANCELLED");
      return storeSelection(
        {
          browserId: browser.browserId,
          browserLabel: browser.label,
          tabId: optionalNumber(tab.tabId),
          tabTitle: oneLine(tab.title, 200),
          windowId: optionalNumber(tab.windowId),
        },
        ctx,
        true,
      );
    })();
    selectionPromise = promise;
    try {
      return await promise;
    } finally {
      if (selectionPromise === promise) selectionPromise = undefined;
    }
  }

  async function callSelectedBrowser(
    path: string,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
    options: { method?: "GET" | "POST"; useSelectedTab?: boolean } = {},
  ) {
    const selection = await chooseBrowserContext(ctx, signal);
    const targetedPath = options.useSelectedTab && selection.tabId !== undefined
      ? appendPathQuery(path, { tabId: selection.tabId })
      : path;
    return callBridge(targetedPath, signal, {
      method: options.method,
      browserId: selection.browserId,
      clientId,
    });
  }

  function restoreSelection(ctx: ExtensionContext) {
    selectedContext = undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== CONTEXT_ENTRY_TYPE || !entry.data || typeof entry.data !== "object") continue;
      const data = entry.data as Record<string, unknown>;
      if (typeof data.browserId !== "string" || typeof data.browserLabel !== "string") continue;
      selectedContext = {
        browserId: data.browserId,
        browserLabel: data.browserLabel,
        tabId: optionalNumber(data.tabId),
        tabTitle: typeof data.tabTitle === "string" ? data.tabTitle : undefined,
        windowId: optionalNumber(data.windowId),
      };
    }
    setBrowserStatus(ctx);
  }

  pi.registerCommand("browser", {
    description: "Выбрать браузер и вкладку: /browser или /browser <browserId> [tabId]",
    handler: async (args, ctx) => {
      try {
        const parts = args.trim().split(/\s+/).filter(Boolean);
        if (parts.length > 0) {
          const tabId = parts[1] === undefined ? undefined : requiredNonNegativeInteger(Number(parts[1]), "tabId");
          await selectExplicitContext(parts[0], tabId, ctx);
        } else {
          await chooseBrowserContext(ctx, undefined, true);
        }
      } catch (error) {
        if (errorMessage(error) !== "BROWSER_SELECTION_CANCELLED") {
          ctx.ui.notify(actionableBridgeError(errorMessage(error)), "error");
        }
      }
    },
  });

  pi.registerTool({
    name: "select_browser_context",
    label: "Select browser context",
    description:
      "Select a connected browser profile by browserId and optionally pin one of its tabIds for this pi session. " +
      "Use get_agent_access_status to discover browserIds and list_browser_tabs after selecting a browser to discover tabIds.",
    promptSnippet: "Select the browser profile and optional tab used by browser tools",
    promptGuidelines: [
      "Use select_browser_context when multiple browsers are connected and interactive /browser selection is unavailable.",
    ],
    parameters: Type.Object(
      {
        browserId: Type.String({ minLength: 1, maxLength: 100, description: "Browser id returned by get_agent_access_status." }),
        tabId: Type.Optional(Type.Integer({ minimum: 0, description: "Optional tab id in that browser. Omit to follow its active tab." })),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const selection = await selectExplicitContext(params.browserId, params.tabId, ctx, signal);
      return {
        content: [{ type: "text", text: `Selected browser context: ${selection.browserLabel}${selection.tabTitle ? ` › ${selection.tabTitle}` : " › active tab"}` }],
        details: selection,
      };
    },
  });

  pi.on("session_start", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId?.() || randomBytes(16).toString("hex");
    clientId = `${process.pid}:${sessionId}`;
    restoreSelection(ctx);
    void ensureBridgeRunning().catch((error) => {
      if (ctx.hasUI) ctx.ui.notify(`Chrome bridge auto-start failed: ${errorMessage(error)}`, "warning");
    });
  });

  pi.on("session_tree", (_event, ctx) => {
    restoreSelection(ctx);
  });

  pi.registerTool({
    name: "get_active_tab_text",
    label: "Read active browser tab",
    description:
      "Read an accessibility-style text outline from the selected browser context. Output is bounded to 48KB. " +
      "Use offset to continue when nextOffset is returned.",
    promptSnippet: "Read the visible structure and text of the active Chrome tab",
    promptGuidelines: [
      "Use get_active_tab_text when the user asks you to inspect the page currently open in Chrome; use nextOffset to continue a truncated result.",
    ],
    parameters: Type.Object(
      {
        offset: Type.Optional(
          Type.Integer({ minimum: 0, description: "Character offset at which to start reading page text." }),
        ),
        maxChars: Type.Optional(
          Type.Integer({
            minimum: 1_000,
            maximum: 100_000,
            description: "Maximum snapshot characters to return before the 48KB output safety limit. Default: 40000.",
          }),
        ),
        snapshotId: Type.Optional(
          Type.String({ description: "Snapshot id returned by an earlier call. Reuse it with offset for stable pagination." }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const path = queryPath("/tab/text", {
        offset: params.offset ?? 0,
        maxChars: params.maxChars ?? 40_000,
        snapshotId: params.snapshotId,
      });
      return tabTextToolResult(await callSelectedBrowser(path, signal, ctx, { useSelectedTab: true }));
    },
  });

  pi.registerTool({
    name: "list_browser_tabs",
    label: "List readable browser tabs",
    description:
      "List readable tabs in the selected browser profile with stable tab ids, window ids, sanitized URLs, titles, and active/discarded state. " +
      "Use get_browser_tab_text with a returned tabId to read a specific tab without changing Chrome focus.",
    promptSnippet: "List readable Chrome tabs before inspecting a non-active tab",
    promptGuidelines: [
      "Use list_browser_tabs when the user asks about a Chrome tab that may not currently be active.",
    ],
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
      const data = await callSelectedBrowser("/tabs", signal, ctx);
      const tabs = Array.isArray(data.tabs)
        ? data.tabs.filter((value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value))
        : [];
      const lines = [
        `[browser] ${selectedContext?.browserLabel || oneLine(data.browserId, 100) || "unknown"}`,
        `[browser-id] ${oneLine(data.browserId, 100) || selectedContext?.browserId || "unknown"}`,
        `[browser-tabs] ${tabs.length} readable tab(s)`,
        "",
      ];
      for (const tab of tabs) {
        const states = [
          tab.active === true ? "active" : "background",
          tab.pinned === true ? "pinned" : "",
          tab.audible === true ? "audible" : "",
          tab.discarded === true ? "discarded" : "",
        ].filter(Boolean);
        lines.push(
          `[tab tabId=${optionalNumber(tab.tabId) ?? "unknown"} windowId=${optionalNumber(tab.windowId) ?? "unknown"} ${states.join(" ")}] ${oneLine(tab.title, 500) || "(untitled)"}`,
          `  ${oneLine(tab.url, 2_000) || "(unknown URL)"}`,
        );
      }
      const output = truncateHead(lines.join("\n"), {
        maxLines: TOOL_OUTPUT_MAX_LINES,
        maxBytes: TOOL_OUTPUT_MAX_BYTES,
      });
      return {
        content: [{ type: "text", text: output.content }],
        details: {
          browserId: typeof data.browserId === "string" ? data.browserId : selectedContext?.browserId,
          tabCount: tabs.length,
          truncated: output.truncated,
        },
      };
    },
  });

  pi.registerTool({
    name: "get_browser_tab_text",
    label: "Read selected browser tab",
    description:
      "Read an accessibility-style text snapshot from a specific tab in the selected browser profile. Returns a short-lived snapshotId for stable pagination. " +
      "Use offset with the same snapshotId to continue without re-reading a changing page.",
    promptSnippet: "Read a specific Chrome tab by tabId using a stable short-lived snapshot",
    promptGuidelines: [
      "Call list_browser_tabs before get_browser_tab_text when the target tabId is unknown.",
      "When get_browser_tab_text returns nextOffset, reuse both snapshotId and nextOffset to continue the same frozen snapshot.",
    ],
    parameters: Type.Object(
      {
        tabId: Type.Integer({ minimum: 0, description: "Chrome tab id returned by list_browser_tabs." }),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset in the frozen snapshot." })),
        maxChars: Type.Optional(
          Type.Integer({
            minimum: 1_000,
            maximum: 100_000,
            description: "Maximum snapshot characters before the 48KB output safety limit. Default: 40000.",
          }),
        ),
        snapshotId: Type.Optional(
          Type.String({ description: "Snapshot id returned by an earlier call for this tab." }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const path = queryPath("/tab/text", {
        tabId: requiredNonNegativeInteger(params.tabId, "tabId"),
        offset: params.offset ?? 0,
        maxChars: params.maxChars ?? 40_000,
        snapshotId: params.snapshotId,
      });
      return tabTextToolResult(await callSelectedBrowser(path, signal, ctx));
    },
  });

  pi.registerTool({
    name: "get_active_tab_images",
    label: "List active browser tab images",
    description:
      "List images in the active Chrome tab with frame/index selectors, alt text, captions, sanitized source URLs, dimensions, and page positions. " +
      "Use get_active_tab_image with the returned frameId and index to inspect an image.",
    promptSnippet: "List images embedded in the active Chrome tab",
    promptGuidelines: [
      "Use get_active_tab_images when important instructions, diagrams, or code may be embedded in page images rather than HTML text.",
    ],
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
      const data = await callSelectedBrowser("/get_active_tab_images", signal, ctx, { useSelectedTab: true });
      const images = Array.isArray(data.images)
        ? data.images.filter((value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value))
        : [];
      const lines = [
        `[browser-tab] ${oneLine(data.title, 500) || "(untitled)"}`,
        `[url] ${oneLine(data.url, 2_000) || "(unknown)"}`,
        `[images] returned ${images.length} of ${optionalNumber(data.imageCount) ?? images.length}`,
        "",
      ];

      for (const image of images) {
        const frameId = optionalNumber(image.frameId) ?? 0;
        const index = optionalNumber(image.index) ?? 0;
        const natural = `${optionalNumber(image.naturalWidth) ?? 0}x${optionalNumber(image.naturalHeight) ?? 0}`;
        const display = `${optionalNumber(image.displayWidth) ?? 0}x${optionalNumber(image.displayHeight) ?? 0}`;
        const position = `${optionalNumber(image.pageX) ?? 0},${optionalNumber(image.pageY) ?? 0}`;
        const label = oneLine(image.alt, 240) || oneLine(image.caption, 240) || oneLine(image.title, 240) || "(unlabelled)";
        const source = oneLine(image.src, 600) || "(no source)";
        lines.push(
          `[image frameId=${frameId} index=${index}] ${label} | natural=${natural} display=${display} page=${position} visible=${image.visible === true} inViewport=${image.inViewport === true}`,
          `  src: ${source}`,
        );
      }

      if (data.truncated === true) lines.push("", "[image inventory truncated by the Chrome extension]");
      const output = truncateHead(lines.join("\n"), {
        maxLines: TOOL_OUTPUT_MAX_LINES,
        maxBytes: TOOL_OUTPUT_MAX_BYTES,
      });
      return {
        content: [{ type: "text", text: output.content }],
        details: {
          url: typeof data.url === "string" ? data.url : undefined,
          title: typeof data.title === "string" ? data.title : undefined,
          imageCount: optionalNumber(data.imageCount),
          returnedImageCount: images.length,
          truncated: data.truncated === true || output.truncated,
        },
      };
    },
  });

  pi.registerTool({
    name: "get_active_tab_image",
    label: "Read active browser tab image",
    description:
      "Fetch one image embedded in the active Chrome tab and return it as an image attachment. " +
      "Call get_active_tab_images first and pass its frameId and index. Images are limited to 12MB and PNG/JPEG/WebP/GIF.",
    promptSnippet: "Inspect a selected image embedded in the active Chrome tab",
    promptGuidelines: [
      "Use get_active_tab_image after get_active_tab_images when page instructions or code are shown only in an image.",
    ],
    parameters: Type.Object(
      {
        frameId: Type.Integer({ minimum: 0, description: "Frame identifier returned by get_active_tab_images." }),
        index: Type.Integer({ minimum: 0, description: "Image index returned by get_active_tab_images." }),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const frameId = requiredNonNegativeInteger(params.frameId, "frameId");
      const index = requiredNonNegativeInteger(params.index, "index");
      const query = new URLSearchParams({ frameId: String(frameId), index: String(index) });
      const data = await callSelectedBrowser(`/get_active_tab_image?${query}`, signal, ctx, { useSelectedTab: true });
      const { imageData, mimeType } = requiredImagePayload(data);
      const description = [
        `[browser-image] frameId=${frameId} index=${index}`,
        `[tab] ${oneLine(data.title, 500) || "(untitled)"}`,
        `[alt] ${oneLine(data.alt, 1_000) || "(none)"}`,
        `[dimensions] ${optionalNumber(data.width) ?? 0}x${optionalNumber(data.height) ?? 0}`,
        `[size] ${formatSize(optionalNumber(data.byteLength) ?? Buffer.byteLength(imageData, "base64"))}`,
      ].join("\n");
      return {
        content: [
          { type: "text", text: description },
          { type: "image", data: imageData, mimeType },
        ],
        details: {
          url: typeof data.url === "string" ? data.url : undefined,
          title: typeof data.title === "string" ? data.title : undefined,
          frameId,
          index,
          mimeType,
          byteLength: optionalNumber(data.byteLength),
        },
      };
    },
  });

  pi.registerTool({
    name: "capture_active_tab",
    label: "Capture active browser tab",
    description:
      "Capture the currently visible area of the active Chrome tab as a PNG image. " +
      "This is read-only and captures only the active tab viewport, not the full desktop or hidden page areas.",
    promptSnippet: "Capture the visible viewport of the active Chrome tab",
    promptGuidelines: [
      "Use capture_active_tab when visual layout or a currently visible image cannot be understood from get_active_tab_text.",
    ],
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
      const data = await callSelectedBrowser("/capture_active_tab", signal, ctx, { useSelectedTab: true });
      const { imageData, mimeType } = requiredImagePayload(data);
      const description = [
        `[browser-screenshot] ${oneLine(data.title, 500) || "(untitled)"}`,
        `[url] ${oneLine(data.url, 2_000) || "(unknown)"}`,
        `[size] ${formatSize(optionalNumber(data.byteLength) ?? Buffer.byteLength(imageData, "base64"))}`,
      ].join("\n");
      return {
        content: [
          { type: "text", text: description },
          { type: "image", data: imageData, mimeType },
        ],
        details: {
          url: typeof data.url === "string" ? data.url : undefined,
          title: typeof data.title === "string" ? data.title : undefined,
          mimeType,
          byteLength: optionalNumber(data.byteLength),
        },
      };
    },
  });

  pi.registerTool({
    name: "start_active_tab_network_capture",
    label: "Start browser network capture",
    description:
      "Start an explicit in-memory Chrome DevTools Network capture for the currently active tab. " +
      "Captures HTTP request/response metadata, request and textual response bodies, cookie metadata, SSE messages, and WebSocket frames. " +
      "Chrome shows a debugging banner while capture is active. Existing captured data is replaced. " +
      "Capture auto-stops at its TTL, when the tab closes, or when it navigates to another origin.",
    promptSnippet: "Start explicit HTTP/SSE/WebSocket capture for the active Chrome tab",
    promptGuidelines: [
      "Use start_active_tab_network_capture before asking the user to perform the browser action whose request must be inspected.",
    ],
    parameters: Type.Object(
      {
        maxRequests: Type.Optional(
          Type.Integer({ minimum: 10, maximum: 2_000, description: "Maximum retained requests. Default: 500." }),
        ),
        maxBodyBytes: Type.Optional(
          Type.Integer({
            minimum: 16 * 1024,
            maximum: 2 * 1024 * 1024,
            description: "Maximum captured bytes per request or textual response body. Default: 524288.",
          }),
        ),
        captureTtlMs: Type.Optional(
          Type.Integer({
            minimum: 60_000,
            maximum: 3_600_000,
            description: "Absolute capture lifetime in milliseconds. Default: 600000 (10 minutes).",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const path = queryPath("/network/start", {
        maxRequests: params.maxRequests,
        maxBodyBytes: params.maxBodyBytes,
        captureTtlMs: params.captureTtlMs,
      });
      const data = await callSelectedBrowser(path, signal, ctx, { method: "POST", useSelectedTab: true });
      return {
        content: [
          {
            type: "text",
            text: `${boundedJson(data)}\n\nCapture is active. Ask the user to submit the browser request, then call get_active_tab_network_requests.`,
          },
        ],
        details: {
          captureId: typeof data.captureId === "string" ? data.captureId : undefined,
          active: data.active === true,
          startedAt: typeof data.startedAt === "string" ? data.startedAt : undefined,
          expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : undefined,
        },
      };
    },
  });

  pi.registerTool({
    name: "get_active_tab_network_capture_status",
    label: "Browser network capture status",
    description: "Return active-tab network capture state and retained request count.",
    promptSnippet: "Check active Chrome tab network-capture state",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
      const data = await callSelectedBrowser("/network/status", signal, ctx);
      return { content: [{ type: "text", text: boundedJson(data) }], details: data };
    },
  });

  pi.registerTool({
    name: "get_active_tab_network_requests",
    label: "List browser network requests",
    description:
      "List bounded summaries of requests captured from the active Chrome tab, including method, sanitized URL, status, protocol, " +
      "request/response format, body sizes, cookie counts, SSE/WebSocket item counts, and request ids for detailed inspection.",
    promptSnippet: "List captured HTTP/SSE/WebSocket exchanges from the active Chrome tab",
    promptGuidelines: [
      "After the user performs a captured browser action, use get_active_tab_network_requests to identify the relevant exchange, then inspect it with get_active_tab_network_exchange.",
    ],
    parameters: Type.Object(
      {
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Filtered-list offset. Default: 0." })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "Maximum summaries. Default: 100." })),
        urlContains: Type.Optional(Type.String({ description: "Case-insensitive URL substring filter." })),
        method: Type.Optional(Type.String({ description: "Optional HTTP method filter, for example POST." })),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const path = queryPath("/network/requests", {
        offset: params.offset,
        limit: params.limit,
        urlContains: params.urlContains,
        method: params.method,
      });
      const data = await callSelectedBrowser(path, signal, ctx);
      return {
        content: [{ type: "text", text: boundedJson(data) }],
        details: {
          captureId: typeof data.captureId === "string" ? data.captureId : undefined,
          active: data.active === true,
          filteredCount: optionalNumber(data.filteredCount),
          returnedCount: optionalNumber(data.returnedCount),
          nextOffset: optionalNumber(data.nextOffset),
        },
      };
    },
  });

  pi.registerTool({
    name: "get_active_tab_network_exchange",
    label: "Inspect browser network exchange",
    description:
      "Inspect one captured browser exchange by id. Returns request method/URL/headers/body/cookies and response status/headers/body/MIME/protocol/timing/security, " +
      "plus SSE messages or WebSocket frames. Output is bounded to 48KB. Sensitive values are redacted unless includeSensitive=true; " +
      "unsupported body formats are omitted with bodyOmittedReason rather than returned raw.",
    promptSnippet: "Inspect one captured browser request and response in detail",
    promptGuidelines: [
      "Set get_active_tab_network_exchange includeSensitive=true only when the user explicitly asks to expose cookie values, authorization headers, tokens, or other credentials; otherwise keep redaction enabled.",
    ],
    parameters: Type.Object(
      {
        id: Type.String({ description: "Request id returned by get_active_tab_network_requests, for example req-12." }),
        includeBodies: Type.Optional(
          Type.Boolean({ description: "Include captured request/response bodies and stream payloads. Default: true." }),
        ),
        includeSensitive: Type.Optional(
          Type.Boolean({
            description: "Return raw cookie values, auth headers, sensitive URL parameters, and secret-like body fields. Default: false.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const path = queryPath("/network/exchange", {
        id: params.id,
        includeBodies: params.includeBodies,
        includeSensitive: params.includeSensitive,
      });
      const data = await callSelectedBrowser(path, signal, ctx);
      return {
        content: [{ type: "text", text: boundedJson(data) }],
        details: {
          captureId:
            data.capture && typeof data.capture === "object" && !Array.isArray(data.capture)
              ? (data.capture as JsonObject).captureId
              : undefined,
          summary: data.summary,
          sensitive: params.includeSensitive === true,
        },
      };
    },
  });

  pi.registerTool({
    name: "stop_active_tab_network_capture",
    label: "Stop browser network capture",
    description: "Stop Chrome DevTools network capture. Already captured exchanges remain available in memory until a new capture starts or the extension service worker is unloaded.",
    promptSnippet: "Stop active Chrome tab network capture",
    promptGuidelines: [
      "Use stop_active_tab_network_capture after collecting the requested browser exchange so the Chrome debugger is not left attached.",
    ],
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
      const data = await callSelectedBrowser("/network/stop", signal, ctx, { method: "POST" });
      return { content: [{ type: "text", text: boundedJson(data) }], details: data };
    },
  });

  pi.registerTool({
    name: "get_agent_access_status",
    label: "Browser access status",
    description: "Check whether the local browser router is reachable and list connected browser profiles plus this pi session's selected context.",
    promptSnippet: "Diagnose local Chrome page-access connectivity",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_toolCallId, _params, signal) {
      let status: JsonObject;

      try {
        const data = await callBridge("/status", signal);
        status = {
          bridgeReachable: true,
          bridgeUrl: BRIDGE_HTTP_URL,
          pairingTokenFile: BRIDGE_TOKEN_FILE,
          autoStart: BRIDGE_AUTOSTART,
          connected: data.connected === true,
          enabled: data.enabled === true,
          browserCount: optionalNumber(data.browserCount) ?? 0,
          browsers: Array.isArray(data.browsers) ? data.browsers : [],
          selectedContext,
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        status = {
          bridgeReachable: false,
          bridgeUrl: BRIDGE_HTTP_URL,
          pairingTokenFile: BRIDGE_TOKEN_FILE,
          autoStart: BRIDGE_AUTOSTART,
          connected: false,
          enabled: false,
          browserCount: 0,
          browsers: [],
          selectedContext,
          error: errorMessage(error),
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
        details: status,
      };
    },
  });
}
