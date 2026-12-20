---
"prism-liquidity-agent": patch
---

Fix two tx-history backfill correctness defects (#630, #632): deterministically undecodable transactions (malformed envelope/token-balance meta for one signature) are now classified separately from transient fetch failures, retried within a bounded budget, then quarantined with a bounded audit record (`tx_history_undecodable:<signature>`, counted as `skippedUndecodable`) so newer closes can backfill instead of the watermark wedging forever; and enhanced-path token deltas honor per-token completeness (`tokenComplete`), so a partial measurement (unattributable transfer or decimals disagreement) persists as null/unmeasured instead of being recorded as complete, while a native-only fee-payer gap no longer discards measured token deltas.
