# pi-stage — Stage Web Cockpit + Chrome Inspector for Pi

> [Русская документация (README.ru.md)](README.ru.md)

All-in-one [`pi`](https://pi.dev) package bundling two tightly integrated tools in a single install:

1. **Stage Web Cockpit (`pi-stage/`)** — a standalone local Angular web UI powered directly by the Pi SDK process (3-pane workspace with project sessions, live chat/trajectory/tree view, context & run inspector, `/settings`, OAuth/API-key account management via `/login` & `/logout`, and extension dialog modals).
2. **Chrome Active Tab Inspector & Controller (`chrome-network-inspector/`)** — a security-first Bridge Protocol v5 extension letting Pi inspect and drive tabs, windows, network traffic, and page DOM inside your real, signed-in Chrome/Edge profiles.

Both work seamlessly together: `/browser` profile/tab pickers and `TAB_CLOSE_PROTECTED` close confirmations work identically in the Pi terminal TUI and inside Stage's browser modal dialogs.

---

## Quick Install

Install via Pi (npm or GitHub):

```bash
pi install npm:pi-stage
```

Or directly from GitHub:

```bash
pi install git:github.com/Pozwizd/PiExtensionsLibrary
```

Optional CLI install for launching Stage directly from any project directory:

```bash
npm install -g pi-stage
# or run on demand without global install:
npx pi-stage
```

---

## 30-Second Chrome Setup (`/browser setup`)

The loopback bridge (`127.0.0.1:17374`) starts automatically on Pi session startup or on the first browser tool call — no separate daemon terminal is needed.

1. Run inside Pi:
   ```text
   /browser setup
   ```
   This starts the bridge, ensures a pairing token exists at `~/.pi/agent/chrome-network-inspector/bridge-token`, copies the unpacked Chrome extension runtime files to a stable path (`~/.pi/agent/chrome-network-inspector/extension`), and prints both the folder path and pairing token.
2. In Chrome/Edge, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `~/.pi/agent/chrome-network-inspector/extension`.
3. Open the extension popup, set a profile label (e.g. `Chrome — Work`), paste the **Pairing Token**, and pick an access mode:
   - `read-only` (default): inspect tabs, accessibility-style page text with `@eN` refs, screenshots, images, and CDP network logs.
   - `tab-control`: open, navigate, focus, reload, close, and group tabs/windows (`Pi · <id>`).
   - `full-control`: Tier 2 DOM interaction via `interact_with_page` (`click`, `fill`, `select`, `press_key`, `scroll`, `wait`).
4. Run `/browser` inside Pi TUI or Stage to bind a profile and tab (or follow the active tab) for the current session.

---

## Launching Stage Web Cockpit

Start Stage for your current project directory in either way:

- **From inside Pi TUI:**
  ```text
  /stage open
  ```
  Use `/stage` (or `/stage status`) to view status and `/stage stop` to shut it down cleanly.
- **Standalone from any repository:**
  ```bash
  npx pi-stage
  # or if installed globally:
  pi-stage
  ```

Stage binds exclusively to `127.0.0.1` with a one-time access token and reads/writes standard Pi project sessions under `~/.pi/agent/sessions/<encoded-cwd>/`. Do not resume the same session simultaneously in both Stage and a console Pi process.

---

## Security & Tool Surface (`chrome-network-inspector`)

- **Per-profile privilege tiers:** `off`, `read-only`, `tab-control`, and `full-control` enforced inside the Chrome extension without exposing raw `eval`/CDP command injection to the LLM.
- **Origin & transport hardening:** pairing token authentication on loopback HTTP/WS, Protected Origins & Allowlist enforcement, `http://`/`https://`-only navigation guardrails (blocking `chrome://`, `file://`, `javascript:`, `data:`), private/loopback SSRF filtering, sensitive-field protection (`SENSITIVE_FIELD_BLOCKED`), and header/body secret redaction.
- **Multi-profile & multi-session safety:** `browserId` profile routing, multi-session tab leases (`409 TAB_LOCKED_BY_OTHER_SESSION`), and confirmation prompts before closing user-opened or pinned tabs (`TAB_CLOSE_PROTECTED`).
- **11 compact tools:** `get_agent_access_status`, `select_browser_context`, `list_browser_tabs`, `get_browser_tab_text`, `get_active_tab_images`, `get_active_tab_image`, `capture_active_tab`, `manage_browser_network`, `manage_browser_tab`, `manage_browser_window`, and `interact_with_page`.

Full technical reference: [`chrome-network-inspector/README.md`](chrome-network-inspector/README.md) · [`pi-stage/README.md`](pi-stage/README.md).

In-depth guides (RU): [Architecture](docs/architecture.md) · [Setup & diagnostics](docs/setup.md) · [Workflows](docs/workflows.md) · [Agent autonomy & token analysis](docs/agent-autonomy.md).

---

## Development & Verification

```bash
git clone https://github.com/Pozwizd/PiExtensionsLibrary.git
cd PiExtensionsLibrary
npm install
pi install -l .

npm test
npm run test:bridge
npm run test:extension
npm run test:adapter
npm run test:stage
npm run typecheck
npm run pack:check
```

If you modify the Angular frontend in `pi-stage/frontend/`:

```bash
npm ci --prefix pi-stage/frontend
npm run build --prefix pi-stage/frontend
```
