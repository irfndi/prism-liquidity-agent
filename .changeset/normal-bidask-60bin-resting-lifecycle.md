---
"prism-liquidity-agent": minor
---

Normal-lane below-spot BidAsk resting bid: the opt-in entry now preserves its full-span depth floored at `NORMAL_BIDASK_MIN_BAND_BINS` (default 60, capped at one Meteora position), decouples its dip from `TA_LIMIT_DIP_PCT`, refuses a non-SOL quote instead of centering Spot, prices `[expected-profit]` on the real bid band, and stamps `positionMode: "normal-bidask"` for a resting-bid lifecycle that never chases the top, suppresses the premature OOR-above profit lock, releases unfilled bids via opt-in runaway/timebox exits, and logs the initial above-band OOR state instead of paging a critical alert.
