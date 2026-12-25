---
"prism-liquidity-agent": minor
---

Wire measured exit-impact slippage into the ENTER economic gates and add a durable claimed-fee conversion retry queue.

- **Measured exit-impact in expected net profit**: a successful Jupiter exit-impact probe now feeds its measured shortfall fraction into `evaluateExpectedProfitGate` and `evaluateLaunchEntryNetGate` as `max(staticSwapCostPct, measuredExitSlippagePct)`, so a pool that passes under the static 0.5% swap-cost model is rejected when the real exit quote turns expected net profit negative (including the opt-in normal-lane probe via `EXIT_IMPACT_NORMAL_LANE_ENABLED`). Measured slippage is surfaced in the gate audit reasoning (`measured exit impact X% used as swap cost vs static Y%`).
- **Durable `fee_conversion_pending` queue (migration v58)**: failed claimed-fee conversion legs (for example Jupiter's `>100bps` price-impact cap or transient quote errors) are enqueued/upserted with the unconverted atomic remainder, estimated USD, exponential backoff, and a 6-attempt budget. Subsequent fee-claim passes drain due rows fail-open with bounded dyadic chunking (full → 50% → 25% on price-impact errors, reusing the settlement probe chunk helpers), tracking `pending → partial → converted` and terminalizing after `max_attempts`. Converted chunks record `fee_accumulation` events (no double-counted gross fees), debit conversion shortfall against the tracked position, and never block EXITs or crash a cycle.
- New adapter seam `convertFeeTokenAmount` converts a specific wallet fee-token atomic amount through the same validated Jupiter quote path; `unresolved` conversion legs are never enqueued (double-sell guard).
- Tests in `bench/exit-impact-economic-gate.test.ts` and `bench/fee-conversion-queue.test.ts` cover the 3.2% vs 0.5% rejection, enqueue/upsert, dyadic `partial → converted`, terminalization, idempotent migration + `PRAGMA quick_check=ok`, and no-double-count accounting.
