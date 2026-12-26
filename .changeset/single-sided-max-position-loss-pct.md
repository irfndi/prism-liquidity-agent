---
"prism-liquidity-agent": minor
---

Add opt-in `SINGLE_SIDED_MAX_POSITION_LOSS_PCT` (default `0` = inherit `MAX_POSITION_LOSS_PCT`) so wide single-sided entries — e.g. a 70-bin single-sided SOL bid on a high-fee choppy pool — can use a dedicated wider mark-to-market loss floor without weakening the tighter base cap on symmetric two-sided entries. Classification reads ENTRY state only (recorded entry leg USD values, else the entry/rebalance anchor vs the funded range), never the live drifting active bin, so a two-sided position that moved out of range keeps the base cap. Wired into the scan-loop `[position-loss-cap]` exit (policy + direct check), the rebalance loss-cap ordering guard, maker-unwind status, and the `[risk-watchdog]` poll. A dedicated cap `> 0` still applies when `MAX_POSITION_LOSS_PCT=0`.
