---
"prism-liquidity-agent": patch
---

Speed up `parseRuleIdsJson` by replacing the per-call Effect Schema decoder with a validated `JSON.parse` (array of strings), cutting per-row parse overhead in `getRecentDecisions` while preserving invalid-input `null` handling.
