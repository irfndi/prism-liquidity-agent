---
"prism-liquidity-agent": patch
---

Model the opt-in normal-lane below-spot one-sided BidAsk entry (`NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED`) in offline replay: a non-major SOL-quoted pool's normal ENTER becomes a resting single-sided Y bid below the active bin (`normal-bidask` geometry twin), stamped `entryDistribution: "bidask"`, skips the generic recenter/drift artifact while unfilled, and exits via the live resting-bid lifecycle (`[normal-bidask-runaway]` / `[normal-bidask-timebox]`). The remaining five unmodeled lanes (`SUPPORT_RANGE_ENABLED`, `BONUS_STAGE_ENABLED`, `FALLEN_ANGEL_ENABLED`, `MARKET_SCAN_ROTATION_ENABLED`, `NORMAL_LANE_ROTATION_ENABLED`) carry sharper in-code reasons.
