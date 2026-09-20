---
name: pi-stage
description: Open the Stage web cockpit when the user wants a browser UI for the current Pi session, a trajectory of tool calls, or a context inspector. Use when they say /web, Stage, or ask to see context tokens.
---

# Stage

Stage is a local Pi package. It does not spawn a second agent.

## When to use

- User wants a browser cockpit instead of only the TUI
- User asks to see tool trajectory or context usage
- User says `/web` or "Stage"

## How

1. Tell the user to run `/web` in this Pi session, or wait if they already did.
2. Default URL is `http://127.0.0.1:31415/?token=...`. The token is required.
3. `/stage` updates the TUI widget without opening a browser.
4. `/stage-stop` shuts the server down.

Do not start a second Pi process. Prompts typed in the cockpit become messages in the current session.
