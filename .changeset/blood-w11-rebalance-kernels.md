---
"prism-liquidity-agent": patch
---

Port the Wave 1 P0-3 rebalance-benefit and recovery-force kernels to Blood (W11).

- **Rebalance crystallization debit + recovery-force (`rebalance-force`)**: new `native/blood/rebalance_force_kernels.blood` ports `adjusted_rebalance_benefit_cents`, `rebalance_benefit_ok` and `rebalance_force_ok` against `adjustedRebalanceBenefitUsd` / `phase2RebalanceVerdict` (with the effective minimum-benefit floor and positive-carry force-withhold guard), with 2,328 generated fixture rows (1,123 `adjusted_benefit` + 965 `benefit_ok` + 240 `force_ok`) via `scripts/blood/gen-rebalance-force-fixtures.ts` in `native/blood/fixtures/rebalance-force-cases.json`, a sibling parity module (`scripts/blood/parity-rebalance-force.ts`), and 10 Blood law replays in `native/blood/kernel_tests.blood`.
- `prism-blood-kernels` now exposes 30 subcommands (23 integer kernel families + 7 renderer frames), covering 15,716 fixture rows across twenty-three families; `verify:blood` is green, `blood check`/`blood lint` are clean, and `blood test` passes 205 tests.
