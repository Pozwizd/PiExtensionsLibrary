import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSdkAgent } from "./sdk-agent.mjs";
import { createAccessToken, readPort, startStageServer } from "./server.mjs";

function browserAppPath() {
  const home = homedir();
  const candidates = [
    join(process.env.PROGRAMFILES || "C:\\Program Files", "Google/Chrome/Application/chrome.exe"),
    join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google/Chrome/Application/chrome.exe"),
    join(process.env.LOCALAPPDATA || join(home, "AppData/Local"), "Google/Chrome/Application/chrome.exe"),
    join(process.env.PROGRAMFILES || "C:\\Program Files", "Microsoft/Edge/Application/msedge.exe"),
  ];
  return candidates.find((path) => existsSync(path));
}

function openBrowser(url) {
  const app = browserAppPath();
  if (app) {
    const child = spawn(app, [`--app=${url}`, "--window-size=920,640"], { detached: true, stdio: "ignore" });
    child.once("error", () => openDefault(url));
    child.unref();
    return;
  }
  openDefault(url);
}

function openDefault(url) {
  if (process.platform === "win32") {
    spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    return;
  }
  spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
}

const preferred = readPort(process.env.STAGE_PORT);
const token = createAccessToken();
const cwd = process.env.STAGE_CWD || process.cwd();
const agent = createSdkAgent({ cwd, cliPath: process.env.PI_CLI, session: process.env.STAGE_SESSION });
let server;
let lastError;

for (let port = preferred; port < preferred + 8; port++) {
  try {
    server = await startStageServer({ port, token, mode: "sdk", agents: agent });
    break;
  } catch (error) {
    lastError = error;
    if (error?.code !== "EADDRINUSE") throw error;
  }
}

if (!server) throw lastError instanceof Error ? lastError : new Error("STAGE_PORT_IN_USE");

// Startup extensions may request a dialog before the agent is ready.
process.stdout.write(`${server.url}\n`);
if (process.env.STAGE_OPEN !== "0") openBrowser(server.url);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await server.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("message", (msg) => {
  if (msg && typeof msg === "object" && msg.type === "shutdown") void shutdown();
});
try {
  await agent.start(server.hub);
  process.stdout.write('Stage agent ready (SDK)\n');
} catch (error) {
  await server.close();
  throw error;
}
