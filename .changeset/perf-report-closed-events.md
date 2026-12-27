---
"prism-liquidity-agent": patch
---

`prism report` / the report read model load closed-position events in one batched query instead of one per-position query, removing a closed-ledger N+1.
