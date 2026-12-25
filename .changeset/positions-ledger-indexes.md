---
"prism-liquidity-agent": patch
---

perf(db): index the closed positions ledger for the per-cycle PnL guards. Expression and partial covering indexes remove full closed-ledger scans from the pool kill-switch/System One reads, rolling-halt windows, and realized-PnL sums; the harness position snapshot fallback now aggregates in SQL instead of materializing every closed row.
