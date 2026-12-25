---
"prism-liquidity-agent": patch
---

Delete dead backtest-summary preformatting and the unused CLI fixed helper

`BacktestSummaryRow` carried `exitWinRates` and `avgHoldHours` fields that no renderer read (the Blood backtest summary frame renders neither), and the CLI fixed helper existed only to format those two dead fields. Removing them leaves the rendered summary byte-for-byte identical.
