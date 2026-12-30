---
"prism-liquidity-agent": patch
---

Seed the market-stage SOL/USD daily ring from measured ledger closes on cold start, carry over the last persisted stage on a cycle-0 warm start (no spurious unknown overwrite), and add a `prism forensics` market-stage PnL/win-rate attribution report.
