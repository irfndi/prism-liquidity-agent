---
"prism-liquidity-agent": patch
---

Fix `overheadNullRate` guardrail false positives: exclude zero/unknown-deposit `tx_history_backfill` rows and ENTER rows recorded with `fillVerified: false` (unverified zero-fill phantom positions) from the live overhead cohort. Funded verified closes with missing overhead still count toward the 5% alarm.
