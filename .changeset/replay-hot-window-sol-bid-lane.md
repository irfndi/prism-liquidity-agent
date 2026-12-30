---
"prism-liquidity-agent": patch
---

Wire offline replay onto the `StrategyLane` dispatch for the opt-in hot-window single-sided SOL bid lane: replay resolves the below-market bid band through the hot-window lane `sizeAndRange` and shares the geometric halt > oor/runaway > timebox exit verdict with live. `HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED` is removed from `UNMODELED_REPLAY_LANES`; the remaining eight opt-in lanes now carry documented code reasons why replay still cannot model them.
