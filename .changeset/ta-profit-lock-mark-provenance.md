---
"prism-liquidity-agent": patch
---

Require a verified current mark (`valueMarkKnown === true`) before the TA `[ta-profit-lock]` EXIT can vote. A cached/snapshot paper mark (unknown provenance from a degraded pool read) no longer locks profit on a stale price; live blind marks were already suppressed by the stale-read guard. Adds regression coverage for the cached-vs-fresh profit-lock split and a PositionsRisk TLA+ total-open-cap negative control.
