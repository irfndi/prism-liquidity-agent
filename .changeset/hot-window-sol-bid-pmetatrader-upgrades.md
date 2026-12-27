---
"prism-liquidity-agent": minor
---

Add four opt-in upgrades to the `HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED` below-market SOL bid lane, derived from the 478-position / +136 SOL PMetaTrader study (all knobs default to the pre-existing behavior when unset):

- `HOT_WINDOW_MIN_BASE_FEE_PCT` (default `0` = off, bounded 0–20): reject a hot entry whose measured base fee is below the configured tier, failing closed on an unmeasured base fee. Empirically 1% base-fee pools were break-even while ≥2% cleared and 5% returned ~27× more.
- `HOT_WINDOW_SOL_BID_TOP_OFFSET_PCT` (default `0` = the original `activeBinId − 2` edge, bounded 0–0.75): push the bid's top edge a requested price drop below spot (the empirical `−8%..−24%` band with an empty gap above the range), never under-covered and never clamped — infeasible requests skip the ENTER with a `[hot-window-sol-bid]` reason.
- `HOT_WINDOW_SOL_BID_RUNAWAY_PCT` (default `0` = off, bounded 0–5): close and re-center an UNFILLED bid left behind by a configured upside rally (the empirical +22% reset), measured from the persisted entry/re-anchor valuation bin with a fail-open on an unknown anchor.
- `HOT_WINDOW_SOL_BID_EXIT_ON_BELOW_RANGE` (default `true` = the original immediate stop): `false` holds a blown-through dip until recovery, the `HOT_WINDOW_HOLD_MAX_MS` timebox, the daily halt, or the sovereign loss cap; on that path a below-range snapshot also counts as fill evidence so a gap-through-and-recover dip is sold as a filled recovery instead of looking "still resting".
