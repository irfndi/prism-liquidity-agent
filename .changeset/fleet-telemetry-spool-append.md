---
"prism-liquidity-agent": patch
---

fix(telemetry): append fleet telemetry spool events in O(1) instead of rewriting and re-validating the whole NDJSON spool on every enqueue, with lazy cap compaction that keeps atomic replacement, 0600 permissions, and torn/corrupt line tolerance.
