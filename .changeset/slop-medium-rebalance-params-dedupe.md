---
"prism-liquidity-agent": patch
---

Reuse risk-service's rebalance-param equivalence helper in proposal dispatch instead of keeping a second copy of the comparison, and preserve the trusted original's `strategySpec` when an echoed proposal omits it.
