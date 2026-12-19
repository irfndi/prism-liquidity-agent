---
"prism-liquidity-agent": patch
---

Phase 4 god-file modularization: split `makeAdapterLive` into explicit capability factories under `engine/adapter/live/*` (runtime context, prices/metadata, bin slices, market/pool reads, wallet/positions, swaps, entry, exit, claims/rewards) so `engine/adapter-service.ts` is a thin composition and drops off the file-size ratchet. Move-only: no behavior, retry, breaker, or fail-closed semantics change.
