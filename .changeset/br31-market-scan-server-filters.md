---
"prism-liquidity-agent": patch
---

BR 31: push the market gate's conservative fee/TVL, turnover and volume floors into the Meteora Data API `filter_by` query, shrinking each market-scan universe refresh by 51% measured wire bytes (201 -> 90 rows, 106,710 -> 52,313 B br) while preserving the JS gate and operator-filter/fallback behavior.
