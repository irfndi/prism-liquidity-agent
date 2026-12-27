---
"prism-liquidity-agent": patch
---

Repair a partially backfilled tx-history row on the next sweep: when the closed position row already exists, missing ENTER/EXIT events are written instead of treating the row as fully known.
