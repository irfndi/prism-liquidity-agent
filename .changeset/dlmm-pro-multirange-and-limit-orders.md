---
"prism-liquidity-agent": minor
---

Add Meteora DLMM Pro Slice 3: validated 1–45 tick-range positions
(`validateDlmmProRanges`, multi-range open/add/remove on the opt-in live
adapter), native limit-order unwind over `evaluateMakerUnwind`
(`engine/venues/dlmm-pro-limit-orders.ts`, EXIT-sovereign cancel/close), and
the `native/tla/DlmmProLive.tla` formal model with three negative controls.
`DLMM_PRO_LIVE_ENABLED` stays default-off and the venue registry stays
`paper-only`.
