---
"prism-liquidity-agent": patch
---

Add a hold-duration bucket × EXIT reason cross-tab to the read-only strategy scorecard (`prism forensics --strategy-scorecard`), reading the EXIT event's recorded `exitReason` through the Blood `strategy-scorecard-ledger` read and its TS fallback, with the Blood `strategy-scorecard` frame and goldens updated to render it; mark-to-market marks at 15m/60m/4h are not reported because the ledger stores no position-valuation history.
