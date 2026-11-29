export type AccessMode = 'off' | 'read-only' | 'tab-control' | 'full-control';

export type Capability =
  | 'inspection-v1'
  | 'network-v1'
  | 'tab-control-v1'
  | 'window-control-v1'
  | 'tab-locks-v1'
  | 'dom-interaction-v1';

export type OriginPolicyMode = 'denylist' | 'allowlist';

export interface OriginPolicy {
  mode: OriginPolicyMode;
  protectedOrigins: string[];
  allowedOrigins: string[];
}

export interface OriginPolicySummary {
  mode: OriginPolicyMode;
  protectedCount: number;
  allowedCount: number;
}

export type BrowserContext = 'regular' | 'incognito';

export interface BrowserIdentity {
  browserId: string;
  installationId?: string;
  label: string;
  product: string;
  context: BrowserContext;
}

export interface BrowserDescriptor {
  browserId: string;
  label: string;
  product: string;
  context: BrowserContext;
  extensionId: string;
  extensionVersion: string;
  accessMode: AccessMode;
  enabled: boolean;
  capabilities: string[];
  originPolicySummary: OriginPolicySummary | null;
  connected: boolean;
  connectedAt: string;
  lastSeenAt: string;
}

export interface TabLease {
  tabId: number;
  ownerClientId: string;
  createdByAgent: boolean;
  acquiredAt: string;
  expiresAt: string;
}

export interface TabLockView {
  locked: boolean;
  ownedByCurrentClient: boolean;
  ownerClientId?: string;
  createdByAgent: boolean;
  expiresAt?: string;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  clientId: string;
  action: string;
  target?: {
    tabId?: number;
    windowId?: number;
    url?: string;
  };
  outcome: 'ok' | 'denied' | 'error';
  errorCode?: string;
}

export interface WsAuthMessage {
  type: 'AUTH';
  token: string;
  extensionId: string;
  version?: string;
  protocolVersion: number;
  browser: BrowserIdentity;
  accessMode?: AccessMode;
  enabled?: boolean;
  capabilities?: string[];
  originPolicySummary?: OriginPolicySummary | null;
}

export interface WsAuthOkMessage {
  type: 'AUTH_OK';
  protocolVersion: number;
  bridgeProtocolVersion: number;
  browserId: string;
}

export interface WsAuthErrorMessage {
  type: 'AUTH_ERROR';
  error: string;
  errorCode?: string;
  bridgeProtocolVersion?: number;
}

export interface WsHelloMessage {
  type: 'HELLO';
  role?: 'extension';
  version?: string;
  protocolVersion?: number;
  browser?: BrowserIdentity;
  accessMode?: AccessMode;
  capabilities?: string[];
  originPolicySummary?: OriginPolicySummary | null;
}

export interface WsStateMessage {
  type: 'STATE';
  accessMode?: AccessMode;
  enabled?: boolean;
  capabilities?: string[];
  originPolicySummary?: OriginPolicySummary | null;
}

export interface WsGetStateMessage {
  type: 'GET_STATE';
}

export interface WsPingMessage {
  type: 'PING';
  ts: number;
}

export interface WsPongMessage {
  type: 'PONG';
  ts: number;
}

export interface WsRequestMessage {
  id: string;
  type: string;
  [key: string]: unknown;
}

export interface WsResponseSuccessMessage {
  type: 'RESPONSE';
  id: string;
  ok: true;
  [key: string]: unknown;
}

export interface WsResponseErrorMessage {
  type: 'RESPONSE';
  id: string;
  ok: false;
  error: string;
  errorCode?: string;
  details?: Record<string, unknown>;
}

export type WsResponseMessage = WsResponseSuccessMessage | WsResponseErrorMessage;

export type WsMessage =
  | WsAuthMessage
  | WsAuthOkMessage
  | WsAuthErrorMessage
  | WsHelloMessage
  | WsStateMessage
  | WsGetStateMessage
  | WsPingMessage
  | WsPongMessage
  | WsRequestMessage
  | WsResponseMessage;

export interface BridgeErrorResponse {
  ok: false;
  error: string;
  errorCode: string;
  details?: Record<string, unknown>;
}

export type BridgeSuccessResponse<T extends Record<string, unknown> = Record<string, unknown>> = {
  ok: true;
} & T;

export interface BridgeStatusResponse {
  ok: true;
  bridgeProtocolVersion: number;
  authentication: 'bearer';
  connected: boolean;
  enabled: boolean;
  browserCount: number;
  browsers: BrowserDescriptor[];
}

export interface BridgeBrowsersResponse {
  ok: true;
  browsers: BrowserDescriptor[];
}

export interface OpenTabRequest {
  browserId?: string;
  url: string;
  windowId?: number;
  active?: boolean;
  pinned?: boolean;
  index?: number;
  waitForLoad?: boolean;
  timeoutMs?: number;
  settleMs?: number;
  group?: boolean | string;
}

export interface NavigateTabRequest {
  browserId?: string;
  tabId: number;
  url: string;
  waitForLoad?: boolean;
  timeoutMs?: number;
  settleMs?: number;
}

export interface ReloadTabRequest {
  browserId?: string;
  tabId: number;
  bypassCache?: boolean;
  waitForLoad?: boolean;
  timeoutMs?: number;
  settleMs?: number;
}

export interface TabHistoryRequest {
  browserId?: string;
  tabId: number;
  direction: 'back' | 'forward';
  waitForLoad?: boolean;
  timeoutMs?: number;
  settleMs?: number;
}

export interface ActivateTabRequest {
  browserId?: string;
  tabId: number;
  focusWindow?: boolean;
}

export interface UpdateTabRequest {
  browserId?: string;
  tabId: number;
  pinned?: boolean;
  muted?: boolean;
}

export interface CloseTabRequest {
  browserId?: string;
  tabId: number;
  force?: boolean;
}

export interface TabLockRequest {
  browserId?: string;
  tabId: number;
  ttlMs?: number;
}

export interface SessionReleaseRequest {
  browserId?: string;
  reason?: string;
  closeOwnedTabs?: boolean;
}

export interface OpenWindowRequest {
  browserId?: string;
  url?: string;
  urls?: string[];
  type?: 'normal' | 'popup';
  focused?: boolean;
  incognito?: boolean;
  state?: 'normal' | 'minimized' | 'maximized' | 'fullscreen';
  width?: number;
  height?: number;
  left?: number;
  top?: number;
  waitForLoad?: boolean;
  timeoutMs?: number;
  settleMs?: number;
}

export interface FocusWindowRequest {
  browserId?: string;
  windowId: number;
  focused?: boolean;
}

export interface CloseWindowRequest {
  browserId?: string;
  windowId: number;
  force?: boolean;
}

export type InteractPageAction = 'click' | 'fill' | 'select' | 'press_key' | 'scroll' | 'wait';

export interface InteractPageRequest {
  browserId?: string;
  tabId: number;
  action: InteractPageAction;
  ref?: string;
  snapshotId?: string;
  selector?: string;
  frameId?: number;
  value?: string;
  key?: string;
  clear?: boolean;
  submit?: boolean;
  allowSensitive?: boolean;
  direction?: 'down' | 'up' | 'top' | 'bottom' | 'into_view';
  amount?: number;
  condition?: 'selector' | 'text' | 'url' | 'gone';
  text?: string;
  urlContains?: string;
  timeoutMs?: number;
  settleMs?: number;
}
