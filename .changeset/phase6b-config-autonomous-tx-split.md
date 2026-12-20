---
"prism-liquidity-agent": patch
---

Phase 6B god-file modularization: split `engine/config-service.ts` into
`engine/config/types*.ts` and cohesive `engine/config/sections/*` loaders,
`engine/autonomous-runtime.ts` into `engine/autonomous/*` (safety pauses, daily
baseline, settlement retry/execution/actualization, orphan sweeps), and
`engine/tx-history-reconcile.ts` into `engine/tx-history/*` (types, DLMM
decoding/event folding, sweep, RPC endpoint pool, HTTP chain). Each entry point
is now a thin composition/barrel under the 2,000-line default cap and all three
`FILE_CAPS` entries are removed. Move-only: no behavior, schema, or public
export-surface changes; import boundaries stay at the same single allowed SCC.
