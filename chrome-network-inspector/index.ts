import {
  formatSize,
  truncateHead,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createBrowserExtension } from "./adapter/tools/index.ts";
import type { PiExtensionAPI } from "./adapter/types.ts";

export default function chromeActiveTabText(pi: ExtensionAPI) {
  createBrowserExtension(pi as unknown as PiExtensionAPI, {
    Type,
    truncateHead,
    formatSize,
  });
}
