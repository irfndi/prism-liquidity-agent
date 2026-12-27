---
"prism-liquidity-agent": patch
---

Reconcile the `vec_memory_keys` shadow index when its row count diverges from `vec_memory`, so an old binary writing during a rollout overlap cannot silently desync dedupe/pruning.
