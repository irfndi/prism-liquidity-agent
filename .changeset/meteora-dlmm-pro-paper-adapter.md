---
"prism-liquidity-agent": minor
---

Add the Meteora DLMM Pro P1 read-only inspector and isolated paper-only adapter (Part of #521):

- Register `meteora-dlmm-pro` in the typed venue capability registry as `paper-only` (`supportsLiveExecution: false`, `clmm-ticks`, 45-range NFT cap, separate `dlmm-pro-api`/`solana-rpc` provenance).
- Add the fail-closed read-only DLMM Pro client (`engine/venues/dlmm-pro-readonly.ts`) parsing scheduled fee curves (`feePctAt`/`expectedAverageFeePct`), activation state, and circuit-breaker/action-disabled state through `poolEnterEligibility`.
- Wire `meteora-dlmm-pro` into `prism venue inspect <pool> --venue meteora-dlmm-pro [--json]` / `engine/venue-triage.ts` with tick spacing, scheduled-fee average over the hold horizon, native limit-order support, and plain-language unactivated/circuit-broken/cliff-fee warnings.
- Add the isolated paper-only lane (`engine/dlmm-pro-paper-service.ts`, `engine/dlmm-pro-market-service.ts`) over the shared CLMM paper kernel with scheduled-fee admission/accrual, fail-closed access gating, isolated `dlmm_pro_paper_positions` ledger (schema v49), config knobs, and `prism dlmm-pro-paper status|list|history|reset [--json]` reporting.
