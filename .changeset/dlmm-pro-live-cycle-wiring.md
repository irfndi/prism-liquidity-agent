---
"prism-liquidity-agent": minor
---

Add Meteora DLMM Pro Slice 4: the opt-in live cycle coordinator
(`engine/dlmm-pro-live-cycle.ts`) with exit-sovereign reconcile/stale-read
handling, both-legs-or-NULL USD/SOL settlement, native limit-order unwind with
mandatory market fallback, gated ENTER behind `DLMM_PRO_LIVE_ENABLED`, and the
tiny canary caps `DLMM_PRO_LIVE_MAX_SIZE_USD` (default 25) and
`DLMM_PRO_LIVE_MAX_OPEN_POSITIONS` (default 1). The live adapter's
decrease/claim/close paths are now truly EXIT-sovereign: they stay signable
and executable after the entry flag is turned back off. `DLMM_PRO_LIVE_ENABLED`
stays default-off and the venue registry stays `paper-only`.
