---
"prism-liquidity-agent": patch
---

Cache `PRAGMA table_info` column-presence checks per SQLite connection, removing the seven schema probes the per-cycle close audit ran every cycle.
