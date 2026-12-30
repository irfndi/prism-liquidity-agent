---
"prism-liquidity-agent": minor
---

Add the opt-in win-aware daily pool churn ceiling (`CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY`, default `0` = off). When enabled and a pool's most recent closed position has a measured finite `realizedPnlUsd > 0`, the churn guard allows up to that many entries per pool per UTC day instead of the strict `CHURN_MAX_ENTRIES_PER_POOL_PER_DAY` base cap; losing, breakeven, unpriced (`NULL`), non-finite, and never-closed pools stay strictly at the base cap (fail-closed). Exits, loss caps, cooldowns, and every other risk/safety gate are unchanged.
