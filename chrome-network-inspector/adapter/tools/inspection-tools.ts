import {
  DEFAULT_TEXT_MAX_CHARS,
  MAX_TEXT_MAX_CHARS,
  MIN_TEXT_MAX_CHARS,
} from "../../extension/protocol/constants.js";
import { oneLine } from "../../extension/protocol/redaction.js";
import type { BridgeClient } from "../bridge-client.ts";
import { resolveStableExtensionDir } from "../onboarding.ts";
import {
  errorMessage,
  optionalNumber,
  queryPath,
  requiredNonNegativeInteger,
  type AdapterFormatters,
} from "../formatters.ts";
import type { SessionContextManager } from "../session-context.ts";
import type {
  BridgeRuntimeInfo,
  FormatSizeFn,
  JsonObject,
  PiExtensionAPI,
  TypeBuilder,
} from "../types.ts";

export function registerInspectionTools({
  pi,
  Type,
  formatSize,
  bridgeClient,
  session,
  formatters,
  getBridgeRuntimeInfo,
}: {
  pi: PiExtensionAPI;
  Type: TypeBuilder;
  formatSize: FormatSizeFn;
  bridgeClient: BridgeClient;
  session: SessionContextManager;
  formatters: AdapterFormatters;
  getBridgeRuntimeInfo: () => BridgeRuntimeInfo;
}): void {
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
        browserId: Type.String({
          minLength: 1,
          maxLength: 100,
          description: "Browser id returned by get_agent_access_status.",
        }),
        tabId: Type.Optional(
          Type.Integer({
            minimum: 0,
            description: "Optional tab id in that browser. Omit to follow its active tab.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const tabId =
        params.tabId === undefined ? undefined : requiredNonNegativeInteger(params.tabId, "tabId");
      const selection = await session.selectExplicitContext(String(params.browserId), tabId, ctx, signal);
      const modeLabel = selection.accessMode ? ` [${selection.accessMode}]` : "";
      return {
        content: [
          {
            type: "text",
            text: `Selected browser context: ${selection.browserLabel}${modeLabel}${
              selection.tabTitle ? ` › ${selection.tabTitle}` : " › active tab"
            }`,
          },
        ],
        details: selection,
      };
    },
  });

  pi.registerTool({
    name: "list_browser_tabs",
    label: "List browser tabs",
    description:
      "List tabs in the selected browser profile with stable tab ids, window ids, sanitized URLs, titles, readability, lock ownership, and active/discarded state. " +
      "Optionally filter by windowId, query substring, or onlyOwned.",
    promptSnippet: "List Chrome tabs before inspecting or managing a specific tab",
    promptGuidelines: [
      "Use list_browser_tabs when the user asks about a Chrome tab that may not currently be active or before calling manage_browser_tab on an existing tab.",
    ],
    parameters: Type.Object(
      {
        windowId: Type.Optional(
          Type.Integer({ minimum: 0, description: "Optional Chrome window id to filter tabs." }),
        ),
        query: Type.Optional(
          Type.String({ description: "Optional case-insensitive title/URL filter." }),
        ),
        onlyOwned: Type.Optional(
          Type.Boolean({ description: "If true, list only tabs currently locked/owned by this Pi session." }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const windowId =
        params.windowId === undefined ? undefined : requiredNonNegativeInteger(params.windowId, "windowId");
      const path = queryPath("/tabs", {
        windowId,
        query: typeof params.query === "string" ? params.query.trim() : undefined,
        onlyOwned: typeof params.onlyOwned === "boolean" ? params.onlyOwned : undefined,
      });
      const data = await session.callSelectedBrowser(path, signal, ctx);
      const formatted = formatters.formatTabList(data, session.getSelectedContext());
      return {
        content: [{ type: "text", text: formatted.text }],
        details: {
          browserId: formatted.browserId,
          tabCount: formatted.tabCount,
          truncated: formatted.truncated,
        },
      };
    },
  });

  pi.registerTool({
    name: "get_browser_tab_text",
    label: "Read browser tab text",
    description:
      "Read an accessibility-style text snapshot from the active/selected tab or a specific tabId in the selected browser profile. " +
      "Interactive elements (buttons, links, inputs, selects, summary controls) include stable @eN refs usable with interact_with_page. " +
      "Returns a short-lived snapshotId and nextOffset for stable pagination (bounded to 48KB).",
    promptSnippet: "Read visible structure and text of the active or specified Chrome tab",
    promptGuidelines: [
      "Use get_browser_tab_text (omit tabId for the active/selected tab, or pass tabId from list_browser_tabs). Interactive lines include @eN refs for interact_with_page.",
      "When get_browser_tab_text returns nextOffset, reuse both snapshotId and nextOffset to continue the same frozen snapshot.",
    ],
    parameters: Type.Object(
      {
        tabId: Type.Optional(
          Type.Integer({
            minimum: 0,
            description: "Optional Chrome tab id returned by list_browser_tabs. Omit to read the active/selected tab.",
          }),
        ),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset in the frozen snapshot." })),
        maxChars: Type.Optional(
          Type.Integer({
            minimum: MIN_TEXT_MAX_CHARS,
            maximum: MAX_TEXT_MAX_CHARS,
            description: `Maximum snapshot characters before the 48KB output safety limit. Default: ${DEFAULT_TEXT_MAX_CHARS}.`,
          }),
        ),
        snapshotId: Type.Optional(
          Type.String({ description: "Snapshot id returned by an earlier call for this tab." }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const explicitTabId =
        params.tabId === undefined ? undefined : requiredNonNegativeInteger(params.tabId, "tabId");
      const path = queryPath("/tab/text", {
        offset: params.offset ?? 0,
        maxChars: params.maxChars ?? DEFAULT_TEXT_MAX_CHARS,
        snapshotId: params.snapshotId,
      });
      return formatters.tabTextToolResult(
        await session.callSelectedBrowser(path, signal, ctx, {
          useSelectedTab: true,
          explicitTabId,
        }),
      );
    },
  });

  pi.registerTool({
    name: "get_active_tab_images",
    label: "List browser tab images",
    description:
      "List images in the active (or specified tabId) Chrome tab with frame/index selectors, alt text, captions, sanitized source URLs, dimensions, and page positions. " +
      "Use get_active_tab_image with the returned frameId and index to inspect an image.",
    promptSnippet: "List images embedded in the active or specified Chrome tab",
    promptGuidelines: [
      "Use get_active_tab_images when important instructions, diagrams, or code may be embedded in page images rather than HTML text.",
    ],
    parameters: Type.Object(
      {
        tabId: Type.Optional(
          Type.Integer({
            minimum: 0,
            description: "Optional Chrome tab id to inspect instead of the active/selected tab.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const explicitTabId =
        params.tabId === undefined ? undefined : requiredNonNegativeInteger(params.tabId, "tabId");
      const data = await session.callSelectedBrowser("/tab/images", signal, ctx, {
        useSelectedTab: true,
        explicitTabId,
      });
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
        const label =
          oneLine(image.alt, 240) || oneLine(image.caption, 240) || oneLine(image.title, 240) || "(unlabelled)";
        const source = oneLine(image.src, 600) || "(no source)";
        lines.push(
          `[image frameId=${frameId} index=${index}] ${label} | natural=${natural} display=${display} page=${position} visible=${image.visible === true} inViewport=${image.inViewport === true}`,
          `  src: ${source}`,
        );
      }

      if (data.truncated === true) lines.push("", "[image inventory truncated by the Chrome extension]");
      const output = formatters.truncateOutput(lines.join("\n"));
      return {
        content: [{ type: "text", text: output.content }],
        details: {
          tabId: optionalNumber(data.tabId) ?? explicitTabId,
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
    label: "Read browser tab image",
    description:
      "Fetch one image embedded in the active (or specified tabId) Chrome tab and return it as an image attachment. " +
      "Call get_active_tab_images first and pass its frameId and index. Images are limited to 12MB and PNG/JPEG/WebP/GIF.",
    promptSnippet: "Inspect a selected image embedded in the active or specified Chrome tab",
    promptGuidelines: [
      "Use get_active_tab_image after get_active_tab_images when page instructions or code are shown only in an image.",
    ],
    parameters: Type.Object(
      {
        tabId: Type.Optional(
          Type.Integer({
            minimum: 0,
            description: "Optional Chrome tab id to inspect instead of the active/selected tab.",
          }),
        ),
        frameId: Type.Integer({ minimum: 0, description: "Frame identifier returned by get_active_tab_images." }),
        index: Type.Integer({ minimum: 0, description: "Image index returned by get_active_tab_images." }),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const explicitTabId =
        params.tabId === undefined ? undefined : requiredNonNegativeInteger(params.tabId, "tabId");
      const frameId = requiredNonNegativeInteger(params.frameId, "frameId");
      const index = requiredNonNegativeInteger(params.index, "index");
      const path = queryPath("/tab/image", { frameId, index });
      const data = await session.callSelectedBrowser(path, signal, ctx, {
        useSelectedTab: true,
        explicitTabId,
      });
      const { imageData, mimeType } = formatters.requiredImagePayload(data);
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
          tabId: optionalNumber(data.tabId) ?? explicitTabId,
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
    label: "Capture browser tab",
    description:
      "Capture the currently visible area of the active (or specified tabId) Chrome tab as a PNG image. " +
      "This is read-only and captures only the visible tab viewport, not the full desktop or hidden page areas.",
    promptSnippet: "Capture the visible viewport of the active or specified Chrome tab",
    promptGuidelines: [
      "Use capture_active_tab when visual layout or a currently visible image cannot be understood from get_browser_tab_text.",
    ],
    parameters: Type.Object(
      {
        tabId: Type.Optional(
          Type.Integer({
            minimum: 0,
            description: "Optional Chrome tab id to capture instead of the active/selected tab.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const explicitTabId =
        params.tabId === undefined ? undefined : requiredNonNegativeInteger(params.tabId, "tabId");
      const data = await session.callSelectedBrowser("/tab/screenshot", signal, ctx, {
        useSelectedTab: true,
        explicitTabId,
      });
      const { imageData, mimeType } = formatters.requiredImagePayload(data);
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
          tabId: optionalNumber(data.tabId) ?? explicitTabId,
          url: typeof data.url === "string" ? data.url : undefined,
          title: typeof data.title === "string" ? data.title : undefined,
          mimeType,
          byteLength: optionalNumber(data.byteLength),
        },
      };
    },
  });

  pi.registerTool({
    name: "get_agent_access_status",
    label: "Browser access status",
    description:
      "Check whether the local browser router is reachable and list connected browser profiles (including accessMode, capabilities, originPolicySummary), plus this Pi session's selected context and clientId.",
    promptSnippet: "Diagnose local Chrome page-access connectivity and access modes",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_toolCallId, _params, signal) {
      const runtime = getBridgeRuntimeInfo();
      const extensionDir = resolveStableExtensionDir(runtime.pairingTokenFile);
      const selectedContext = session.getSelectedContext();
      const clientId = session.getClientId();
      let status: JsonObject;

      try {
        const data = await bridgeClient.callBridge("/status", signal, { clientId });
        status = {
          bridgeReachable: true,
          bridgeProtocolVersion:
            optionalNumber(data.bridgeProtocolVersion) ?? runtime.bridgeProtocolVersion,
          bridgeUrl: runtime.bridgeUrl,
          pairingTokenFile: runtime.pairingTokenFile,
          extensionDir,
          onboardingCommand: "/browser setup",
          autoStart: runtime.autoStart,
          connected: data.connected === true,
          enabled: data.enabled === true,
          browserCount: optionalNumber(data.browserCount) ?? 0,
          browsers: Array.isArray(data.browsers) ? data.browsers : [],
          selectedContext,
          clientId,
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        status = {
          bridgeReachable: false,
          bridgeProtocolVersion: runtime.bridgeProtocolVersion,
          bridgeUrl: runtime.bridgeUrl,
          pairingTokenFile: runtime.pairingTokenFile,
          extensionDir,
          onboardingCommand: "/browser setup",
          autoStart: runtime.autoStart,
          connected: false,
          enabled: false,
          browserCount: 0,
          browsers: [],
          selectedContext,
          clientId,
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
