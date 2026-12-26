---
name: pi-stage
description: Use Stage when the user wants a standalone browser UI for Pi sessions, tool trajectory, or context inspection.
---

# Stage

Start Stage in the project using `/stage open` inside Pi TUI, or run `pi-stage` / `npx pi-stage` (`npm run stage` inside the source repo). Stage owns a Pi SDK runtime in its own host process; it is not a TUI mirror and does not use `/web`.

By default it creates a new session in the same project store as the Pi console: `~/.pi/agent/sessions/<encoded-cwd>/`. Session-directory environment/settings overrides also apply. Resume is explicit, restricted to the current project's selected store, and asks the user to confirm no console is writing that session. This is not an automatic console lock. Never write the same session from two agents. Stop via `/stage stop` (when launched from TUI) or Ctrl+C in the launcher.

Read `../../README.md` for supported commands (`/tree`, `/model`, `/thinking`, `/resume`, `/name`, `/new`, `/clone`, `/compact`, `/settings`, `/login`, `/logout`, `!shell`) and limitations. Do not claim full TUI parity: custom terminal components (`ctx.ui.custom()`), full CLI builtin parity, and extension-triggered runtime replacement are not yet implemented.
