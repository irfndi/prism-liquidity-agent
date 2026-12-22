---
"prism-liquidity-agent": patch
---

Make twelve `AppConfig` knobs required where two call sites disagreed about what an unset value meant.

Each field below is always populated by the config parser, yet call sites re-invented a fallback with `??`. Where two sites disagreed, the effective value of a knob depended on which code path priced the trade:

| field | parser default | contradicting call-site fallback |
| --- | --- | --- |
| harvestTxCostUsdEst | 0.001 | 0 (live EXIT close costs, `prism close`) |
| runnerSwapCostPct | 0.005 | 0 (live EXIT close costs, `prism close`) |
| feeCaptureHarvestCostUsd | 0.01 | 0 (live EXIT close costs, `prism close`) |
| rpcMinIntervalMs | 250 | 50 (adapter RPC pacer) |
| churnMaxEntriesPerPoolPerDay | 4 | 0 (disabled the churn cap) |
| fallenAngelMinTvlUsd | 50 000 | 0 (disabled the TVL floor) |
| minReentryCooldownMs | 2 h | 0 (no cooldown) |
| maxPositionAgeMs | 7 d | 0 (disabled the age backstop) |
| feeStarvationAgeMs | 3 d | 0 (disabled the starvation exit) |
| liquidityDrainLookbackSnapshots | 12 | 2 |
| entrySizeFloorUsd | 10 | 0 |

The close-cost trio is the sharpest case: the live EXIT debited nothing on one path and the configured per-tx cost on another, inside the model that feeds realized PnL, the realized-PnL halt and the per-pool kill switch. A live close now always debits the exit-swap leg, the entry/exit transactions and the daily claim transactions, so a restarted e2e close books 7.962 net of 8.062 gross-minus-deposit and the settlement records its `settlement_actualized` CLAIM row (the post-swap figure differs from the close-time booking by exactly the swap leg the settlement path does not re-debit — previously both agreed because both were cost-free).

The twelve fields are required on the config type, so `tsc` enumerates every consumer, and the `??` defaults are gone from every call site that holds the config. The manual-close helper takes the three close-cost knobs as required inputs, so an unpriced close states its zero cost explicitly instead of borrowing a comment-defaulted fallback. No behaviour changes for a parsed config — the parser already supplied these values on every path; only callers that could never receive one (partial fixtures and the narrow cost-free seams) now have to say so.

One fixture-level consequence, recorded rather than papered over: the live economic-exit maturity floor is cost-aware (`resolveExitMaturityMs` scales it by the modeled round-trip cost) while the replay kernel carries no close-cost model. `bench/live-vs-replay-parity.test.ts` only agreed before because its shared fixture omitted the cost knobs entirely; that one scenario now pins them to zero with a comment naming the gap, which stays open for a follow-up rather than being silently widened into the harness.

Deliberately out of scope: the narrow partial-input interfaces that mirror these fields (`LiveExecDeps`, the paper parity/ledger deps, the depeg and market-gate config sources, the doctor check inputs) keep their own optional fallbacks. They are a separate seam and are the next stage's baseline — 24 `??` sites remain on these twelve fields across them.
