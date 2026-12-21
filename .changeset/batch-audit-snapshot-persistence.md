---
"prism-liquidity-agent": patch
---

Batch per-cycle diagnostic persistence (audit rows + pool snapshots) into one SQLite transaction during the pool-decision loop; fails open on flush error and leaves execution-critical position/event/settlement writes immediate.
