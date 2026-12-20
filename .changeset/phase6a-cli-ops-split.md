---
"prism-liquidity-agent": patch
---

refactor(phase6a): split `ops/backtest.ts` and the largest CLI modules (`config`, `portfolio`, `doctor`, `update`) into cohesive modules under `ops/backtest/*` and `cli/lib/*`, bringing every module below 1,000 lines and removing `ops/backtest.ts` and `cli/config.ts` from the file-size ratchet.
