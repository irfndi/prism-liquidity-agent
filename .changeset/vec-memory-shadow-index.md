---
"prism-liquidity-agent": patch
---

perf(db): index vec_memory dedupe, warning checks, and pruning with a transactional shadow keys table

`MemoryService.upsert` dedupe, `hasRecentPoolWarning`, and `pruneMemory` previously scanned the vec0 virtual table (including 384-float embeddings) because auxiliary columns are unindexed. A real `vec_memory_keys` table is now maintained alongside every vec_memory insert/delete and backfilled by migration v57.
