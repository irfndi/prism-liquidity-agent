---
"prism-liquidity-agent": minor
---

Per-pool consecutive-loss breaker materiality floor + stale-close guard

`POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES` now ignores immaterial scratch closes: a negative close counts as a material loss only when `abs(realizedPnlUsd) >= POOL_PNL_KILL_SWITCH_MIN_LOSS_USD` (default $0.50) OR `abs(realizedPnlUsd) / depositedUsd >= POOL_PNL_KILL_SWITCH_MIN_LOSS_PCT` (default 1%; both floors 0 restores count-every-negative-close). Immaterial negatives are skipped, neither counting toward nor breaking the streak. Consecutive-loss cooldowns are also anchored to the newest material losing close (`min(now + cooldownMs, latestLossClosedAt + cooldownMs)`) and skip stale closes older than the cooldown, so tightening the limit or widening the cooldown can never retroactively ban a pool from historical closes.
