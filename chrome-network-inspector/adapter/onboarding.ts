import { cp, mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeClient } from "./bridge-client.ts";
import { optionalNumber } from "./formatters.ts";
import type { BridgeRuntimeInfo } from "./types.ts";

export const BUNDLED_EXTENSION_DIR = fileURLToPath(new URL("../extension", import.meta.url));

const EXCLUDED_EXTENSION_ENTRIES = new Set(["test", "node_modules", ".git", ".DS_Store", "package-lock.json"]);

export type BrowserSetupResult = {
  extensionDir: string;
  bridgeUrl: string;
  pairingTokenFile: string;
  pairingToken: string;
  connectedBrowsers: number;
  message: string;
};

/**
 * Resolves the stable version-independent directory where the unpacked Chrome
 * extension is synced so package updates do not break Chrome's Load unpacked path.
 */
export function resolveStableExtensionDir(pairingTokenFile: string): string {
  return join(dirname(pairingTokenFile), "extension");
}

/**
 * Copies the bundled Chrome MV3 extension runtime files (excluding tests/dev files)
 * into the stable user directory next to the bridge pairing token.
 */
export async function syncUnpackedExtension({
  pairingTokenFile,
  sourceDir,
}: {
  pairingTokenFile: string;
  sourceDir?: string;
}): Promise<string> {
  const resolvedSource = resolve(sourceDir ?? BUNDLED_EXTENSION_DIR);
  const resolvedTarget = resolve(resolveStableExtensionDir(pairingTokenFile));

  if (resolvedSource !== resolvedTarget) {
    await mkdir(dirname(resolvedTarget), { recursive: true });
    await cp(resolvedSource, resolvedTarget, {
      recursive: true,
      force: true,
      filter: (src) => !EXCLUDED_EXTENSION_ENTRIES.has(basename(src)),
    });
  }

  return resolvedTarget;
}

/**
 * Ensures the local loopback bridge is started, syncs the unpacked Chrome extension,
 * probes current browser connections, and builds user-facing setup instructions.
 */
export async function runBrowserSetup({
  ensureBridgeRunning,
  getBridgeToken,
  getBridgeRuntimeInfo,
  bridgeClient,
  clientId,
  signal,
  sourceDir,
}: {
  ensureBridgeRunning: (signal?: AbortSignal) => Promise<void>;
  getBridgeToken: () => Promise<string>;
  getBridgeRuntimeInfo: () => BridgeRuntimeInfo;
  bridgeClient: BridgeClient;
  clientId: string;
  signal?: AbortSignal;
  sourceDir?: string;
}): Promise<BrowserSetupResult> {
  await ensureBridgeRunning(signal);
  const pairingToken = await getBridgeToken();
  const runtime = getBridgeRuntimeInfo();
  const extensionDir = await syncUnpackedExtension({
    pairingTokenFile: runtime.pairingTokenFile,
    sourceDir,
  });

  let connectedBrowsers = 0;
  try {
    const status = await bridgeClient.callBridge("/status", signal, { clientId });
    connectedBrowsers = optionalNumber(status.browserCount) ?? 0;
  } catch {
    // Bridge was just started or may not have browsers connected yet.
  }

  const lines = [
    "Chrome extension synced for Load unpacked:",
    extensionDir,
    "",
    "1. Open chrome://extensions -> enable Developer mode -> click Load unpacked (or Reload if already loaded) and select the folder above.",
    `2. Open the extension popup, verify Bridge URL (${runtime.bridgeUrl}), paste Pairing Token:`,
    pairingToken,
    "3. Choose an access mode (read-only / tab-control / full-control), then run /browser.",
    `Connected profiles: ${connectedBrowsers}`,
  ];

  return {
    extensionDir,
    bridgeUrl: runtime.bridgeUrl,
    pairingTokenFile: runtime.pairingTokenFile,
    pairingToken,
    connectedBrowsers,
    message: lines.join("\n"),
  };
}
