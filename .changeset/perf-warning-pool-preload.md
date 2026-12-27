---
"prism-liquidity-agent": patch
---

Preload pools with a recent warning memory once per cycle instead of probing vec-memory tables per pool, removing ~95 SQL statements per 20-pool cycle.
