---
"prism-liquidity-agent": minor
---

Replace the uncapped `activeShareEstimate` (25×–50× concentration) in live economic and bleed gates with measured active-bin share, and price live rebalancing on forward incremental fee capture instead of past pending fees.

- `engine/fee-capture.ts`: `runnerSignedNetVelocityUsd` / `expectedNetProfitUsd` / `expectedEnterProfitUsd` accept an optional pre-resolved `activeBinShare` (or `measuredActiveBinLiquidityUsd`) and otherwise fall back to the capped concentration share (`≤ 5×`, never the uncapped model). Added `rangeActiveShare`, `forwardRangeCaptureUsd`, and `forwardRebalanceBenefitUsd` (forward capture delta minus rent, gas and crystallized IL).
- `engine/cycle/entry-economic-gates.ts`, `engine/cycle/live-rebalance-evaluation.ts`, `engine/cycle/live-entry-lanes.ts`: thread valued active-bin depth from the already-fetched `frame.cycleBinArray` (zero extra RPC) into `[expected-profit]`, `[entry-net-gate]`, `[net-bleed]`, and rotation fee estimates; normal rotation arms persist the resolved `shareEstimate` for revalidation.
- `engine/adapter/live/position-exit.ts` + `engine/cycle/live-rebalance-evaluation.ts`: `simulateRebalance` keeps `estimatedFeesUsd` / `claimableFeeXAtomic` / `claimableFeeYAtomic` strictly as fill/claim telemetry and computes `netBenefitUsd` from forward incremental capture over the rebalance dwell horizon minus rent + gas + crystallized IL. Paper rebalance estimates use the same measured/capped share chain.
- `engine/cycle/live-rebalance-evaluation.ts` (`buildPhase2RebalanceDecision`): recovery `forceRebalance` now requires strictly positive adjusted forward carry (`> 0`); non-positive carry is withheld with an explicit `[recovery-gate] force-rebalance withheld` audit note and falls through to HOLD/EXIT.
