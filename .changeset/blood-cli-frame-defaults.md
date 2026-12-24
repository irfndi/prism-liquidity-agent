---
"prism-liquidity-agent": minor
---

`prism scan-diag` and the `prism backtest` summary now default to their Blood renderers (`native/blood/scan_diag_frame.blood`, `native/blood/backtest_summary_frame.blood`) when the Blood binary resolves, using the same resolution order as `prism tui` (`PRISM_BLOOD_BIN`, bundled `lib/prism-blood-kernels`, `PATH`, then the source parity build). When no binary resolves (or it fails to render), both commands fall back to the TypeScript formatter with one line on stderr; the committed goldens remain unchanged.
