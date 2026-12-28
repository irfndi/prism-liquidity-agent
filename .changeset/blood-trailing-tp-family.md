---
"prism-liquidity-agent": minor
---

Add the `trailing-tp` Blood kernel family (`trailing_tp_armed` + `trailing_tp_fires`, integer cents/bps over the positive-PnL-floored trailing take-profit) with a new Lean twin in `native/lean/PrismFormal/Kernels.lean` and its laws in `Laws.lean`, a 426-row generated fixture (`scripts/blood/gen-trailing-tp-fixtures.ts`, `oracle-trailing-tp.ts`, `parity-trailing-tp.ts`), Lean parity row checks, and `native/blood/kernel_tests.blood` law replays. The family ships fixture-covered and unwired because the live `evaluateTrailingTakeProfit` call site (`engine/trailing-tp.ts`) passes float USD/fraction inputs rather than integer cents/bps; wiring to Blood primary awaits an integer-exact host projection.
