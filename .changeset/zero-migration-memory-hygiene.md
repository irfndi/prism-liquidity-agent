---
"prism-liquidity-agent": patch
---

Bound the per-connection SQLite prepared-statement cache with LRU eviction, stream snapshot reads and replay seed/audit reads instead of materializing extra driver row arrays, and add a WAL checkpoint truncation guardrail to lifecycle maintenance.
