import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { eventsFromSessionBranch } from "./journal.mjs";

// Optional local TUI widget only. Stage itself starts with `npm run stage`.
// No server, inbox, session publisher, background timer or /web compatibility path.
export default function (pi: ExtensionAPI) {
  if (process.env.PI_STAGE_RPC === "1") return;

  pi.registerCommand("stage", {
    description: "Show local session context (launch the web app with npm run stage)",
    handler: async (_args, ctx) => {
      const usage = ctx.getContextUsage();
      const line = usage?.tokens != null
        ? `${usage.tokens} / ${usage.contextWindow} tokens`
        : `${ctx.getSystemPrompt().length} system chars`;
      ctx.ui.setWidget("stage", [
        `Stage · ${ctx.cwd}`,
        `${ctx.model?.name ?? ctx.model?.id ?? "model"} · ${line}`,
        `${eventsFromSessionBranch(ctx.sessionManager.getBranch()).length} journal events`,
      ]);
      ctx.ui.notify("Stage widget updated. Web app: npm run stage", "info");
    },
  });
}
