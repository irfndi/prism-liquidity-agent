---
"prism-liquidity-agent": minor
---

Fix remaining stranded fee-claim paths, track fee disposition visibly, and add the deterministic fee-realization paper A/B harness (#594).

- `engine/cycle/live-claim-fees.ts`: convert any un-compounded claim remainder, post-claim compound refusal, failed rebalance or unpriced claim to SOL instead of leaving tokens in the wallet; record conversion failures/unresolved legs and missing conversion seams as durable `fee_conversion_failure`/`fee_conversion_unresolved` events with `bookedNetFeesUsd` and `pendingIdle`; stamp disposition metadata on CLAIM/COMPOUND/accumulation events.
- `engine/fee-disposition.ts` + `engine/report-analytics.ts`: additive `feeDisposition` report block summarizing idle fee tokens, compounded fees, SOL/quote conversions, conversion shortfall and retention/efficiency from `position_events`.
- `engine/fee-realization-ab.ts`, `engine/fee-realization-ab-fixtures.ts`, `scripts/fee-realization-ab.ts`: deterministic offline A/B harness comparing legacy claim-to-wallet, current default fallback, `AUTO_COMPOUND_FEES=true` and `FEE_DESTINATION=accumulate-sol` across normal/runner/hot fixed replay fixtures, with explicit PASS/FAIL thresholds documented in `docs/fee-realization-ab.md`.
- Bundled profiles stay unchanged (`profiles/default.toml` keeps `AUTO_COMPOUND_FEES=false`); operator guidance for runner/hot profiles is documented rather than promoting defaults without live paper evidence.
