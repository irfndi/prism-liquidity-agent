---
"prism-liquidity-agent": minor
---

Rank discovered scan-set candidates by the Blood-ported composite pool score and add an opt-in normal-lane below-spot one-sided BidAsk entry mode.

- `engine/scan-set.ts` now computes `computePoolScore(poolScoreInputFromDiscoveredPool(pool, { nowMs }))` from the already-fetched market/launch universe rows (zero extra RPC) and orders discovered non-held candidates by composite score descending, tie-broken by measured `feeAprPct` then pool address. Held pools and explicit configured/pinned pools still lead the scan set, and a draining-TVL high-raw-APR trap no longer outranks a healthier composite-scored pool.
- `engine/normal-bidask-entry.ts` adds the pure `resolveNormalBelowSpotBidAskPlan` resolver (`NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED=true` opt-in, disabled by default): non-major pools get a below-spot band with `upperBinId = activeBinId - MIN_ENTRY_EMPTY_BIN_MARGIN - dipOffsetBins`, decoupled band width (`bandBins = clamp(halfWidthBins, minBins, maxBins - 1)`), `strategySpec: "bidask"`, and `forceSingleSided: "y"`; major pools and invalid inputs fall back to centered planning.
- Normal-lane entry planning (`engine/cycle/live-entry-lanes.ts`) attaches the plan to the decision, and paper/live execution (`engine/cycle/paper-execution.ts`, `engine/cycle/live-entry.ts`) plus gate screening (`engine/cycle/entry-geometry.ts`) honor its explicit funded bounds with the PR #887 forced-single-sided accounting.
- Adds `bench/normal-bidask-entry.test.ts`, composite-score ranking tests in `bench/scan-set.test.ts`, and the planner in `bench/entry-dip-band-guard.tear.ts`.
