# Provenance

`pi-stage/context.mjs` adapts token-estimation and occupancy ideas from
[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness),
commit `5badb15009` (MIT, copyright 2026 DeepSeek).

Retained unmodified reference sources:

- `reference/estimate.ts`: originally `packages/llm/token-meter/src/estimate.ts`.
- `reference/context-occupancy.ts`: originally `packages/client/ui-conversation/src/client/context-occupancy.ts`.

The reference files are not imported or built. Stage implements its own Angular UI;
unconnected React/Cordis components and demo styles have been removed.

See `LICENSE` for the upstream license.
