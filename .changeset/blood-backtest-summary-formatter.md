---
"prism-liquidity-agent": minor
---

`prism backtest` now builds a plain `BacktestSummary` document per pool and prints one readable block from it (configuration table, bootstrap CIs, walk-forward split, stress grid) instead of the interleaved JSON log lines; Blood renders the same document (`native/blood/backtest_summary_frame.blood`) against goldens the TypeScript formatter pins.

Money in the backtest output prints as `+$12.34` / `-$4.05` without locale grouping, and config rows are fixed-width aligned.
