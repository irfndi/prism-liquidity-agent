---
"prism-liquidity-agent": patch
---

Send a critical `exit_failed` alert when a protective or cycle live EXIT fails, carrying the pool, position, reasoning, and error instead of only writing a warning log.
