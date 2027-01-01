---
"prism-liquidity-agent": patch
---

Route the replay TA-exhaustion confluence through the batched Blood seam (`exit-ta-guards` `ta_exhausted`), so the offline replay core no longer carries its own copy of the gate, and document the remaining frozen `engine/*-replay.ts` mirrors and why each stays TypeScript. Offline replay/backtest output is unchanged.
