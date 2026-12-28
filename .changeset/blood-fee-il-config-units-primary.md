---
"prism-liquidity-agent": minor
---

Make the `fee-il` and `config-units` Blood kernel families primary on the live paths (Phase 4 batch 18): the fee/IL EXIT floor, `[fee-il-gate]` ENTER floor and ×1.5 candidate leg dispatch the Blood `fee-il` kernel over the integer-exact model projected at ingestion, and the volatility price-bps normalization/comparison and wall-clock cycle derivation dispatch the Blood `config-units` kernel. The mirrored TypeScript predicates (the retired fee-il exact oracle and float exit predicate, `volatilityPriceBpsMilli`/`isHighVolatilityPriceBpsMilli`, `effectiveCyclesForDuration`) are deleted; the offline replay core keeps the frozen `ops/backtest/replay/fee-il.ts` copy, and the committed fixtures plus frozen oracles remain the parity contract.
