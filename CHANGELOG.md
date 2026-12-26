# Changelog

## [1.3.0] - 2026-12-07

### Added
- Unified all-in-one Pi package (`pi-stage`) bundling **Stage Web Cockpit** (`pi-stage/index.ts`, `pi-stage/cli.mjs`) and **Chrome Active Tab Inspector & Controller** (`chrome-network-inspector/index.ts`, Bridge Protocol v5).
- One-step Chrome extension onboarding via `/browser setup` (and `/browser onboard`), syncing the unpacked MV3 extension to `~/.pi/agent/chrome-network-inspector/extension`, starting the loopback bridge, and reporting the `Load unpacked` directory + pairing token.
- `/stage open`, `/stage stop`, and `/stage status` commands inside Pi TUI to launch and cleanly shut down the Stage web cockpit for the active project directory, plus fallback discovery for global Pi CLI installs.
- Tier 2 `full-control` DOM interaction (`interact_with_page` with `@eN` refs, SPA scrollable container fallback, sensitive field protection, and `settleMs` stabilization) alongside `read-only` and `tab-control` modes.
- Protected Origins / Allowlist policy, header/body secret redaction, SSRF scheme blocking, `TAB_CLOSE_PROTECTED` guardrails, multi-browser profile routing, and multi-session tab leases.
- Prebuilt Stage web cockpit bundle (`pi-stage/web/`), shared Pi project session storage, `/settings`, `/login`, `/logout`, and 3-pane run inspector.
