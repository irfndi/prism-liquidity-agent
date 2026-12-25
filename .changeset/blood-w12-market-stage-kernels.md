---
"prism-liquidity-agent": patch
---

Port the market-stage ENTER posture integer kernels to Blood (W12).

- **Market-stage ENTER posture (`market-stage`)**: new `native/blood/market_stage_kernels.blood` ports `market_stage_entry_action`, `market_stage_blocks_enter`, `market_stage_fee_floor_mult_bps` and `market_stage_size_mult_bps` against `resolveMarketStageEntryPolicy` (disabled/unknown/growth/reversal and out-of-range stage codes fail open to action 0 with unit multipliers; crash blocks ENTER only; thin throttles and clamps the fee-floor multiplier to [1x, 10x] and the size multiplier to [0.05x, 1x]), with 1,748 generated fixture rows in `native/blood/fixtures/market-stage-cases.json` via `scripts/blood/gen-market-stage-fixtures.ts`, a sibling parity module (`scripts/blood/parity-market-stage.ts`), and 6 Blood law replays in `native/blood/kernel_tests.blood`.
- `prism-blood-kernels` now exposes 32 subcommands (25 integer kernel families + 7 renderer frames), covering 18,345 fixture rows across twenty-five families; `verify:blood` is green, `blood check`/`blood lint` are clean, and `blood test` passes 213 tests.
