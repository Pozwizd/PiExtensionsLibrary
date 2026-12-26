import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { messageText } from "./journal.mjs";

function managedPiCli() {
  try {
    const root = join(homedir(), ".pi", "agent", "install");
    const version = readFileSync(join(root, "current-version"), "utf8").trim();
    if (!/^[0-9A-Za-z._+-]+$/.test(version)) return;
    return join(root, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
  } catch { return undefined; }
}

export function resolvePiCli(explicit) {
  const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  const candidates = [
    explicit,
    process.env.PI_CLI,
    managedPiCli(),
    join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    join(homedir(), ".npm-global", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    join(dirname(process.execPath), "..", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
    join(dirname(process.execPath), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
  ].filter(Boolean);
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error("PI_CLI_NOT_FOUND");
  return found;
}

function labelOf(entry) {
  const message = entry?.message;
  const text = messageText(message).split("\n")[0]?.trim();
  if (text) return text.slice(0, 96);
  return message?.role || entry?.type || "entry";
}

export function flattenTree(nodes, depth = 0, out = []) {
  for (const node of nodes || []) {
    const entry = node?.entry;
    if (entry?.id) {
      out.push({ id: entry.id, parentId: entry.parentId ?? null, depth,
        type: entry.type || "", role: entry.message?.role || "", label: node.label || labelOf(entry) });
    }
    flattenTree(node?.children, depth + 1, out);
  }
  return out;
}
