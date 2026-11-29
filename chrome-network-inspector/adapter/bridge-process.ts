import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRIDGE_PROTOCOL_VERSION,
  CAPABILITIES,
  DEFAULT_HTTP_PORT,
  MAX_TOKEN_LENGTH,
  MIN_TOKEN_LENGTH,
} from "../extension/protocol/constants.js";
import type { BridgeRuntimeInfo, JsonObject } from "./types.ts";

const DEFAULT_BRIDGE_HTTP_URL = `http://127.0.0.1:${DEFAULT_HTTP_PORT}`;
const DEFAULT_REQUEST_TIMEOUT_MS = 23_000;
const BRIDGE_START_TIMEOUT_MS = 6_000;
const BRIDGE_PROBE_TIMEOUT_MS = 900;
const BRIDGE_VERIFIED_TTL_MS = 2_000;
const BRIDGE_SERVER_PATH = fileURLToPath(new URL("../bridge/server.mjs", import.meta.url));
const DEFAULT_TOKEN_FILE = join(homedir(), ".pi", "agent", "chrome-network-inspector", "bridge-token");

function readPositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nodeErrorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code || "")
    : "";
}

function buildBridgeUrl(baseUrl: string, path: string): URL {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(path.replace(/^\//, ""), normalizedBase);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function validateTokenLength(token: string, errorMessage: string): string {
  if (token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) {
    throw new Error(errorMessage);
  }
  return token;
}

export type BridgeProcessOptions = {
  bridgeUrl?: string;
  bridgeToken?: string;
  bridgeTokenFile?: string;
  bridgeAutoStart?: boolean;
  requestTimeoutMs?: number;
  startTimeoutMs?: number;
  serverPath?: string;
};

export type BridgeProcessManager = {
  getBridgeToken: () => Promise<string>;
  probeBridgeStatus: (token?: string, signal?: AbortSignal) => Promise<JsonObject | null>;
  ensureBridgeRunning: (signal?: AbortSignal) => Promise<void>;
  getBridgeRuntimeInfo: () => BridgeRuntimeInfo;
  invalidateVerification: () => void;
};

export function createBridgeProcessManager(options: BridgeProcessOptions = {}): BridgeProcessManager {
  const bridgeUrl = options.bridgeUrl ?? process.env.CHROME_AGENT_BRIDGE_URL ?? DEFAULT_BRIDGE_HTTP_URL;
  const pairingTokenFile =
    options.bridgeTokenFile ?? process.env.CHROME_AGENT_BRIDGE_TOKEN_FILE ?? DEFAULT_TOKEN_FILE;
  const autoStart =
    options.bridgeAutoStart ??
    (process.env.CHROME_AGENT_BRIDGE_AUTOSTART !== "0" && bridgeUrl === DEFAULT_BRIDGE_HTTP_URL);
  const requestTimeoutMs =
    options.requestTimeoutMs ??
    readPositiveInteger(process.env.CHROME_AGENT_BRIDGE_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS);
  const startTimeoutMs = options.startTimeoutMs ?? BRIDGE_START_TIMEOUT_MS;
  const serverPath = options.serverPath ?? BRIDGE_SERVER_PATH;

  let cachedBridgeToken: string | undefined;
  let bridgeStartPromise: Promise<void> | undefined;
  let bridgeLastVerifiedAt = 0;

  async function getBridgeToken(): Promise<string> {
    if (cachedBridgeToken) return cachedBridgeToken;

    const configured = String(options.bridgeToken ?? process.env.CHROME_AGENT_BRIDGE_TOKEN ?? "").trim();
    if (configured) {
      validateTokenLength(
        configured,
        `CHROME_AGENT_BRIDGE_TOKEN must contain between ${MIN_TOKEN_LENGTH} and ${MAX_TOKEN_LENGTH} characters.`,
      );
      cachedBridgeToken = configured;
      return configured;
    }

    try {
      const existing = (await readFile(pairingTokenFile, "utf8")).trim();
      validateTokenLength(existing, "BRIDGE_TOKEN_FILE_INVALID");
      cachedBridgeToken = existing;
      return existing;
    } catch (error) {
      if (nodeErrorCode(error) !== "ENOENT") throw error;
    }

    const generated = randomBytes(32).toString("hex");
    await mkdir(dirname(pairingTokenFile), { recursive: true, mode: 0o700 });
    try {
      await writeFile(pairingTokenFile, `${generated}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await chmod(pairingTokenFile, 0o600).catch(() => {});
      cachedBridgeToken = generated;
      return generated;
    } catch (error) {
      if (nodeErrorCode(error) !== "EEXIST") throw error;
      const existing = (await readFile(pairingTokenFile, "utf8")).trim();
      validateTokenLength(existing, "BRIDGE_TOKEN_FILE_INVALID");
      cachedBridgeToken = existing;
      return existing;
    }
  }

  function hasRequiredBridgeCapabilities(status: JsonObject): boolean {
    const caps = status.bridgeCapabilities;
    if (!Array.isArray(caps)) return false;
    return CAPABILITIES.every((cap) => caps.includes(cap));
  }

  async function probeBridgeStatus(token?: string, signal?: AbortSignal): Promise<JsonObject | null> {
    const resolvedToken = token ?? (await getBridgeToken());
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), BRIDGE_PROBE_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const response = await fetch(buildBridgeUrl(bridgeUrl, "/status"), {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${resolvedToken}`,
        },
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.status === 401) throw new Error("BRIDGE_AUTH_FAILED");
      if (!response.ok) return null;
      const status = (await response.json().catch(() => null)) as JsonObject | null;
      if (!status || typeof status !== "object" || Array.isArray(status)) return null;
      if (status.bridgeProtocolVersion !== BRIDGE_PROTOCOL_VERSION || !hasRequiredBridgeCapabilities(status)) {
        throw new Error("BRIDGE_UPDATE_REQUIRED");
      }
      bridgeLastVerifiedAt = Date.now();
      return status;
    } catch (error) {
      if (signal?.aborted) throw new Error("Browser page request was cancelled.");
      if (error instanceof Error && ["BRIDGE_AUTH_FAILED", "BRIDGE_UPDATE_REQUIRED"].includes(error.message)) {
        throw error;
      }
      return null;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function requestBridgeShutdown(token: string, signal?: AbortSignal): Promise<boolean> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1_000);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const response = await fetch(buildBridgeUrl(bridgeUrl, "/admin/shutdown"), {
        method: "POST",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
        },
        cache: "no-store",
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      if (signal?.aborted) throw new Error("Browser page request was cancelled.");
      return false;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function ensureBridgeRunning(signal?: AbortSignal): Promise<void> {
    if (Date.now() - bridgeLastVerifiedAt < BRIDGE_VERIFIED_TTL_MS) return;
    const token = await getBridgeToken();
    let staleBridgeDetected = false;
    try {
      if (await probeBridgeStatus(token, signal)) return;
    } catch (error) {
      if (error instanceof Error && error.message === "BRIDGE_UPDATE_REQUIRED" && autoStart) {
        staleBridgeDetected = true;
      } else {
        throw error;
      }
    }
    if (!autoStart) return;

    if (!bridgeStartPromise) {
      bridgeStartPromise = (async () => {
        if (staleBridgeDetected) {
          const shutdownAccepted = await requestBridgeShutdown(token, signal);
          if (!shutdownAccepted) {
            throw new Error("BRIDGE_UPDATE_REQUIRED");
          }

          const shutdownDeadline = Date.now() + 2_000;
          let portReleased = false;
          while (Date.now() < shutdownDeadline) {
            try {
              const probe = await probeBridgeStatus(token, signal);
              if (!probe) {
                portReleased = true;
                break;
              }
            } catch (error) {
              if (!(error instanceof Error && error.message === "BRIDGE_UPDATE_REQUIRED")) {
                throw error;
              }
            }
            await sleep(100, signal);
          }
          if (!portReleased) {
            throw new Error("BRIDGE_UPDATE_REQUIRED");
          }
        }

        const child = spawn(process.execPath, [serverPath], {
          cwd: dirname(serverPath),
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: {
            ...process.env,
            CHROME_AGENT_BRIDGE_TOKEN: token,
            CHROME_AGENT_BRIDGE_TOKEN_FILE: pairingTokenFile,
          },
        });
        child.once("error", () => {});
        child.unref();

        const deadline = Date.now() + startTimeoutMs;
        while (Date.now() < deadline) {
          if (await probeBridgeStatus(token, signal)) return;
          await sleep(150, signal);
        }
        throw new Error(`Bridge did not start within ${startTimeoutMs}ms.`);
      })().finally(() => {
        bridgeStartPromise = undefined;
      });
    }

    await bridgeStartPromise;
  }

  function getBridgeRuntimeInfo(): BridgeRuntimeInfo {
    return {
      bridgeUrl,
      defaultBridgeUrl: DEFAULT_BRIDGE_HTTP_URL,
      bridgeProtocolVersion: BRIDGE_PROTOCOL_VERSION,
      pairingTokenFile,
      autoStart,
      requestTimeoutMs,
      serverPath,
    };
  }

  function invalidateVerification(): void {
    bridgeLastVerifiedAt = 0;
  }

  return {
    getBridgeToken,
    probeBridgeStatus,
    ensureBridgeRunning,
    getBridgeRuntimeInfo,
    invalidateVerification,
  };
}

const defaultManager = createBridgeProcessManager();

export function getBridgeToken(): Promise<string> {
  return defaultManager.getBridgeToken();
}

export function probeBridgeStatus(token?: string, signal?: AbortSignal): Promise<JsonObject | null> {
  return defaultManager.probeBridgeStatus(token, signal);
}

export function ensureBridgeRunning(signal?: AbortSignal): Promise<void> {
  return defaultManager.ensureBridgeRunning(signal);
}

export function getBridgeRuntimeInfo(): BridgeRuntimeInfo {
  return defaultManager.getBridgeRuntimeInfo();
}

export function invalidateBridgeVerification(): void {
  defaultManager.invalidateVerification();
}
