import { createBridgeClient, type BridgeClient } from "../bridge-client.ts";
import { createBridgeProcessManager } from "../bridge-process.ts";
import { createFormatters, type AdapterFormatters } from "../formatters.ts";
import { createSessionContext, type SessionContextManager } from "../session-context.ts";
import type { AdapterDependencies, PiExtensionAPI } from "../types.ts";
import { registerControlTools } from "./control-tools.ts";
import { registerInspectionTools } from "./inspection-tools.ts";
import { registerNetworkTools } from "./network-tools.ts";

export type BrowserExtensionHandle = {
  bridgeClient: BridgeClient;
  formatters: AdapterFormatters;
  session: SessionContextManager;
};

export function createBrowserExtension(
  pi: PiExtensionAPI,
  deps: AdapterDependencies,
): BrowserExtensionHandle {
  const processManager = createBridgeProcessManager({
    bridgeUrl: deps.bridgeUrl,
    bridgeToken: deps.bridgeToken,
    bridgeTokenFile: deps.bridgeTokenFile,
    bridgeAutoStart: deps.bridgeAutoStart,
    requestTimeoutMs: deps.requestTimeoutMs,
  });

  const getBridgeToken = deps.getBridgeToken ?? processManager.getBridgeToken;
  const ensureBridgeRunning = deps.ensureBridgeRunning ?? processManager.ensureBridgeRunning;
  const getBridgeRuntimeInfo = deps.getBridgeRuntimeInfo ?? processManager.getBridgeRuntimeInfo;
  const runtimeInfo = getBridgeRuntimeInfo();

  const bridgeClient = createBridgeClient({
    getBridgeToken,
    ensureBridgeRunning,
    bridgeUrl: deps.bridgeUrl ?? runtimeInfo.bridgeUrl,
    requestTimeoutMs: deps.requestTimeoutMs ?? runtimeInfo.requestTimeoutMs,
    onNetworkFailure: () => processManager.invalidateVerification(),
  });

  const formatters = createFormatters({
    truncateHead: deps.truncateHead,
    formatSize: deps.formatSize,
  });

  const session = createSessionContext({
    pi,
    bridgeClient,
    ensureBridgeRunning,
    getBridgeToken,
    getBridgeRuntimeInfo,
  });

  session.registerLifecycleAndCommands();

  registerInspectionTools({
    pi,
    Type: deps.Type,
    formatSize: deps.formatSize,
    bridgeClient,
    session,
    formatters,
    getBridgeRuntimeInfo,
  });

  registerNetworkTools({
    pi,
    Type: deps.Type,
    session,
    formatters,
  });

  registerControlTools({
    pi,
    Type: deps.Type,
    session,
    formatters,
    defaultRequestTimeoutMs: bridgeClient.requestTimeoutMs,
  });

  return {
    bridgeClient,
    formatters,
    session,
  };
}
