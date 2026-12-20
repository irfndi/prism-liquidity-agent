---
"prism-liquidity-agent": patch
---

Anchor the previously unanchored Lean kernels to their TS counterparts: dispatch `stats_source_measured`, `stats_source_comparable`, and `settlement_retry_state` in the `prism-kernels` probe CLI (with the numeric encodings documented: stats source 1=datapi / 2=geckoterminal / 0=unmeasured, settlement outcome 0=terminal / 1=retryable / 2=prepared-no-signature), add direct correctness/monotonicity laws for `alloc_headroom_c` (`max(0, cap-exposure)`), and add TS parity probes covering all stats-source pairings plus invalid ids, every settlement-retry input combination at the expiry boundary (including signed prepared jobs), and direct alloc-headroom vectors at/over the cap. Kernel semantics were verified against the current TS (`isMeasuredStatsSource`/`hasCompatibleMeasuredStatsSource`, `retryableJob`, per-pool allocation headroom) — no behavior change.
