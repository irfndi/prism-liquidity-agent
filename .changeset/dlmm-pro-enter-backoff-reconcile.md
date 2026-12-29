---
"prism-liquidity-agent": patch
---

Back off repeated live DLMM Pro ENTER failures per pool (exponential from 15 minutes, capped at 4 hours, persisted) instead of re-attempting every scan cycle, and prove a failed `addLiquidity` after a successful `openPosition` closes the zero-liquidity position and releases its entry intent so ENTER stops blocking on the pool.
