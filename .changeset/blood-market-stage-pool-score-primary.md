---
"prism-liquidity-agent": minor
---

Make the `market-stage` and `pool-score` Blood kernel families primary on the live paths (Phase 4 batch 22): the ENTER-only market-stage posture (crash block, thin fee-floor/size throttle) dispatches the `market-stage` kernel over integer stage codes and bps multipliers, and the pool-score composite dispatches the `pool-score` penalty ladder and final centi clamp. The mirrored TypeScript twins (`resolveMarketStageEntryPolicy`, `poolScorePenaltyBps`, `poolScoreFinalCenti`) are deleted; float classifiers/curves stay TypeScript, the frozen fixtures and fixture-authoring oracles remain the parity contract, and the live scan-set rebuild and scan-diag callers now await the kernel dispatch (fail-open posture for market-stage, fail-closed unscored result for pool-score).
