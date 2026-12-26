import { randomBytes } from "node:crypto";
import { ACCESS_MODES } from "../extension/protocol/constants.js";
import { oneLine } from "../extension/protocol/redaction.js";
import { actionableBridgeError, BridgeError, type BridgeClient } from "./bridge-client.ts";
import {
  appendPathQuery,
  errorMessage,
  formatTabLockBadge,
  optionalNumber,
  requiredNonNegativeInteger,
} from "./formatters.ts";
import type {
  AccessMode,
  AdapterBrowserDescriptor,
  BridgeRuntimeInfo,
  BrowserSelection,
  JsonObject,
  OriginPolicySummary,
  PiExtensionAPI,
  PiExtensionContext,
} from "./types.ts";
import { runBrowserSetup } from "./onboarding.ts";

export const CONTEXT_ENTRY_TYPE = "chrome-network-inspector-context";
const LEGACY_CONTEXT_ENTRY_TYPE = "chrome-browser-context-v1";
const SESSION_RELEASE_TIMEOUT_MS = 3_000;

function parseAccessMode(value: unknown, enabledFallback: boolean): AccessMode {
  if (typeof value === "string" && (ACCESS_MODES as readonly string[]).includes(value)) {
    return value as AccessMode;
  }
  return enabledFallback ? "read-only" : "off";
}

function parseOriginPolicySummary(value: unknown): OriginPolicySummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as JsonObject;
  const mode = record.mode === "allowlist" ? "allowlist" : "denylist";
  const protectedCount = optionalNumber(record.protectedCount) ?? 0;
  const allowedCount = optionalNumber(record.allowedCount) ?? 0;
  return { mode, protectedCount, allowedCount };
}

export function parseBrowsers(data: JsonObject): AdapterBrowserDescriptor[] {
  if (!Array.isArray(data.browsers)) return [];
  return data.browsers
    .filter((value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value))
    .map((value) => {
      const enabledFlag = value.enabled === true;
      const accessMode = parseAccessMode(value.accessMode, enabledFlag);
      const capabilities = Array.isArray(value.capabilities)
        ? value.capabilities.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : [];
      return {
        browserId: typeof value.browserId === "string" ? value.browserId : "",
        label: oneLine(value.label, 100) || "Chromium",
        product: oneLine(value.product, 40) || "Chromium",
        context: (value.context === "incognito" ? "incognito" : "regular") as "regular" | "incognito",
        connected: value.connected === true,
        enabled: accessMode !== "off",
        accessMode,
        capabilities,
        originPolicySummary: parseOriginPolicySummary(value.originPolicySummary),
        extensionId: typeof value.extensionId === "string" ? value.extensionId : undefined,
        extensionVersion: typeof value.extensionVersion === "string" ? value.extensionVersion : undefined,
      };
    })
    .filter((browser) => !!browser.browserId && browser.connected);
}

export type CallSelectedBrowserOptions = {
  method?: "GET" | "POST";
  body?: Record<string, unknown>;
  useSelectedTab?: boolean;
  explicitTabId?: number;
  timeoutMs?: number;
};

export type SessionContextManager = {
  getClientId: () => string;
  getSelectedContext: () => BrowserSelection | undefined;
  setBrowserStatus: (ctx: PiExtensionContext) => void;
  restoreSelection: (ctx: PiExtensionContext) => void;
  getBrowsers: (signal?: AbortSignal) => Promise<AdapterBrowserDescriptor[]>;
  selectExplicitContext: (
    browserId: string,
    tabId: number | undefined,
    ctx: PiExtensionContext,
    signal?: AbortSignal,
  ) => Promise<BrowserSelection>;
  chooseBrowserContext: (
    ctx: PiExtensionContext,
    signal?: AbortSignal,
    force?: boolean,
  ) => Promise<BrowserSelection>;
  callSelectedBrowser: (
    path: string,
    signal: AbortSignal | undefined,
    ctx: PiExtensionContext,
    options?: CallSelectedBrowserOptions,
  ) => Promise<JsonObject>;
  releaseSession: (reason?: string, signal?: AbortSignal) => Promise<void>;
  registerLifecycleAndCommands: () => void;
};

export function createSessionContext({
  pi,
  bridgeClient,
  ensureBridgeRunning,
  getBridgeToken,
  getBridgeRuntimeInfo,
}: {
  pi: PiExtensionAPI;
  bridgeClient: BridgeClient;
  ensureBridgeRunning: (signal?: AbortSignal) => Promise<void>;
  getBridgeToken?: () => Promise<string>;
  getBridgeRuntimeInfo?: () => BridgeRuntimeInfo;
}): SessionContextManager {
  let selectedContext: BrowserSelection | undefined;
  let clientId = `${process.pid}:${randomBytes(16).toString("hex")}`;
  let selectionPromise: Promise<BrowserSelection> | undefined;

  function getClientId(): string {
    return clientId;
  }

  function getSelectedContext(): BrowserSelection | undefined {
    return selectedContext;
  }

  function setBrowserStatus(ctx: PiExtensionContext): void {
    if (!ctx.hasUI) return;
    if (!selectedContext) {
      ctx.ui.setStatus("chrome-browser", ctx.ui.theme.fg("dim", "browser: auto"));
      return;
    }
    const modeTag = selectedContext.accessMode ? ` [${selectedContext.accessMode}]` : "";
    const tab = selectedContext.tabTitle ? ` › ${oneLine(selectedContext.tabTitle, 32)}` : " › active tab";
    ctx.ui.setStatus(
      "chrome-browser",
      ctx.ui.theme.fg("accent", `browser: ${oneLine(selectedContext.browserLabel, 28)}${modeTag}${tab}`),
    );
  }

  async function getBrowsers(signal?: AbortSignal): Promise<AdapterBrowserDescriptor[]> {
    return parseBrowsers(await bridgeClient.callBridge("/browsers", signal, { clientId }));
  }

  function storeSelection(selection: BrowserSelection, ctx: PiExtensionContext, persist: boolean): BrowserSelection {
    selectedContext = selection;
    if (persist) pi.appendEntry(CONTEXT_ENTRY_TYPE, selection);
    setBrowserStatus(ctx);
    return selection;
  }

  async function selectExplicitContext(
    browserId: string,
    tabId: number | undefined,
    ctx: PiExtensionContext,
    signal?: AbortSignal,
  ): Promise<BrowserSelection> {
    const browsers = await getBrowsers(signal);
    const browser = browsers.find((item) => item.browserId === browserId);
    if (!browser) throw new BridgeError({ errorCode: "BROWSER_NOT_CONNECTED" });
    if (!browser.enabled) throw new BridgeError({ errorCode: "ACCESS_DISABLED" });

    if (tabId === undefined) {
      return storeSelection(
        {
          browserId: browser.browserId,
          browserLabel: browser.label,
          accessMode: browser.accessMode,
        },
        ctx,
        true,
      );
    }

    const data = await bridgeClient.callBridge("/tabs", signal, {
      browserId: browser.browserId,
      clientId,
    });
    const tabs = Array.isArray(data.tabs)
      ? data.tabs.filter((value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value))
      : [];
    const tab = tabs.find((item) => optionalNumber(item.tabId) === tabId);
    if (!tab) throw new BridgeError({ errorCode: "TAB_NOT_FOUND" });

    return storeSelection(
      {
        browserId: browser.browserId,
        browserLabel: browser.label,
        accessMode: browser.accessMode,
        tabId,
        tabTitle: oneLine(tab.title, 200),
        windowId: optionalNumber(tab.windowId),
      },
      ctx,
      true,
    );
  }

  async function chooseBrowserContext(
    ctx: PiExtensionContext,
    signal?: AbortSignal,
    force = false,
  ): Promise<BrowserSelection> {
    if (selectionPromise) return selectionPromise;
    const promise = (async () => {
      const browsers = await getBrowsers(signal);
      if (browsers.length === 0) throw new BridgeError({ errorCode: "EXTENSION_NOT_CONNECTED" });

      if (!force && selectedContext) {
        const selectedBrowser = browsers.find((browser) => browser.browserId === selectedContext?.browserId);
        if (!selectedBrowser) throw new BridgeError({ errorCode: "BROWSER_NOT_CONNECTED" });
        if (!selectedBrowser.enabled) throw new BridgeError({ errorCode: "ACCESS_DISABLED" });
        selectedContext = {
          ...selectedContext,
          browserLabel: selectedBrowser.label,
          accessMode: selectedBrowser.accessMode,
        };
        setBrowserStatus(ctx);
        return selectedContext;
      }

      const enabledBrowsers = browsers.filter((browser) => browser.enabled);
      if (enabledBrowsers.length === 0) throw new BridgeError({ errorCode: "ACCESS_DISABLED" });

      if (!force && enabledBrowsers.length === 1) {
        return storeSelection(
          {
            browserId: enabledBrowsers[0].browserId,
            browserLabel: enabledBrowsers[0].label,
            accessMode: enabledBrowsers[0].accessMode,
          },
          ctx,
          false,
        );
      }

      if (!ctx.hasUI) throw new BridgeError({ errorCode: "BROWSER_SELECTION_REQUIRED" });

      const browserOptions = enabledBrowsers.map(
        (browser) =>
          `${browser.label} [${browser.accessMode}] · ${browser.product}${
            browser.context === "incognito" ? " · incognito" : ""
          } · ${browser.browserId.slice(0, 8)}`,
      );
      const browserChoice = await ctx.ui.select("Выберите браузерный профиль", browserOptions);
      if (!browserChoice) throw new BridgeError({ errorCode: "BROWSER_SELECTION_CANCELLED" });
      const browser = enabledBrowsers[browserOptions.indexOf(browserChoice)];
      if (!browser) throw new BridgeError({ errorCode: "BROWSER_SELECTION_CANCELLED" });

      const tabData = await bridgeClient.callBridge("/tabs", signal, {
        browserId: browser.browserId,
        clientId,
      });
      const tabs = Array.isArray(tabData.tabs)
        ? tabData.tabs.filter(
            (value): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value),
          )
        : [];
      const followActive = "Активная вкладка — следовать фокусу браузера";
      const tabOptions = [
        followActive,
        ...tabs.map((tab) => {
          const title = oneLine(tab.title, 90) || "(без заголовка)";
          const active = tab.active === true ? "● " : "";
          const lock = formatTabLockBadge(tab.lock);
          const lockSuffix = lock ? ` ${lock}` : "";
          return `${active}${title}${lockSuffix} · window ${optionalNumber(tab.windowId) ?? "?"} · tab ${optionalNumber(tab.tabId) ?? "?"}`;
        }),
      ];
      const tabChoice = await ctx.ui.select(`Выберите вкладку · ${browser.label} [${browser.accessMode}]`, tabOptions);
      if (!tabChoice) throw new BridgeError({ errorCode: "BROWSER_SELECTION_CANCELLED" });
      if (tabChoice === followActive) {
        return storeSelection(
          {
            browserId: browser.browserId,
            browserLabel: browser.label,
            accessMode: browser.accessMode,
          },
          ctx,
          true,
        );
      }

      const tab = tabs[tabOptions.indexOf(tabChoice) - 1];
      if (!tab) throw new BridgeError({ errorCode: "BROWSER_SELECTION_CANCELLED" });
      return storeSelection(
        {
          browserId: browser.browserId,
          browserLabel: browser.label,
          accessMode: browser.accessMode,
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
    ctx: PiExtensionContext,
    options: CallSelectedBrowserOptions = {},
  ): Promise<JsonObject> {
    const selection = await chooseBrowserContext(ctx, signal);
    const resolvedTabId =
      options.explicitTabId !== undefined
        ? options.explicitTabId
        : options.useSelectedTab
          ? selection.tabId
          : undefined;

    if (options.body !== undefined) {
      const bodyPayload: Record<string, unknown> = { ...options.body };
      if (resolvedTabId !== undefined && bodyPayload.tabId === undefined) {
        bodyPayload.tabId = resolvedTabId;
      }
      return bridgeClient.callBridge(path, signal, {
        method: options.method ?? "POST",
        body: bodyPayload,
        browserId: selection.browserId,
        clientId,
        timeoutMs: options.timeoutMs,
      });
    }

    const targetedPath =
      resolvedTabId !== undefined ? appendPathQuery(path, { tabId: resolvedTabId }) : path;
    return bridgeClient.callBridge(targetedPath, signal, {
      method: options.method ?? "GET",
      browserId: selection.browserId,
      clientId,
      timeoutMs: options.timeoutMs,
    });
  }

  function restoreSelection(ctx: PiExtensionContext): void {
    selectedContext = undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (
        entry.type !== "custom" ||
        (entry.customType !== CONTEXT_ENTRY_TYPE && entry.customType !== LEGACY_CONTEXT_ENTRY_TYPE) ||
        !entry.data ||
        typeof entry.data !== "object"
      ) {
        continue;
      }
      const data = entry.data as Record<string, unknown>;
      if (typeof data.browserId !== "string" || typeof data.browserLabel !== "string") continue;
      const accessMode =
        typeof data.accessMode === "string" && (ACCESS_MODES as readonly string[]).includes(data.accessMode)
          ? (data.accessMode as AccessMode)
          : undefined;
      selectedContext = {
        browserId: data.browserId,
        browserLabel: data.browserLabel,
        accessMode,
        tabId: optionalNumber(data.tabId),
        tabTitle: typeof data.tabTitle === "string" ? data.tabTitle : undefined,
        windowId: optionalNumber(data.windowId),
      };
    }
    setBrowserStatus(ctx);
  }

  async function releaseSession(reason = "session_shutdown", signal?: AbortSignal): Promise<void> {
    try {
      await bridgeClient.callBridge("/session/release", signal, {
        method: "POST",
        body: { reason },
        clientId,
        timeoutMs: SESSION_RELEASE_TIMEOUT_MS,
      });
    } catch {
      // Best-effort cleanup on shutdown; ignore unreachable bridge or disconnected browsers.
    }
  }

  function registerLifecycleAndCommands(): void {
    pi.registerCommand("browser", {
      description: "Select browser/tab or run setup: /browser [setup | <browserId> [tabId]]",
      handler: async (args, ctx) => {
        try {
          const parts = args.trim().split(/\s+/).filter(Boolean);
          const subcommand = parts[0]?.toLowerCase();
          if (subcommand === "setup" || subcommand === "onboard") {
            if (!getBridgeToken || !getBridgeRuntimeInfo) {
              throw new Error("Browser setup is unavailable without bridge runtime configuration.");
            }
            const setup = await runBrowserSetup({
              ensureBridgeRunning,
              getBridgeToken,
              getBridgeRuntimeInfo,
              bridgeClient,
              clientId,
            });
            ctx.ui.notify(setup.message, "info");
            return;
          }
          if (parts.length > 0) {
            const tabId =
              parts[1] === undefined ? undefined : requiredNonNegativeInteger(Number(parts[1]), "tabId");
            await selectExplicitContext(parts[0], tabId, ctx);
          } else {
            await chooseBrowserContext(ctx, undefined, true);
          }
        } catch (error) {
          const code = error instanceof BridgeError ? error.errorCode : errorMessage(error);
          if (code !== "BROWSER_SELECTION_CANCELLED") {
            ctx.ui.notify(actionableBridgeError(error), "error");
          }
        }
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

    pi.on("session_shutdown", async () => {
      await releaseSession("session_shutdown");
    });
  }

  return {
    getClientId,
    getSelectedContext,
    setBrowserStatus,
    restoreSelection,
    getBrowsers,
    selectExplicitContext,
    chooseBrowserContext,
    callSelectedBrowser,
    releaseSession,
    registerLifecycleAndCommands,
  };
}
