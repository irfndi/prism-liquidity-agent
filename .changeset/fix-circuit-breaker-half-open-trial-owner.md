---
"prism-liquidity-agent": patch
---

Fix `CircuitBreaker` half-open trial ownership so stale pre-open executions finishing with non-retriable errors can no longer clear the active half-open trial flag and allow concurrent half-open probes (#738).
