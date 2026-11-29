import type {
  AccessMode,
  OriginPolicySummary,
  TabLockView,
} from "../extension/protocol/types.d.ts";

export type { AccessMode, OriginPolicySummary, TabLockView };

export type JsonObject = Record<string, unknown>;

export type AdapterBrowserDescriptor = {
  browserId: string;
  label: string;
  product: string;
  context: "regular" | "incognito";
  connected: boolean;
  enabled: boolean;
  accessMode: AccessMode;
  capabilities: string[];
  originPolicySummary: OriginPolicySummary | null;
  extensionId?: string;
  extensionVersion?: string;
};

export type BrowserSelection = {
  browserId: string;
  browserLabel: string;
  accessMode?: AccessMode;
  tabId?: number;
  tabTitle?: string;
  windowId?: number;
};

export type BridgeRuntimeInfo = {
  bridgeUrl: string;
  defaultBridgeUrl: string;
  bridgeProtocolVersion: number;
  pairingTokenFile: string;
  autoStart: boolean;
  requestTimeoutMs: number;
  serverPath: string;
};

export type TruncateHeadOptions = {
  maxLines?: number;
  maxBytes?: number;
};

export type TruncateHeadResult = {
  content: string;
  truncated: boolean;
  truncatedBy?: "lines" | "bytes" | null;
  outputLines: number;
  outputBytes: number;
  firstLineExceedsLimit?: boolean;
};

export type TruncateHeadFn = (text: string, options?: TruncateHeadOptions) => TruncateHeadResult;
export type FormatSizeFn = (bytes: number) => string;

export type TypeBuilder = {
  Object: (properties: Record<string, unknown>, options?: Record<string, unknown>) => unknown;
  Optional: (schema: unknown) => unknown;
  String: (options?: Record<string, unknown>) => unknown;
  Integer: (options?: Record<string, unknown>) => unknown;
  Boolean: (options?: Record<string, unknown>) => unknown;
  Literal: (value: string | number | boolean, options?: Record<string, unknown>) => unknown;
  Union: (schemas: unknown[], options?: Record<string, unknown>) => unknown;
  Array: (schema: unknown, options?: Record<string, unknown>) => unknown;
};

export type PiSessionBranchEntry = {
  type?: string;
  customType?: string;
  data?: unknown;
};

export type PiExtensionUI = {
  select: (title: string, options: string[]) => Promise<string | undefined>;
  confirm: (title: string, message: string) => Promise<boolean>;
  notify: (message: string, level?: "info" | "warning" | "error") => void;
  setStatus: (key: string, text: string) => void;
  theme: {
    fg: (color: string, text: string) => string;
  };
};

export type PiExtensionContext = {
  hasUI: boolean;
  mode?: string;
  ui: PiExtensionUI;
  sessionManager: {
    getSessionId?: () => string | undefined;
    getBranch: () => PiSessionBranchEntry[];
  };
};

export type PiToolContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type PiToolResult = {
  content: PiToolContentBlock[];
  details?: unknown;
};

export type PiToolDefinition = {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: Record<string, any>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: PiExtensionContext,
  ) => Promise<PiToolResult>;
};

export type PiExtensionAPI = {
  registerCommand: (
    name: string,
    command: {
      description: string;
      handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
    },
  ) => void;
  registerTool: (tool: PiToolDefinition) => void;
  on: (
    event: string,
    handler: (event: unknown, ctx: PiExtensionContext) => Promise<void> | void,
  ) => void;
  appendEntry: (customType: string, data: unknown) => void;
};

export type AdapterDependencies = {
  Type: TypeBuilder;
  truncateHead: TruncateHeadFn;
  formatSize: FormatSizeFn;
  bridgeUrl?: string;
  bridgeToken?: string;
  bridgeTokenFile?: string;
  bridgeAutoStart?: boolean;
  requestTimeoutMs?: number;
  ensureBridgeRunning?: (signal?: AbortSignal) => Promise<void>;
  getBridgeToken?: () => Promise<string>;
  getBridgeRuntimeInfo?: () => BridgeRuntimeInfo;
};
