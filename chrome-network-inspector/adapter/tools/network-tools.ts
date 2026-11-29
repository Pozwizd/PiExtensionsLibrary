import { BridgeError } from "../bridge-client.ts";
import {
  compactObject,
  optionalNumber,
  queryPath,
  requiredNonNegativeInteger,
  type AdapterFormatters,
} from "../formatters.ts";
import type { SessionContextManager } from "../session-context.ts";
import type { JsonObject, PiExtensionAPI, TypeBuilder } from "../types.ts";

const NETWORK_ACTIONS = ["start", "status", "requests", "exchange", "stop"] as const;

export function registerNetworkTools({
  pi,
  Type,
  session,
  formatters,
}: {
  pi: PiExtensionAPI;
  Type: TypeBuilder;
  session: SessionContextManager;
  formatters: AdapterFormatters;
}): void {
  pi.registerTool({
    name: "manage_browser_network",
    label: "Manage browser network capture",
    description:
      "Inspect and control per-tab in-memory Chrome DevTools Network capture (HTTP, SSE, WebSocket) for the active or specified tabId: " +
      "start, status, requests, exchange, or stop. Sensitive headers, cookies, and secret body fields are redacted unless includeSensitive=true on action='exchange'.",
    promptSnippet: "Start, check, list, inspect, or stop per-tab Chrome network capture",
    promptGuidelines: [
      "Use action='start' before triggering the browser action whose requests must be inspected, then action='requests' and action='exchange'.",
      "Set includeSensitive=true on action='exchange' only when the user explicitly asks to expose cookies, auth headers, tokens, or credentials.",
      "Use action='stop' after collecting the requested exchange so the Chrome debugger does not remain attached.",
    ],
    parameters: Type.Object(
      {
        action: Type.Union(
          NETWORK_ACTIONS.map((value) => Type.Literal(value)),
          { description: "Network capture action: start | status | requests | exchange | stop." },
        ),
        tabId: Type.Optional(
          Type.Integer({
            minimum: 0,
            description: "Optional Chrome tab id to target instead of the active/selected tab.",
          }),
        ),
        maxRequests: Type.Optional(
          Type.Integer({
            minimum: 10,
            maximum: 2_000,
            description: "Maximum retained requests for action='start'. Default: 500.",
          }),
        ),
        maxBodyBytes: Type.Optional(
          Type.Integer({
            minimum: 16 * 1024,
            maximum: 2 * 1024 * 1024,
            description: "Maximum captured bytes per request/response body for action='start'. Default: 524288.",
          }),
        ),
        captureTtlMs: Type.Optional(
          Type.Integer({
            minimum: 60_000,
            maximum: 3_600_000,
            description: "Absolute capture lifetime in milliseconds for action='start'. Default: 600000.",
          }),
        ),
        offset: Type.Optional(
          Type.Integer({ minimum: 0, description: "Filtered-list offset for action='requests'. Default: 0." }),
        ),
        limit: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 500,
            description: "Maximum summaries for action='requests'. Default: 100.",
          }),
        ),
        urlContains: Type.Optional(
          Type.String({ description: "Case-insensitive URL substring filter for action='requests'." }),
        ),
        method: Type.Optional(
          Type.String({ description: "Optional HTTP method filter for action='requests', e.g. POST." }),
        ),
        id: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Request id (e.g. req-12) required for action='exchange'.",
          }),
        ),
        includeBodies: Type.Optional(
          Type.Boolean({
            description: "Include captured request/response bodies and stream payloads for action='exchange'. Default: true.",
          }),
        ),
        includeSensitive: Type.Optional(
          Type.Boolean({
            description:
              "Return raw cookies, auth headers, sensitive URL params, and secret body fields for action='exchange'. Default: false.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const action = String(params.action || "").trim();
      const explicitTabId =
        params.tabId === undefined ? undefined : requiredNonNegativeInteger(params.tabId, "tabId");

      switch (action) {
        case "start": {
          const body = compactObject({
            tabId: explicitTabId,
            maxRequests: params.maxRequests,
            maxBodyBytes: params.maxBodyBytes,
            captureTtlMs: params.captureTtlMs,
          });
          const data = await session.callSelectedBrowser("/network/start", signal, ctx, {
            method: "POST",
            body,
            useSelectedTab: true,
            explicitTabId,
          });
          return {
            content: [
              {
                type: "text",
                text: `${formatters.boundedJson(data)}\n\nCapture is active. Trigger the browser request, then call manage_browser_network with action='requests'.`,
              },
            ],
            details: {
              action,
              tabId: optionalNumber(data.tabId) ?? explicitTabId,
              captureId: typeof data.captureId === "string" ? data.captureId : undefined,
              active: data.active === true,
              startedAt: typeof data.startedAt === "string" ? data.startedAt : undefined,
              expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : undefined,
            },
          };
        }

        case "status": {
          const data = await session.callSelectedBrowser("/network/status", signal, ctx, {
            useSelectedTab: true,
            explicitTabId,
          });
          return {
            content: [{ type: "text", text: formatters.boundedJson(data) }],
            details: { action, ...data },
          };
        }

        case "requests": {
          const path = queryPath("/network/requests", {
            offset: params.offset,
            limit: params.limit,
            urlContains: params.urlContains,
            method: params.method,
          });
          const data = await session.callSelectedBrowser(path, signal, ctx, {
            useSelectedTab: true,
            explicitTabId,
          });
          return {
            content: [{ type: "text", text: formatters.boundedJson(data) }],
            details: {
              action,
              tabId: optionalNumber(data.tabId) ?? explicitTabId,
              captureId: typeof data.captureId === "string" ? data.captureId : undefined,
              active: data.active === true,
              filteredCount: optionalNumber(data.filteredCount),
              returnedCount: optionalNumber(data.returnedCount),
              nextOffset: optionalNumber(data.nextOffset),
            },
          };
        }

        case "exchange": {
          const requestId = typeof params.id === "string" ? params.id.trim() : "";
          if (!requestId) {
            throw new BridgeError({
              errorCode: "NETWORK_REQUEST_ID_REQUIRED",
              actionableMessage: "Request id (e.g. req-12) is required when action='exchange'.",
            });
          }
          const path = queryPath("/network/exchange", {
            id: requestId,
            includeBodies: params.includeBodies,
            includeSensitive: params.includeSensitive,
          });
          const data = await session.callSelectedBrowser(path, signal, ctx, {
            useSelectedTab: true,
            explicitTabId,
          });
          return {
            content: [{ type: "text", text: formatters.boundedJson(data) }],
            details: {
              action,
              tabId: optionalNumber(data.tabId) ?? explicitTabId,
              captureId:
                data.capture && typeof data.capture === "object" && !Array.isArray(data.capture)
                  ? (data.capture as JsonObject).captureId
                  : undefined,
              summary: data.summary,
              sensitive: params.includeSensitive === true,
            },
          };
        }

        case "stop": {
          const body = compactObject({ tabId: explicitTabId });
          const data = await session.callSelectedBrowser("/network/stop", signal, ctx, {
            method: "POST",
            body,
            useSelectedTab: true,
            explicitTabId,
          });
          return {
            content: [{ type: "text", text: formatters.boundedJson(data) }],
            details: { action, ...data },
          };
        }

        default:
          throw new BridgeError({
            errorCode: "INVALID_ACTION",
            actionableMessage: `Unsupported manage_browser_network action: ${action}`,
          });
      }
    },
  });
}
