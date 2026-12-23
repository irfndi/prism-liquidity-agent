---
"prism-liquidity-agent": patch
---

Fee realization is now derived, and a claimed fee can no longer be stranded.

A claimed dollar re-enters its pool only when the position's measured fee rate
plus its measured mark drift is positive. Both terms are the ones the engine
already computes for the fee-decay and yield-regression exits (the fee side is
the same measured rate the claim cadence and rebalance dwell derive from), read
over a position age of at least ten minutes. Every outcome records a
`[compound-gate]` audit row naming the two rates, their sum and which bound
decided it; an unmeasured fee rate or an unverified mark refuses and names the
missing term rather than reading it as zero.

Two consequences for the shipped configuration. `MIN_COMPOUND_FEES_USD` drops
from 0.5 to 0.05 and is now only a dust floor — at the measured accrual rates
the old value put the compound floor 1.4-12.9 hours away against a 90-minute
realized median hold, so it silenced compounding rather than gating it. And
`AUTO_COMPOUND_FEES=false` with `FEE_DESTINATION=compound` now converts claimed
fees to SOL instead of leaving them in the wallet: that combination previously
reached the compound branch, returned immediately because compounding was off,
and never reached conversion, so every claim became an idle token balance. A
measured non-positive gate settles to SOL the same way. This is a behaviour
change for any live book running the default pair of knobs.

Also fixes the accrual window behind the fee rate: a pending balance divided by
a window shorter than one claim poll reported an unbounded rate (a just-claimed
position measured about 2,000 %/h on a 5 ms window, enough to approve a compound
on a pool losing 8 %/h). Such a window falls through to the pool's measured fee
APR instead.
