---
"prism-liquidity-agent": minor
---

Make the `ops-market-guards` and `normal-bidask` Blood kernel families primary (Phase 4 batch 23). All ten ops-market-guards kernels (rolling-PnL halt gate and signal, per-pool cap gate, RWA market-hours ENTER/EXIT, volume-auth fee-rate ceiling/outlier band, settlement dyadic-probe selection and retry state) and the four normal-bidask plan kernels dispatch through the shared primary batch path with no TypeScript twin on the live paths; the mirrored TS predicates are deleted and the frozen synchronous replay oracles (`ops/backtest/replay/ops-market-guards.ts`, `ops/backtest/replay/normal-bidask.ts`) back the pure replay core, fixture generators, parity gate and tests. Float/string-dependent projections (trailing sum, NYSE calendar, fee-rate bps quantization, dip-offset log math, transient error regex) stay TypeScript and are documented as skipped.
