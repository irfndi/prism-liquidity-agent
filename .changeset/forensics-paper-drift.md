---
"prism-liquidity-agent": minor
---

`prism forensics --paper-drift <paper.db|data-dir>` now reports a full paper-vs-live realism calibration: matched closed-position win rate, average return, fee yield and execution-overhead drift, explicit unpriced and null-overhead counts (never fabricated zeros), a sample-gated verdict with an advisory slippage/overhead buffer, and an optional DLMM Pro low-TVL block. The paper argument accepts a Prism data directory, the mode defaults to a 7-day window, and both databases are opened strictly read-only. The v0.26.0 spelling `--paper-drift --paper-db <path>` remains supported as a compatible alias (a bare `--paper-drift` with no path, or two differing paths, is rejected).
