---
"prism-liquidity-agent": patch
---

DAMM recorder eligibility and pruning now fall back to `first_seen_ms` when `created_at_ms` is NULL, so pools missing a Gecko creation date are still bar-recorded and eventually pruned.
