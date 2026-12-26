---
"prism-liquidity-agent": patch
---

Backtest CLI now rejects missing or invalid `--source`/`--days`/`--pools`/`--db`/`--seed` values instead of silently ignoring them, the replay drift-exit path arms the pool cooldown, and the replay-limitations banner no longer claims six portfolios/$60K.
