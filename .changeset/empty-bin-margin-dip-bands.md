---
"prism-liquidity-agent": patch
---

Keep forced single-sided dip bands one empty bin clear of the active bin.

`entry-range-guard` refuses to broadcast a forced single-sided band with no
empty-bin margin from the active bin (`active - upper - 1 >= 1`), but the TP
re-arm planner, the TA limit proxy and the runner half-width clamp all reached
`active - 1` — legal by the letter ("wholly below market"), zero empty bins in
practice. Live entries on those lanes were therefore planned and then rejected
by the guard at dispatch (paper lanes skip the guard, which is why simulation
looked healthy), and a modeled dip shallower than the band could carry made it
unconditional on coarse (`binStep > 25`) pools.

`MIN_ENTRY_EMPTY_BIN_MARGIN` plus `minDipOffsetBins` / `fitsBelowMarketBand`
now live in `entry-range-guard.ts` and every dip-band planner clamps against
them, so the planner and the guard cannot drift again. A runner dip too shallow
to hold any band with the margin now fails closed with a `[runner-band]` reason
instead of planning a band the guard refuses.
