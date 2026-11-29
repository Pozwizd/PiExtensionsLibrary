import {
  DEFAULT_INTERACT_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_FOR_LOAD_TIMEOUT_MS,
  MAX_INTERACT_WAIT_TIMEOUT_MS,
  MAX_SETTLE_MS,
  MAX_WAIT_FOR_LOAD_TIMEOUT_MS,
  WAIT_FOR_LOAD_TIMEOUT_BUFFER_MS,
} from "../../extension/protocol/constants.js";
import { oneLine } from "../../extension/protocol/redaction.js";
import { BridgeError } from "../bridge-client.ts";
import {
  compactObject,
  optionalNumber,
  queryPath,
  type AdapterFormatters,
} from "../formatters.ts";
import type { SessionContextManager } from "../session-context.ts";
import type { JsonObject, PiExtensionAPI, PiExtensionContext, TypeBuilder } from "../types.ts";

const TAB_ACTIONS = [
  "open",
  "navigate",
  "reload",
  "back",
  "forward",
  "activate",
  "update",
  "close",
  "lock",
  "unlock",
  "release",
] as const;

const WINDOW_ACTIONS = ["list", "open", "focus", "close"] as const;
const WINDOW_TYPES = ["normal", "popup"] as const;
const WINDOW_STATES = ["normal", "minimized", "maximized", "fullscreen"] as const;
const INTERACT_ACTIONS = ["click", "fill", "select", "press_key", "scroll", "wait"] as const;
const SCROLL_DIRECTIONS = ["down", "up", "top", "bottom", "into_view"] as const;
const WAIT_CONDITIONS = ["selector", "text", "url", "gone"] as const;

function requireExplicitTabId(value: unknown): number {
  if (value === undefined || value === null) {
    throw new BridgeError({ errorCode: "EXPLICIT_TAB_ID_REQUIRED" });
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new BridgeError({ errorCode: "INVALID_TAB_ID" });
  }
  return parsed;
}

function optionalNonNegIntId(value: unknown, errorCode: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new BridgeError({ errorCode });
  }
  return parsed;
}

function requireWindowId(value: unknown): number {
  if (value === undefined || value === null) {
    throw new BridgeError({
      errorCode: "INVALID_WINDOW_ID",
      actionableMessage: "windowId is required and must be a non-negative integer.",
    });
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new BridgeError({ errorCode: "INVALID_WINDOW_ID" });
  }
  return parsed;
}

function requireUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new BridgeError({ errorCode: "INVALID_URL" });
  }
  return value.trim();
}

function optionalSettleMs(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_SETTLE_MS) {
    throw new BridgeError({
      errorCode: "INVALID_REQUEST",
      actionableMessage: `settleMs must be an integer between 0 and ${MAX_SETTLE_MS}.`,
    });
  }
  return parsed;
}

function optionalLoadTimeoutMs(
  defaultRequestTimeoutMs: number,
  waitForLoad: boolean | undefined,
  timeoutMs: number | undefined,
  settleMs: number | undefined = undefined,
): number | undefined {
  const extraSettle =
    typeof settleMs === "number" && Number.isFinite(settleMs) && settleMs > 0
      ? Math.min(settleMs, MAX_SETTLE_MS)
      : 0;
  if (waitForLoad === false && extraSettle <= 0) return undefined;
  const requested =
    waitForLoad === false
      ? 0
      : typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.min(timeoutMs, MAX_WAIT_FOR_LOAD_TIMEOUT_MS)
        : DEFAULT_WAIT_FOR_LOAD_TIMEOUT_MS;
  return Math.max(defaultRequestTimeoutMs, requested + extraSettle + WAIT_FOR_LOAD_TIMEOUT_BUFFER_MS + 3_000);
}

function buildCloseTabConfirmMessage(tabId: number, details?: Record<string, unknown>): string {
  const title = oneLine(details?.title, 160);
  const url = oneLine(details?.url, 240);
  const reasons: string[] = [];
  if (details?.pinned === true) reasons.push("закреплённая вкладка");
  if (details?.createdByAgent === false) reasons.push("открыта пользователем");
  if (typeof details?.reason === "string" && details.reason.trim()) {
    reasons.push(oneLine(details.reason, 120));
  }

  return [
    `Вкладка #${tabId}${title ? `: ${title}` : ""}`,
    url ? `URL: ${url}` : "",
    reasons.length ? `Защита: ${reasons.join(", ")}` : "Вкладка защищена от автоматического закрытия.",
    "Подтвердить закрытие?",
  ]
    .filter(Boolean)
    .join("\n");
}

function buildCloseWindowConfirmMessage(windowId: number, details?: Record<string, unknown>): string {
  const protectedCount = optionalNumber(details?.protectedTabCount);
  const tabCount = optionalNumber(details?.tabCount);
  const protectedTabs = Array.isArray(details?.protectedTabs)
    ? details.protectedTabs
        .filter((item): item is JsonObject => !!item && typeof item === "object" && !Array.isArray(item))
        .slice(0, 5)
        .map((tab) => {
          const id = optionalNumber(tab.tabId);
          const title = oneLine(tab.title, 100) || oneLine(tab.url, 100) || "(untitled)";
          return id !== undefined ? `  - #${id}: ${title}` : `  - ${title}`;
        })
    : [];

  return [
    `Окно #${windowId}${tabCount !== undefined ? ` (вкладок: ${tabCount})` : ""}`,
    protectedCount !== undefined
      ? `Защищённых вкладок: ${protectedCount}`
      : "Окно содержит защищённые вкладки (открытые пользователем или закреплённые).",
    ...protectedTabs,
    "Подтвердить закрытие всего окна?",
  ]
    .filter(Boolean)
    .join("\n");
}

async function closeTabWithGuardrail({
  tabId,
  force,
  signal,
  ctx,
  session,
}: {
  tabId: number;
  force: boolean | undefined;
  signal: AbortSignal | undefined;
  ctx: PiExtensionContext;
  session: SessionContextManager;
}): Promise<JsonObject> {
  try {
    return await session.callSelectedBrowser("/tabs/close", signal, ctx, {
      method: "POST",
      body: compactObject({ tabId, force }),
    });
  } catch (error) {
    if (
      error instanceof BridgeError &&
      error.errorCode === "TAB_CLOSE_PROTECTED" &&
      force === undefined &&
      ctx.hasUI
    ) {
      const confirmed = await ctx.ui.confirm(
        "Закрыть вкладку браузера?",
        buildCloseTabConfirmMessage(tabId, error.details),
      );
      if (!confirmed) {
        throw new BridgeError({
          errorCode: "TAB_CLOSE_PROTECTED",
          httpStatus: error.httpStatus,
          details: { ...(error.details ?? {}), cancelled: true },
          actionableMessage: `Closing protected tab #${tabId} was cancelled by the user.`,
        });
      }
      return session.callSelectedBrowser("/tabs/close", signal, ctx, {
        method: "POST",
        body: { tabId, force: true },
      });
    }
    throw error;
  }
}

async function closeWindowWithGuardrail({
  windowId,
  force,
  signal,
  ctx,
  session,
}: {
  windowId: number;
  force: boolean | undefined;
  signal: AbortSignal | undefined;
  ctx: PiExtensionContext;
  session: SessionContextManager;
}): Promise<JsonObject> {
  try {
    return await session.callSelectedBrowser("/windows/close", signal, ctx, {
      method: "POST",
      body: compactObject({ windowId, force }),
    });
  } catch (error) {
    if (
      error instanceof BridgeError &&
      error.errorCode === "TAB_CLOSE_PROTECTED" &&
      force === undefined &&
      ctx.hasUI
    ) {
      const confirmed = await ctx.ui.confirm(
        "Закрыть окно браузера?",
        buildCloseWindowConfirmMessage(windowId, error.details),
      );
      if (!confirmed) {
        throw new BridgeError({
          errorCode: "TAB_CLOSE_PROTECTED",
          httpStatus: error.httpStatus,
          details: { ...(error.details ?? {}), cancelled: true },
          actionableMessage: `Closing protected window #${windowId} was cancelled by the user.`,
        });
      }
      return session.callSelectedBrowser("/windows/close", signal, ctx, {
        method: "POST",
        body: { windowId, force: true },
      });
    }
    throw error;
  }
}

export function registerControlTools({
  pi,
  Type,
  session,
  formatters,
  defaultRequestTimeoutMs,
}: {
  pi: PiExtensionAPI;
  Type: TypeBuilder;
  session: SessionContextManager;
  formatters: AdapterFormatters;
  defaultRequestTimeoutMs: number;
}): void {
  pi.registerTool({
    name: "manage_browser_tab",
    label: "Manage browser tab",
    description:
      "Perform Tier 1 tab lifecycle and navigation actions in the selected Chrome profile (requires extension accessMode='tab-control' or 'full-control'): " +
      "open, navigate, reload, back, forward, activate, update (pinned/muted), close, lock, unlock, or release. " +
      "Mutating an existing tab requires an explicit tabId from list_browser_tabs or an earlier open call.",
    promptSnippet: "Open, navigate, reload, switch, update, lock, release, or close Chrome tabs",
    promptGuidelines: [
      "Prefer opening a dedicated agent tab with action='open' before navigating or running isolated browser workflows.",
      "Always pass an explicit tabId when mutating an existing tab (navigate, reload, back, forward, activate, update, close, lock, unlock).",
      "For SPA pages, pass settleMs (e.g. 1500-3000) to open/navigate/reload/back/forward instead of sleeping in bash.",
      "Do NOT spend an extra tool call on action='release' after quick operations — leases expire automatically and release on session_shutdown; call action='release' only when handing a locked tab to another concurrent Pi session or cleaning up agent-created tabs.",
    ],
    parameters: Type.Object(
      {
        action: Type.Union(
          TAB_ACTIONS.map((value) => Type.Literal(value)),
          {
            description:
              "Tab action: open | navigate | reload | back | forward | activate | update | close | lock | unlock | release.",
          },
        ),
        tabId: Type.Optional(
          Type.Integer({
            minimum: 0,
            description:
              "Explicit Chrome tab id. Required for navigate, reload, back, forward, activate, update, close, lock, unlock; optional for release.",
          }),
        ),
        url: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Target http:// or https:// URL. Required for open and navigate.",
          }),
        ),
        windowId: Type.Optional(
          Type.Integer({ minimum: 0, description: "Optional Chrome window id for action='open'." }),
        ),
        active: Type.Optional(
          Type.Boolean({ description: "Whether a newly opened tab becomes active (action='open')." }),
        ),
        pinned: Type.Optional(
          Type.Boolean({ description: "Pin/unpin state (action='open' or action='update')." }),
        ),
        muted: Type.Optional(
          Type.Boolean({ description: "Mute/unmute state (action='update')." }),
        ),
        bypassCache: Type.Optional(
          Type.Boolean({ description: "Bypass browser cache on reload (action='reload')." }),
        ),
        focusWindow: Type.Optional(
          Type.Boolean({ description: "Also focus the tab's window on activate (action='activate')." }),
        ),
        waitForLoad: Type.Optional(
          Type.Boolean({
            description: "Wait for navigation/load completion (open, navigate, reload, back, forward).",
          }),
        ),
        timeoutMs: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: MAX_WAIT_FOR_LOAD_TIMEOUT_MS,
            description: `Maximum waitForLoad timeout in milliseconds (1..${MAX_WAIT_FOR_LOAD_TIMEOUT_MS}).`,
          }),
        ),
        settleMs: Type.Optional(
          Type.Integer({
            minimum: 0,
            maximum: MAX_SETTLE_MS,
            description: `Optional post-load SPA stabilization delay in milliseconds (0..${MAX_SETTLE_MS}).`,
          }),
        ),
        group: Type.Optional(
          Type.Union([Type.Boolean(), Type.String({ minLength: 1, maxLength: 60 })], {
            description: "Place opened tab in a Chrome tab group (true for default 'Pi · <id>', false to disable, or custom title).",
          }),
        ),
        force: Type.Optional(
          Type.Boolean({
            description: "Force closing a user-opened or pinned tab without interactive confirmation (action='close').",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const action = String(params.action || "");
      let data: JsonObject;

      switch (action) {
        case "open": {
          const url = requireUrl(params.url);
          const windowId = optionalNonNegIntId(params.windowId, "INVALID_WINDOW_ID");
          const settleMs = optionalSettleMs(params.settleMs);
          data = await session.callSelectedBrowser("/tabs/open", signal, ctx, {
            method: "POST",
            body: compactObject({
              url,
              windowId,
              active: params.active,
              pinned: params.pinned,
              waitForLoad: params.waitForLoad,
              timeoutMs: params.timeoutMs,
              settleMs,
              group: params.group,
            }),
            timeoutMs: optionalLoadTimeoutMs(defaultRequestTimeoutMs, params.waitForLoad, params.timeoutMs, settleMs),
          });
          break;
        }
        case "navigate": {
          const tabId = requireExplicitTabId(params.tabId);
          const url = requireUrl(params.url);
          const settleMs = optionalSettleMs(params.settleMs);
          data = await session.callSelectedBrowser("/tabs/navigate", signal, ctx, {
            method: "POST",
            body: compactObject({
              tabId,
              url,
              waitForLoad: params.waitForLoad,
              timeoutMs: params.timeoutMs,
              settleMs,
            }),
            timeoutMs: optionalLoadTimeoutMs(defaultRequestTimeoutMs, params.waitForLoad, params.timeoutMs, settleMs),
          });
          break;
        }
        case "reload": {
          const tabId = requireExplicitTabId(params.tabId);
          const settleMs = optionalSettleMs(params.settleMs);
          data = await session.callSelectedBrowser("/tabs/reload", signal, ctx, {
            method: "POST",
            body: compactObject({
              tabId,
              bypassCache: params.bypassCache,
              waitForLoad: params.waitForLoad,
              timeoutMs: params.timeoutMs,
              settleMs,
            }),
            timeoutMs: optionalLoadTimeoutMs(defaultRequestTimeoutMs, params.waitForLoad, params.timeoutMs, settleMs),
          });
          break;
        }
        case "back":
        case "forward": {
          const tabId = requireExplicitTabId(params.tabId);
          const settleMs = optionalSettleMs(params.settleMs);
          data = await session.callSelectedBrowser("/tabs/history", signal, ctx, {
            method: "POST",
            body: compactObject({
              tabId,
              direction: action,
              waitForLoad: params.waitForLoad,
              timeoutMs: params.timeoutMs,
              settleMs,
            }),
            timeoutMs: optionalLoadTimeoutMs(defaultRequestTimeoutMs, params.waitForLoad, params.timeoutMs, settleMs),
          });
          break;
        }
        case "activate": {
          const tabId = requireExplicitTabId(params.tabId);
          data = await session.callSelectedBrowser("/tabs/activate", signal, ctx, {
            method: "POST",
            body: compactObject({
              tabId,
              focusWindow: params.focusWindow,
            }),
          });
          break;
        }
        case "update": {
          const tabId = requireExplicitTabId(params.tabId);
          if (params.pinned === undefined && params.muted === undefined) {
            throw new BridgeError({
              errorCode: "INVALID_REQUEST",
              actionableMessage: "manage_browser_tab action='update' requires at least one of pinned or muted.",
            });
          }
          data = await session.callSelectedBrowser("/tabs/update", signal, ctx, {
            method: "POST",
            body: compactObject({
              tabId,
              pinned: params.pinned,
              muted: params.muted,
            }),
          });
          break;
        }
        case "close": {
          const tabId = requireExplicitTabId(params.tabId);
          data = await closeTabWithGuardrail({
            tabId,
            force: params.force,
            signal,
            ctx,
            session,
          });
          break;
        }
        case "lock": {
          const tabId = requireExplicitTabId(params.tabId);
          data = await session.callSelectedBrowser("/tabs/lock", signal, ctx, {
            method: "POST",
            body: { tabId },
          });
          break;
        }
        case "unlock": {
          const tabId = requireExplicitTabId(params.tabId);
          data = await session.callSelectedBrowser("/tabs/unlock", signal, ctx, {
            method: "POST",
            body: { tabId },
          });
          break;
        }
        case "release": {
          const tabId = optionalNonNegIntId(params.tabId, "INVALID_TAB_ID");
          if (tabId !== undefined) {
            data = await session.callSelectedBrowser("/tabs/unlock", signal, ctx, {
              method: "POST",
              body: { tabId },
            });
          } else {
            data = await session.callSelectedBrowser("/session/release", signal, ctx, {
              method: "POST",
              body: { reason: "tool_release" },
            });
          }
          break;
        }
        default:
          throw new BridgeError({ errorCode: "INVALID_ACTION" });
      }

      return {
        content: [{ type: "text", text: formatters.boundedJson(data) }],
        details: {
          action,
          ...data,
        },
      };
    },
  });

  pi.registerTool({
    name: "manage_browser_window",
    label: "Manage browser window",
    description:
      "List, open, focus, or close Chrome windows in the selected browser profile. " +
      "Listing windows works in any active mode; open, focus, and close require accessMode='tab-control' or 'full-control'.",
    promptSnippet: "List, open, focus, or close Chrome browser windows",
    promptGuidelines: [
      "Use manage_browser_window with action='list' (optionally populate=true) to discover windowIds before focusing or closing a window.",
    ],
    parameters: Type.Object(
      {
        action: Type.Union(
          WINDOW_ACTIONS.map((value) => Type.Literal(value)),
          { description: "Window action: list | open | focus | close." },
        ),
        windowId: Type.Optional(
          Type.Integer({
            minimum: 0,
            description: "Target Chrome window id. Required for focus and close.",
          }),
        ),
        url: Type.Optional(
          Type.String({ minLength: 1, description: "Initial http:// or https:// URL for action='open'." }),
        ),
        urls: Type.Optional(
          Type.Array(Type.String({ minLength: 1 }), {
            description: "List of initial http:// or https:// URLs for action='open'.",
          }),
        ),
        type: Type.Optional(
          Type.Union(
            WINDOW_TYPES.map((value) => Type.Literal(value)),
            { description: "Window type for action='open': normal | popup." },
          ),
        ),
        focused: Type.Optional(
          Type.Boolean({ description: "Whether the window should be focused (open or focus)." }),
        ),
        incognito: Type.Optional(
          Type.Boolean({ description: "Open window in incognito mode (action='open')." }),
        ),
        state: Type.Optional(
          Type.Union(
            WINDOW_STATES.map((value) => Type.Literal(value)),
            { description: "Initial window state for action='open': normal | minimized | maximized | fullscreen." },
          ),
        ),
        populate: Type.Optional(
          Type.Boolean({ description: "Include tabs inside each window for action='list'." }),
        ),
        waitForLoad: Type.Optional(
          Type.Boolean({ description: "Wait for initial page load on action='open'." }),
        ),
        timeoutMs: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: MAX_WAIT_FOR_LOAD_TIMEOUT_MS,
            description: `Maximum waitForLoad timeout in milliseconds (1..${MAX_WAIT_FOR_LOAD_TIMEOUT_MS}).`,
          }),
        ),
        settleMs: Type.Optional(
          Type.Integer({
            minimum: 0,
            maximum: MAX_SETTLE_MS,
            description: `Optional post-load SPA stabilization delay in milliseconds (0..${MAX_SETTLE_MS}).`,
          }),
        ),
        force: Type.Optional(
          Type.Boolean({
            description: "Force closing a window containing user-opened or pinned tabs without interactive confirmation (action='close').",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const action = String(params.action || "");

      switch (action) {
        case "list": {
          const path = queryPath("/windows", {
            populate: typeof params.populate === "boolean" ? params.populate : undefined,
          });
          const data = await session.callSelectedBrowser(path, signal, ctx);
          const formatted = formatters.formatWindowList(data, session.getSelectedContext());
          return {
            content: [{ type: "text", text: formatted.text }],
            details: {
              action,
              browserId: formatted.browserId,
              windowCount: formatted.windowCount,
              truncated: formatted.truncated,
              windows: Array.isArray(data.windows) ? data.windows : [],
            },
          };
        }
        case "open": {
          const hasInitialUrl =
            (typeof params.url === "string" && params.url.trim().length > 0) ||
            (Array.isArray(params.urls) && params.urls.length > 0);
          const settleMs = optionalSettleMs(params.settleMs);
          const data = await session.callSelectedBrowser("/windows/open", signal, ctx, {
            method: "POST",
            body: compactObject({
              url: typeof params.url === "string" ? params.url.trim() : undefined,
              urls: Array.isArray(params.urls) ? params.urls : undefined,
              type: params.type,
              focused: params.focused,
              incognito: params.incognito,
              state: params.state,
              waitForLoad: params.waitForLoad,
              timeoutMs: params.timeoutMs,
              settleMs,
            }),
            timeoutMs:
              hasInitialUrl || (settleMs !== undefined && settleMs > 0)
                ? optionalLoadTimeoutMs(defaultRequestTimeoutMs, params.waitForLoad, params.timeoutMs, settleMs)
                : undefined,
          });
          return {
            content: [{ type: "text", text: formatters.boundedJson(data) }],
            details: { action, ...data },
          };
        }
        case "focus": {
          const windowId = requireWindowId(params.windowId);
          const data = await session.callSelectedBrowser("/windows/focus", signal, ctx, {
            method: "POST",
            body: compactObject({
              windowId,
              focused: params.focused,
            }),
          });
          return {
            content: [{ type: "text", text: formatters.boundedJson(data) }],
            details: { action, ...data },
          };
        }
        case "close": {
          const windowId = requireWindowId(params.windowId);
          const data = await closeWindowWithGuardrail({
            windowId,
            force: params.force,
            signal,
            ctx,
            session,
          });
          return {
            content: [{ type: "text", text: formatters.boundedJson(data) }],
            details: { action, ...data },
          };
        }
        default:
          throw new BridgeError({ errorCode: "INVALID_ACTION" });
      }
    },
  });

  pi.registerTool({
    name: "interact_with_page",
    label: "Interact with page",
    description:
      "Perform Tier 2 DOM interaction inside an explicit Chrome tab (requires extension accessMode='full-control'): " +
      "click, fill, select, press_key, scroll, or wait. Supports @eN refs from get_browser_tab_text or CSS selectors.",
    promptSnippet: "Click, fill inputs, select options, press keys, scroll, or wait for DOM changes in a Chrome tab",
    promptGuidelines: [
      "Call get_browser_tab_text first to inspect @eN element refs before clicking, filling, or selecting.",
      "Always pass explicit tabId; snapshotId is optional (omit across consecutive form fill steps on the same view, or pass it to enforce strict snapshot matching).",
      "Prefer action='wait' or settleMs over shell sleep when waiting for SPA hydration or dynamic UI updates.",
    ],
    parameters: Type.Object(
      {
        tabId: Type.Integer({
          minimum: 0,
          description: "Explicit Chrome tab id to interact with.",
        }),
        action: Type.Union(
          INTERACT_ACTIONS.map((value) => Type.Literal(value)),
          {
            description: "Interaction action: click | fill | select | press_key | scroll | wait.",
          },
        ),
        ref: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Element ref from get_browser_tab_text (e.g. '@e1' or 'e1').",
          }),
        ),
        snapshotId: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Optional snapshotId returned by get_browser_tab_text for strict ref verification.",
          }),
        ),
        selector: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Optional CSS selector fallback when ref is not supplied.",
          }),
        ),
        frameId: Type.Optional(
          Type.Integer({
            minimum: 0,
            description: "Optional Chrome frameId to scope execution.",
          }),
        ),
        value: Type.Optional(
          Type.String({
            description: "Text to enter (action='fill') or option value/label to pick (action='select').",
          }),
        ),
        key: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Key specification for action='press_key' (e.g. 'Enter', 'Escape', 'Tab', 'Control+Enter').",
          }),
        ),
        clear: Type.Optional(
          Type.Boolean({
            description: "Whether action='fill' clears existing text first (default: true).",
          }),
        ),
        submit: Type.Optional(
          Type.Boolean({
            description: "Whether action='fill' submits the input/form via Enter after filling.",
          }),
        ),
        allowSensitive: Type.Optional(
          Type.Boolean({
            description: "Explicitly allow filling password, token, or credential fields (action='fill').",
          }),
        ),
        direction: Type.Optional(
          Type.Union(
            SCROLL_DIRECTIONS.map((value) => Type.Literal(value)),
            {
              description: "Scroll direction for action='scroll': down | up | top | bottom | into_view.",
            },
          ),
        ),
        amount: Type.Optional(
          Type.Integer({
            minimum: 1,
            description: "Pixel distance for action='scroll' (down/up).",
          }),
        ),
        condition: Type.Optional(
          Type.Union(
            WAIT_CONDITIONS.map((value) => Type.Literal(value)),
            {
              description: "Wait predicate for action='wait': selector | text | url | gone.",
            },
          ),
        ),
        text: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Visible text substring to wait for when action='wait' and condition='text'.",
          }),
        ),
        urlContains: Type.Optional(
          Type.String({
            minLength: 1,
            description: "URL substring to wait for when action='wait' and condition='url'.",
          }),
        ),
        timeoutMs: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: MAX_INTERACT_WAIT_TIMEOUT_MS,
            description: `Maximum wait timeout in milliseconds for action='wait' (1..${MAX_INTERACT_WAIT_TIMEOUT_MS}).`,
          }),
        ),
        settleMs: Type.Optional(
          Type.Integer({
            minimum: 0,
            maximum: MAX_SETTLE_MS,
            description: `Optional post-action SPA stabilization delay in milliseconds (0..${MAX_SETTLE_MS}).`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const tabId = requireExplicitTabId(params.tabId);
      const action = String(params.action || "");
      if (!(INTERACT_ACTIONS as readonly string[]).includes(action)) {
        throw new BridgeError({ errorCode: "INVALID_ACTION" });
      }

      const ref = typeof params.ref === "string" && params.ref.trim() ? params.ref.trim() : undefined;
      const snapshotId =
        typeof params.snapshotId === "string" && params.snapshotId.trim() ? params.snapshotId.trim() : undefined;
      const selector =
        typeof params.selector === "string" && params.selector.trim() ? params.selector.trim() : undefined;
      const frameId = optionalNonNegIntId(params.frameId, "INVALID_REQUEST");
      const settleMs = optionalSettleMs(params.settleMs);

      if ((action === "click" || action === "fill" || action === "select") && !ref && !selector) {
        throw new BridgeError({
          errorCode: "INVALID_REQUEST",
          actionableMessage: `interact_with_page action='${action}' requires ref or selector.`,
        });
      }
      if ((action === "fill" || action === "select") && typeof params.value !== "string") {
        throw new BridgeError({
          errorCode: "INVALID_REQUEST",
          actionableMessage: `interact_with_page action='${action}' requires a string value.`,
        });
      }
      if (action === "press_key" && (typeof params.key !== "string" || !params.key.trim())) {
        throw new BridgeError({
          errorCode: "INVALID_REQUEST",
          actionableMessage: "interact_with_page action='press_key' requires a non-empty key.",
        });
      }

      const condition =
        typeof params.condition === "string"
          ? params.condition
          : action === "wait"
            ? selector
              ? "selector"
              : typeof params.text === "string" && params.text
                ? "text"
                : typeof params.urlContains === "string" && params.urlContains
                  ? "url"
                  : undefined
            : undefined;
      if (action === "wait" && (!condition || !(WAIT_CONDITIONS as readonly string[]).includes(condition))) {
        throw new BridgeError({
          errorCode: "INVALID_REQUEST",
          actionableMessage:
            "interact_with_page action='wait' requires condition (selector|text|url|gone) or one of selector, text, urlContains.",
        });
      }

      const waitTimeout =
        action === "wait"
          ? Math.min(
              typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
                ? params.timeoutMs
                : DEFAULT_INTERACT_WAIT_TIMEOUT_MS,
              MAX_INTERACT_WAIT_TIMEOUT_MS,
            )
          : 0;
      const requestTimeoutMs = Math.max(defaultRequestTimeoutMs, waitTimeout + (settleMs ?? 0) + 5_000);

      const data = await session.callSelectedBrowser("/tab/interact", signal, ctx, {
        method: "POST",
        body: compactObject({
          tabId,
          action,
          ref,
          snapshotId,
          selector,
          frameId,
          value: params.value,
          key: typeof params.key === "string" ? params.key.trim() : undefined,
          clear: params.clear,
          submit: params.submit,
          allowSensitive: params.allowSensitive,
          direction: params.direction,
          amount: optionalNumber(params.amount),
          condition,
          text: typeof params.text === "string" ? params.text : undefined,
          urlContains: typeof params.urlContains === "string" ? params.urlContains : undefined,
          timeoutMs: action === "wait" ? waitTimeout : optionalNumber(params.timeoutMs),
          settleMs,
        }),
        timeoutMs: requestTimeoutMs,
      });

      return {
        content: [{ type: "text", text: formatters.boundedJson(data) }],
        details: {
          action,
          ...data,
        },
      };
    },
  });
}
