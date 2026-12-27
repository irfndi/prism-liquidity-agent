---
"prism-liquidity-agent": minor
---

Add the opt-in 1h entry-overextension guard (`ENTRY_MAX_1H_PUMP_PCT`, default 0 = inert): a new `[overextension-gate]` ENTER rejection blocks entries when the pool's measured ~1h price change exceeds the configured percent ceiling, while unknown/cold 1h history fails open and EXIT/REBALANCE are never touched. Field basis (prism-new audit): entries after a >+8% 1h vertical pump lost $14.18 across 21 trades (Cheese +25.7%/+18.4%, TAPP +17.3%, SOLC +14.9%), versus +$8.86 across 61 entries at ≤+8%.
