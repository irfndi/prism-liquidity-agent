---
"prism-liquidity-agent": patch
---

Model the bid-ask flip REBALANCE and the paper SOL deep-bid research launch lane in offline replay. `BIDASK_FLIP_ENABLED` now reshapes an OOR-below `entryDistribution="bidask"` position into an above-market ask ladder (`evaluateBidaskFlip`); `SOL_BID_RESEARCH_ENABLED` opens the launch-mode single-sided SOL deep bid (`resolveSolBidBand`), tracks the paper fill marker, reprices an unfilled bid upward (`planRunnerChaseUp`), and runs the launch lifecycle exits (`launch-exit` kernel) once filled. Both leave `UNMODELED_REPLAY_LANES`; the remaining five lanes (`SUPPORT_RANGE_ENABLED`, `BONUS_STAGE_ENABLED`, `FALLEN_ANGEL_ENABLED`, `MARKET_SCAN_ROTATION_ENABLED`, `NORMAL_LANE_ROTATION_ENABLED`) carry sharper in-code reasons.
