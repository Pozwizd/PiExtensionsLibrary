---
name: pi-stage
description: Use Stage when the user wants a standalone browser UI for Pi sessions, tool trajectory, or context inspection.
---

# Stage

Run `npm run stage` from the project. Stage owns a Pi SDK runtime in its own host process; it is not a TUI mirror and does not use `/web`.

By default it creates a new session in `~/.pi/agent/stage/sessions/`. Resume is explicit and restricted to Stage files. Do not open those files for writing in a console at the same time. Stop via Ctrl+C in the launcher.

Read `../../README.md` for supported commands and limitations. Do not claim full TUI parity: custom terminal components, login/settings, CLI builtin parity, and extension-triggered runtime replacement are not yet implemented.
