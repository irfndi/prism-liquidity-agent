---
"prism-liquidity-agent": patch
---

Give exit, rollback, and orphan settlement jobs deterministic ids and add an idempotent `createSettlementJob` insert so duplicate creation cannot produce two jobs (which would inflate proceeds and double-sell).
