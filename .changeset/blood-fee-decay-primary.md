---
"prism-liquidity-agent": minor
---

Add the `fee-decay` Blood kernel family (`fee_decay_peak` + `fee_decay_fires`, cents/bps, Lean twins already in `Kernels.lean`), with a 295-row generated fixture, parity/Lean wiring and law replays, and make the live normal-lane 1h fee-decay EXIT Blood primary through the shared primary entry batch with no TypeScript twin. The retired live predicates stay in the frozen synchronous replay copy (`ops/backtest/replay/fee-decay.ts`) for `decidePool` and the offline backtest; worker absence fails safe (no EXIT, previous peak preserved).
