---
"prism-liquidity-agent": patch
---

Enforce one EXIT event per position with a partial unique index (deduplicating legacy rows) so settlement actualization and PnL readers always select the same event.
