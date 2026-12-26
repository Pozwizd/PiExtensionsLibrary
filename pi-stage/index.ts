import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { eventsFromSessionBranch } from "./journal.mjs";
import { createStageLauncher } from "./launcher.mjs";

// Optional local TUI widget and /stage [status|open|stop] launcher.
// Disabled when running inside Stage's own SDK RPC session.
export default function (pi: ExtensionAPI) {
  if (process.env.PI_STAGE_RPC === "1") return;

  const launcher = createStageLauncher();

  function renderWidget(ctx: Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1]) {
    const usage = ctx.getContextUsage();
    const line = usage?.tokens != null
      ? `${usage.tokens} / ${usage.contextWindow} tokens`
      : `${ctx.getSystemPrompt().length} system chars`;
    const st = launcher.status();
    const cockpitLine = st.running && st.url
      ? `Web cockpit: ${st.url} (/stage stop)`
      : "Launch web cockpit: /stage open (or npx pi-stage)";
    ctx.ui.setWidget("stage", [
      `Stage · ${ctx.cwd}`,
      `${ctx.model?.name ?? ctx.model?.id ?? "model"} · ${line}`,
      `${eventsFromSessionBranch(ctx.sessionManager.getBranch()).length} journal events`,
      cockpitLine,
    ]);
  }

  pi.on("session_shutdown", async () => {
    await launcher.stop();
  });

  pi.registerCommand("stage", {
    description: "Stage web cockpit: /stage [status|open|stop]",
    handler: async (args, ctx) => {
      if ((ctx as { mode?: string }).mode === "rpc") {
        ctx.ui.notify("Stage web cockpit is already active in this browser window.", "info");
        return;
      }

      const sub = args.trim().toLowerCase();
      if (sub === "open") {
        try {
          const res = await launcher.open({ cwd: ctx.cwd });
          ctx.ui.setStatus("stage", "Stage · running");
          renderWidget(ctx);
          ctx.ui.notify(
            res.alreadyRunning
              ? `Stage is already running: ${res.url}`
              : `Stage web cockpit started: ${res.url}`,
            "info",
          );
        } catch (error) {
          ctx.ui.notify(
            `Stage launch failed: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        }
        return;
      }

      if (sub === "stop") {
        const res = await launcher.stop();
        ctx.ui.setStatus("stage", undefined);
        renderWidget(ctx);
        ctx.ui.notify(
          res.stopped ? "Stage web cockpit stopped." : "Stage web cockpit is not running.",
          "info",
        );
        return;
      }

      if (sub === "" || sub === "status") {
        renderWidget(ctx);
        const st = launcher.status();
        ctx.ui.notify(
          st.running && st.url
            ? `Stage web cockpit running: ${st.url}`
            : "Stage widget updated. Run /stage open to launch the web cockpit.",
          "info",
        );
        return;
      }

      ctx.ui.notify("Usage: /stage [status|open|stop]", "warning");
    },
  });
}
