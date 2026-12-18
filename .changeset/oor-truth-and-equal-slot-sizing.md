---
"prism-liquidity-agent": patch
---

Fix OOR overstatement and equal-slot small-equity sizing: add pure range-stats (`estimateEmpiricalTimeInRange`, exact geometric total-width gate with `[range-width]` skips under the 70-bin cap, realized lifetime inRangeMs/trackedRangeMs metadata), require explicit time-in-range in expected-profit/runner net math with stable-window runner bleed fees, add `MIN_REBALANCE_NET_BENEFIT_PCT`, add `ENTRY_SIZING_MODE=slot-aware`, thread `ENTRY_SIZE_FLOOR_USD` and `MAX_OPEN_POSITIONS` equity conflicts into config diagnostics, add `MARKET_SCAN_EXCLUDE_STABLE_PAIRS`, opt-in `EXIT_IMPACT_NORMAL_LANE_ENABLED`, and net-if-closed PnL analytics.
