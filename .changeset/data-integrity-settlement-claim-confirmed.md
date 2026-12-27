---
"prism-liquidity-agent": patch
---

Exclude fully-recorded confirmed settlement jobs from the claim predicate and re-read the job row after claiming so a stale snapshot can never re-submit a confirmed settlement.
