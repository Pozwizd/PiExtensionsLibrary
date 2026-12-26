import { DEFAULT_HTTP_PORT } from "../extension/protocol/constants.js";
import { extractErrorCode } from "../extension/protocol/errors.js";
import { oneLine } from "../extension/protocol/redaction.js";
import type { JsonObject } from "./types.ts";

const DEFAULT_BRIDGE_HTTP_URL = `http://127.0.0.1:${DEFAULT_HTTP_PORT}`;
const DEFAULT_REQUEST_TIMEOUT_MS = 23_000;

const ERROR_GUIDANCE: Record<string, string> = {
  ACCESS_DISABLED:
    "Browser access is disabled (accessMode=off). Open the Chrome extension popup and switch access mode to 'read-only' or 'tab-control'.",
  CONTROL_MODE_REQUIRED:
    "Tab and window management requires 'tab-control' mode. Open the Chrome extension popup and switch access mode from 'read-only' to 'tab-control'.",
  ORIGIN_BLOCKED:
    "This origin is blocked by the extension's Protected Origins / Allowlist policy. Update the origin policy in the Chrome extension popup if you trust this site.",
  SCHEME_BLOCKED:
    "This URL scheme is blocked for security. Only http:// and https:// URLs are allowed (chrome://, file://, javascript:, data:, etc. are denied).",
  TAB_LOCKED_BY_OTHER_SESSION:
    "This tab is locked by another Pi session. Wait for that session to release it, choose another tab, or unlock it from the owning session.",
  TAB_CLOSE_PROTECTED:
    "Closing a user-opened or pinned tab/window requires explicit confirmation (force: true).",
  EXPLICIT_TAB_ID_REQUIRED:
    "This action requires an explicit tabId. Call list_browser_tabs first and pass the target tabId.",
  BROWSER_SELECTION_REQUIRED:
    "Multiple browsers are connected. Run /browser or call select_browser_context with an explicit browserId.",
  BROWSER_SELECTION_CANCELLED: "Browser selection was cancelled.",
  BROWSER_UPDATE_REQUIRED:
    "The connected Chrome extension uses an older incompatible protocol version. Run /browser setup to sync updated files, Reload the extension in chrome://extensions, and retry.",
  BRIDGE_UPDATE_REQUIRED:
    "The running browser bridge is an older incompatible version. Stop it once and retry so Pi can start the updated bridge.",
  NOT_FOUND:
    "The requested bridge HTTP endpoint was not found. An older bridge process may still be running without this route — stop the running bridge process and retry.",
  SCREENSHOT_READBACK_FAILED:
    "Chrome could not read pixels for the screenshot (window may be minimized, occluded, or off-screen). Call manage_browser_tab with action='activate' and focusWindow=true, unminimize the Chrome window, or use get_browser_tab_text.",
  SCREENSHOT_CAPTURE_FAILED:
    "Chrome failed to capture a screenshot of the active tab. Ensure the browser window is visible and focused, or use get_browser_tab_text.",
  EXTENSION_NOT_CONNECTED:
    "Chrome extension did not reconnect within 10 seconds. Run /browser setup if not yet installed, or open the extension popup once to wake it, confirm pairing/access, and retry.",
  EXTENSION_DISCONNECTED:
    "The selected browser extension disconnected while processing the request. Re-enable it and retry.",
  BROWSER_NOT_CONNECTED:
    "The browser selected for this Pi session is no longer connected. Run /browser to choose another browser.",
  BROWSER_NOT_FOUND:
    "The requested browser profile was not found. Run get_agent_access_status or /browser to choose a connected browser.",
  EXTENSION_TIMEOUT: "Chrome extension did not answer before the bridge timeout.",
  PAGE_LOAD_TIMEOUT:
    "The page did not finish loading before timeoutMs elapsed. Retry with a larger timeoutMs or set waitForLoad=false.",
  ACTION_RATE_LIMITED:
    "Too many browser control mutations in a short window. Pause briefly and retry.",
  AGENT_TAB_QUOTA_EXCEEDED:
    "This Pi session reached its maximum number of open agent-managed tabs. Close or release unused tabs before opening new ones.",
  SNAPSHOT_EXPIRED:
    "The browser snapshot expired. Read the tab again without snapshotId to create a new snapshot.",
  SNAPSHOT_NOT_FOUND:
    "The browser snapshot was not found or expired. Read the tab again without snapshotId to create a new snapshot.",
  SNAPSHOT_TAB_MISMATCH: "The snapshot belongs to a different browser tab.",
  SNAPSHOT_NOT_OWNED:
    "The browser snapshot belongs to another Pi session. Create a new snapshot in this session.",
  BRIDGE_AUTH_REQUIRED:
    "Browser bridge authentication is required. Pair the Chrome extension with the local token.",
  UNAUTHORIZED:
    "Browser bridge authentication failed. Confirm the pairing token matches between Pi and the Chrome extension.",
  BRIDGE_AUTH_FAILED:
    "Browser bridge rejected the pairing token. Update the token in the Chrome extension popup.",
  AUTH_FAILED:
    "Browser bridge rejected the pairing token. Update the token in the Chrome extension popup.",
  BRIDGE_UNAVAILABLE: "The local browser bridge is currently unavailable.",
  SSRF_BLOCKED:
    "Image fetch was blocked by SSRF protection (loopback or private network destination).",
  UNSUPPORTED_PAGE:
    "The selected tab is restricted and cannot be read (for example, a chrome:// page).",
  UNREADABLE_TAB_URL:
    "The selected tab URL is restricted and cannot be accessed.",
  RESTRICTED_TAB_URL:
    "The selected tab URL is restricted and cannot be accessed.",
  NO_ACTIVE_TAB: "Chrome has no readable active tab.",
  NO_READABLE_ACTIVE_TAB:
    "The focused surface is an internal/helper page and no readable tab was found in that window.",
  NO_READABLE_TAB: "No readable tab was found in the selected browser.",
  TAB_NOT_FOUND:
    "The selected browser tab no longer exists. Run list_browser_tabs or /browser to choose another tab.",
  WINDOW_NOT_FOUND:
    "The requested browser window no longer exists. Call manage_browser_window with action='list' to inspect open windows.",
  SELECTED_TAB_NOT_ACTIVE:
    "The selected background tab cannot be captured as a screenshot. Activate it first or follow the active tab.",
  TAB_DISCARDED:
    "The target tab is discarded (unloaded by Chrome Memory Saver) and cannot be inspected until woken up. Activate or reload it first with manage_browser_tab (action='activate' or action='reload').",
  NETWORK_CAPTURE_OWNED:
    "This browser network capture belongs to another Pi session. Stop it from that session, wait for its TTL, or use another browser profile.",
  NETWORK_CAPTURE_NOT_ACTIVE: "Network capture is not active on this browser.",
  PI_CLIENT_ID_REQUIRED: "The bridge requires a Pi session identity (x-pi-client-id) for this operation.",
  MISSING_CLIENT_ID: "The bridge requires a Pi session identity (x-pi-client-id) for this operation.",
  INVALID_TAB_ID: "Chrome tabId must be a non-negative integer.",
  INVALID_WINDOW_ID: "Chrome windowId must be a non-negative integer.",
  INVALID_URL: "A valid http:// or https:// URL is required.",
  INVALID_IMAGE_SELECTOR: "Image selector requires non-negative integer frameId and index.",
  INVALID_TEXT_RANGE: "Invalid page text range (check offset and maxChars bounds).",
  INVALID_ACTION: "Unsupported or invalid browser control action.",
  NETWORK_REQUEST_ID_REQUIRED: "A captured network request id is required.",
  NETWORK_EXCHANGE_NOT_FOUND: "The requested network exchange was not found in the active capture.",
  IMAGE_NOT_FOUND: "The requested image was not found in the tab.",
  IMAGE_TOO_LARGE: "The requested image exceeds the 12MB size limit.",
  UNSUPPORTED_IMAGE_TYPE: "Unsupported image format (only PNG, JPEG, WebP, and GIF are supported).",
  PAYLOAD_TOO_LARGE: "Request payload exceeds the maximum bridge HTTP body size.",
  ORIGIN_NOT_ALLOWED: "Bridge rejected the HTTP Host or Origin header.",
  FULL_CONTROL_MODE_REQUIRED:
    "The browser profile is not in Full Control mode. Click the Chrome extension icon and switch mode to 'Полный' (Full Control) to enable page interaction.",
  ELEMENT_NOT_FOUND:
    "The requested target element was not found. Call get_browser_tab_text to inspect fresh @eN element refs or verify the CSS selector and frameId.",
  ELEMENT_NOT_INTERACTABLE:
    "The matched element is hidden, disabled, read-only, or incompatible with this action.",
  STALE_ELEMENT_REF:
    "The @eN element reference is stale (page re-rendered or navigated). Call get_browser_tab_text again to obtain fresh refs.",
  SENSITIVE_FIELD_BLOCKED:
    "Filling password, token, or credential fields is blocked by default. Re-run with allowSensitive=true only when explicitly intended.",
  WAIT_CONDITION_TIMEOUT:
    "The page did not satisfy the wait condition within timeoutMs. Increase timeoutMs or verify the condition.",
};

function enrichGuidance(errorCode: string, baseGuidance: string, details?: Record<string, unknown>): string {
  if (!details) return baseGuidance;
  const parts: string[] = [baseGuidance];

  if (errorCode === "ORIGIN_BLOCKED" && typeof details.origin === "string" && details.origin) {
    parts.push(`Blocked origin: ${oneLine(details.origin, 160)}.`);
  }
  if (errorCode === "SCHEME_BLOCKED" && typeof details.scheme === "string" && details.scheme) {
    parts.push(`Blocked scheme: ${oneLine(details.scheme, 40)}.`);
  }
  if (errorCode === "TAB_LOCKED_BY_OTHER_SESSION") {
    const owner = typeof details.ownerClientId === "string" ? oneLine(details.ownerClientId, 80) : "";
    const expiresAt = typeof details.expiresAt === "string" ? oneLine(details.expiresAt, 60) : "";
    const meta = [owner ? `owner=${owner}` : "", expiresAt ? `expiresAt=${expiresAt}` : ""].filter(Boolean);
    if (meta.length) parts.push(`(${meta.join(", ")})`);
  }
  if (errorCode === "AGENT_TAB_QUOTA_EXCEEDED" && typeof details.limit === "number") {
    parts.push(`Limit: ${details.limit} tabs.`);
  }
  if (errorCode === "ACTION_RATE_LIMITED" && typeof details.retryAfterMs === "number") {
    parts.push(`Retry after ~${details.retryAfterMs}ms.`);
  }
  return parts.join(" ");
}

export function actionableBridgeError(error: unknown): string {
  if (error instanceof BridgeError) {
    return error.actionableMessage;
  }

  let errorCode = "";
  let fallbackMessage = "";
  let details: Record<string, unknown> | undefined;

  if (typeof error === "string") {
    fallbackMessage = error;
    errorCode = Object.hasOwn(ERROR_GUIDANCE, error) ? error : extractErrorCode(error);
  } else if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.actionableMessage === "string" && record.actionableMessage) {
      return record.actionableMessage;
    }
    if (record.details && typeof record.details === "object" && !Array.isArray(record.details)) {
      details = record.details as Record<string, unknown>;
    }
    fallbackMessage =
      (typeof record.message === "string" && record.message) ||
      (typeof record.error === "string" && record.error) ||
      (typeof record.errorCode === "string" && record.errorCode) ||
      String(error);
    errorCode =
      (typeof record.errorCode === "string" && record.errorCode) ||
      (Object.hasOwn(ERROR_GUIDANCE, fallbackMessage) ? fallbackMessage : extractErrorCode(record));
  } else {
    fallbackMessage = String(error);
  }

  const guidance = ERROR_GUIDANCE[errorCode];
  if (guidance) {
    return enrichGuidance(errorCode, guidance, details);
  }
  return fallbackMessage || errorCode || "Unknown browser bridge error.";
}

export type BridgeErrorOptions = {
  errorCode: string;
  rawError?: string;
  httpStatus?: number;
  details?: Record<string, unknown>;
  actionableMessage?: string;
};

export class BridgeError extends Error {
  readonly errorCode: string;
  readonly rawError: string;
  readonly httpStatus?: number;
  readonly details?: Record<string, unknown>;
  readonly actionableMessage: string;

  constructor(options: BridgeErrorOptions) {
    const errorCode = options.errorCode || "INTERNAL_ERROR";
    const rawError = options.rawError ?? errorCode;
    const actionableMessage =
      options.actionableMessage ??
      actionableBridgeError({
        errorCode,
        error: rawError,
        message: rawError,
        details: options.details,
      });
    super(actionableMessage);
    this.name = "BridgeError";
    this.errorCode = errorCode;
    this.rawError = rawError;
    this.httpStatus = options.httpStatus;
    this.details = options.details;
    this.actionableMessage = actionableMessage;
  }
}

export type CallBridgeOptions = {
  method?: "GET" | "POST";
  body?: Record<string, unknown>;
  browserId?: string;
  clientId?: string;
  timeoutMs?: number;
};

export type BridgeClientConfig = {
  getBridgeToken: () => Promise<string>;
  ensureBridgeRunning: (signal?: AbortSignal) => Promise<void>;
  bridgeUrl?: string;
  requestTimeoutMs?: number;
  onNetworkFailure?: () => void;
};

export type BridgeClient = {
  callBridge: (path: string, signal?: AbortSignal, options?: CallBridgeOptions) => Promise<JsonObject>;
  bridgeUrl: string;
  requestTimeoutMs: number;
};

function resolveTargetUrl(baseUrl: string, path: string): URL {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(path.replace(/^\//, ""), normalizedBase);
}

export function createBridgeClient(config: BridgeClientConfig): BridgeClient {
  const baseBridgeUrl = config.bridgeUrl ?? DEFAULT_BRIDGE_HTTP_URL;
  const defaultTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  async function callBridge(
    path: string,
    signal?: AbortSignal,
    options: CallBridgeOptions = {},
  ): Promise<JsonObject> {
    const effectiveTimeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : defaultTimeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await config.ensureBridgeRunning(signal);
      const token = await config.getBridgeToken();
      const method = options.method ?? "GET";
      const targetUrl = resolveTargetUrl(baseBridgeUrl, path);
      const headers: Record<string, string> = {
        accept: "application/json",
        authorization: `Bearer ${token}`,
      };
      if (options.clientId) {
        headers["x-pi-client-id"] = options.clientId;
      }

      let serializedBody: string | undefined;
      if (options.body !== undefined) {
        const bodyPayload: Record<string, unknown> = { ...options.body };
        if (options.browserId && bodyPayload.browserId === undefined) {
          bodyPayload.browserId = options.browserId;
        }
        headers["content-type"] = "application/json";
        serializedBody = JSON.stringify(bodyPayload);
      } else if (options.browserId) {
        targetUrl.searchParams.set("browserId", options.browserId);
      }

      const response = await fetch(targetUrl, {
        method,
        headers,
        body: serializedBody,
        signal: controller.signal,
      });

      const rawText = await response.text();
      let json: unknown;
      try {
        json = rawText ? JSON.parse(rawText) : {};
      } catch {
        throw new BridgeError({
          errorCode: `BRIDGE_HTTP_${response.status}`,
          httpStatus: response.status,
          rawError: `Bridge returned invalid JSON (HTTP ${response.status}).`,
          actionableMessage: `Bridge returned invalid JSON (HTTP ${response.status}).`,
        });
      }

      if (!json || typeof json !== "object" || Array.isArray(json)) {
        throw new BridgeError({
          errorCode: `BRIDGE_HTTP_${response.status}`,
          httpStatus: response.status,
          rawError: `Bridge returned an invalid response (HTTP ${response.status}).`,
          actionableMessage: `Bridge returned an invalid response (HTTP ${response.status}).`,
        });
      }

      const data = json as JsonObject;
      if (!response.ok || data.ok !== true) {
        const rawError =
          typeof data.error === "string" && data.error.trim()
            ? data.error.trim()
            : `BRIDGE_HTTP_${response.status}`;
        const errorCode =
          typeof data.errorCode === "string" && data.errorCode.trim()
            ? data.errorCode.trim()
            : extractErrorCode(rawError);
        const details =
          data.details && typeof data.details === "object" && !Array.isArray(data.details)
            ? (data.details as Record<string, unknown>)
            : undefined;
        throw new BridgeError({
          errorCode,
          rawError,
          httpStatus: response.status,
          details,
        });
      }

      return data;
    } catch (error) {
      if (signal?.aborted) {
        throw new Error("Browser page request was cancelled.");
      }
      if (timedOut) {
        throw new BridgeError({
          errorCode: "EXTENSION_TIMEOUT",
          rawError: `Bridge request timed out after ${effectiveTimeoutMs}ms.`,
          actionableMessage: `Bridge request timed out after ${effectiveTimeoutMs}ms.`,
        });
      }
      if (error instanceof BridgeError) {
        throw error;
      }
      if (error instanceof TypeError) {
        config.onNetworkFailure?.();
        throw new BridgeError({
          errorCode: "BRIDGE_UNAVAILABLE",
          rawError: error.message,
          actionableMessage:
            `Cannot reach the browser bridge at ${baseBridgeUrl}. Automatic startup failed; run npm start --prefix chrome-network-inspector/bridge once for diagnostics.`,
        });
      }
      if (error instanceof Error) {
        const code = extractErrorCode(error);
        throw new BridgeError({
          errorCode: code === "INTERNAL_ERROR" ? error.message : code,
          rawError: error.message,
        });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    callBridge,
    bridgeUrl: baseBridgeUrl,
    requestTimeoutMs: defaultTimeoutMs,
  };
}
