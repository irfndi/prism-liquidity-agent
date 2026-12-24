---
"prism-liquidity-agent": patch
---

feat(cooldown): add a heavy-loss pool cooldown trigger (`HEAVY_LOSS_COOLDOWN_MS`)

Any exit that closes at a mark loss of at least `HEAVY_LOSS_COOLDOWN_PCT` (default 3%) of
its deposit now arms a per-pool cooldown of `HEAVY_LOSS_COOLDOWN_MS` (default `0` = off),
whatever its trigger class. The arm merges with the trigger-derived cooldown by max
horizon, so an exit that already armed OOR / low-yield / loss-cap keeps the longer of the
two.

The loss is the same mark identity the position loss cap uses (current value + claimed
fees + claimed rewards − deposited), exposed as `positionLossFraction`.

Field basis (2026-12-24 ledger, 178 priced closes; 108 unpriced excluded): the next close
on a pool after a losing close of ≥3% was net −$19.88 over 15 closes against +$1.19 of
foregone winners — +$6.69 incremental over the current cooldown rules. Default off keeps
every existing profile unchanged until the knob is set.
