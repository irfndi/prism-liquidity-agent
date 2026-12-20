---
"prism-liquidity-agent": patch
---

Fix two tx-history backfill audit findings (#630, #632): deterministically undecodable transactions (malformed balance/meta decode errors that fail identically forever) are now classified by `isPermanentDecodeError` and terminally quarantined after a bounded 3-sweep budget (`skippedQuarantined`, audited) instead of wedging the watermark forever — transient transport failures never enter the budget and still retain the watermark, and partial enhanced-path token deltas (token-incomplete per `computeWalletTransactionDelta`) now record as unmeasured `null` with `complete: false` provenance instead of being booked as complete measurements. Formalized in `TxHistory.tla` with the `TxHistoryQuarantineBuggy` negative control (early quarantine must violate `QuarantineOnlyAfterBoundedFailures`).
