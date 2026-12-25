---
"prism-liquidity-agent": patch
---

Port the Wave 1 P0 cooldown and funded-bounds kernels to Blood (W10).

- **P0-2 win-aware re-entry (`cooldown-win`)**: new `native/blood/cooldown_win_kernels.blood` ports `cooldown_win_reentry_ms` against `resolveReentryCooldownMs` / `isWinReentryEligible`, with 547 generated fixture rows (`scripts/blood/gen-cooldown-win-fixtures.ts`, `native/blood/fixtures/cooldown-win-cases.json`), a sibling parity module (`scripts/blood/parity-cooldown-win.ts`), and 3 Blood law replays in `native/blood/kernel_tests.blood`.
- **P0-1 funded single-sided bounds + OOR side**: new Lean kernels `funded_lower_bin`, `funded_upper_bin`, `funded_bounds_valid` and `classify_oor_side` plus laws/pins in `native/lean/PrismFormal/Kernels.lean` / `Laws.lean` and probe dispatch in `native/lean/Main.lean`; differential parity vectors in `bench/lean-parity.test.ts`; Blood ports in `native/blood/entry_band_kernels.blood` with 405 new fixture rows (274 `funded_bounds` + 131 `oor_side`) in `native/blood/fixtures/entry-band-cases.json`, parity in `scripts/blood/parity-entry-band.ts`, and 4 Blood law replays.
- `prism-blood-kernels` now exposes 29 subcommands (22 integer kernel families + 7 renderer frames), covering 13,388 fixture rows across twenty-two families; `verify:blood` is green, `blood check`/`blood lint` are clean, and `blood test` passes 195 tests.
