---
name: verify-config-units
description: Check Issue #888 Phase 2 config unit normalization (scale-invariant volatility price-bps kernel, wall-clock ms cycle windows with derived effective cycles, legacy explicit overrides, config-show derived provenance) with Lean laws/parity, the Blood config-units primary dispatch (conversion gates) and fixture leg, and the loader/show tests. Use when touching engine/blood-config-units-kernels.ts, engine/volatility-units.ts, engine/config/cycle-units.ts, VOLATILITY_EXIT_PRICE_BPS / VOLATILITY_EXIT_STDDEV, the OOR/trailing/runner MS cycle keys, native/lean volatility/cycle kernels, or native/blood/config_units_kernels.blood.
---

# Verify config unit normalization (Issue #888 Phase 2)

## The promise

Two scale-broken unit classes are normalized without loosening or silently
changing an explicit operator override:

- **Volatility** is measured in price basis points, not raw bins:
  `priceBps = stddevBins × binStep` (DLMM `binStep` is bps per bin). The
  integer kernel compares `stddevMilliBins × binStepBps >= thresholdBps × 1000`
  (`>=`, inclusive), so binStep=1 with 100-bin stddev and binStep=100 with
  1-bin stddev both read 100 bps. Unknown/invalid inputs fail closed (false).
  `VOLATILITY_EXIT_PRICE_BPS` (default 500 bps = 5%) is the canonical
  threshold; explicit `VOLATILITY_EXIT_STDDEV` keeps the old raw-bin
  `stddev >= threshold` comparison verbatim and wins when set.
- **Cycle windows** are wall-clock milliseconds, not cadence-coupled cycle
  counts: `OOR_GRACE_PERIOD_MS` (default 1,800,000), `OOR_RECOVERY_LOOKBACK_MS`
  (6,000,000), `TRAILING_STOP_CONFIRM_MS` (1,200,000), and
  `MARKET_SCAN_RUNNER_CONFIRM_MS` (1,200,000). Effective cycles derive from
  the effective cadence (`SCAN_INTERVAL_MS`, start-to-start):
  `durationMs == 0 ? 0 : max(2, ceil(durationMs / effectiveCycleMs))`.
  Defaults equal the legacy defaults × 10m at the default 600,000 ms cadence
  (3 / 10 / 2 / 2), so default profiles keep their behavior while a cadence
  change preserves the real-time window. Explicit legacy `*_CYCLES` keys are
  preserved verbatim as raw-cycle overrides; an explicit canonical `*_MS` key
  wins when both are set. The runner confirmation ring grows with the derived
  cycle count (at least the legacy 4 slots).
- **Provenance**: `prism config show` reports derived effective cycles as
  `derived` with rule `cycle-window`, formula
  `durationMs == 0 ? 0 : max(2, ceil(durationMs / effectiveCycleMs))`, the
  duration/cadence inputs and `fallback: true` when the default duration
  supplied the value. Explicit env/.env/config.toml/prism.toml/db values
  always outrank derivation and report their layer with `derived: null`.
  Audit/log rows name the normalized price-bps volatility/threshold and the
  trailing-stop wall-clock window.

If this breaks: a binStep=1 pool fires the volatility exit at 0.05% while a
binStep=100 pool waits for 5%; a trailing/runner confirmation window silently
stretches 10× when scan cadence changes; an explicit legacy override is
ignored; or `config show` presents a derived cycle count as a default.

## Where the property lives

- `engine/blood-config-units-kernels.ts` — Blood primary dispatch for
  `volatility_price_bps_milli`, `is_high_volatility_price_bps` and
  `effective_cycles_for_duration` (Phase 4 batch 18; no TS twin).
- `engine/volatility-units.ts` — async float-projection wrappers
  (`binVolatilityPriceBps`, `isHighVolatilityPriceBps`,
  `isHighVolatilityForPool`) + `DEFAULT_VOLATILITY_EXIT_PRICE_BPS`; the
  retired integer helpers `volatilityPriceBpsMilli` /
  `isHighVolatilityPriceBpsMilli` now live in the frozen
  `scripts/blood/oracle-config-units.ts`.
- `engine/config/cycle-units.ts` — `CYCLE_KNOB_DEFINITIONS`, async
  `resolveCycleKnobResolution` (dispatches the kernel).
- Config parsing: `engine/config/sections/strategy.ts` +
  `engine/config/sections/market-scan.ts` + `engine/config-service.ts`
  (`configKeyProvided` presence check for explicit vs default/legacy);
  `engine/config/limits.ts`; `engine/config/types-{core,strategy}.ts`;
  `engine/config/fields.ts` (`KNOWN_CONFIG_KEYS` +
  `HOT_RELOADABLE_FIELD_BY_KEY`).
- Live consumers: `engine/cycle/live-evaluate-pool.ts` (highVol + entry
  strategy spec), `engine/cycle/live-pool-support.ts` (recommendStrategy
  normalized args), `engine/cycle/live-entry-lanes.ts`,
  `engine/cycle/systemone-runtime.ts`, `engine/cycle/live-pool-signals.ts`,
  `engine/cycle/live-rebalance-evaluation.ts` (vol exit reasoning/log),
  `engine/cycle/live-exit-evaluation.ts` (trailing-stop window),
  `engine/cycle/live-pool-screening.ts` (runner ring sizing),
  `engine/cycle/scan-universe.ts`, `engine/cycle/live-pool-valuation.ts`,
  `engine/cycle/startup-and-hydration.ts` / `live-decision-risk.ts` /
  `live-rebalance-evaluation.ts` (derived effective cycle fields), and
  `engine/strategy-service.ts` (`recommendStrategy`).
- Config show provenance: `cli/lib/config-layers.ts` (`derivedCycleFor`,
  `provenanceFor`, `showRowFor`, universe inclusion) and
  `cli/lib/config-show.ts` (human `[derived: ...]` suffix).
- Lean: `native/lean/PrismFormal/Kernels.lean`
  (`volatility_price_bps_milli`, `is_high_volatility_price_bps`,
  `effective_cycles_for_duration`), `Laws.lean` (scale invariance, binStep
  1 vs 100 equivalence, monotonicity, boundary pins, 2-cycle floor), and
  `native/lean/Main.lean` dispatch.
- Blood: `native/blood/config_units_kernels.blood`; fixture
  `native/blood/fixtures/config-units-cases.json` (706 volatility + 175 cycle
  rows) from `scripts/blood/gen-config-units-fixtures.ts`; parity
  `scripts/blood/parity-config-units.ts` registered as `config-units` in
  `scripts/blood/parity.ts`; law pins replayed in
  `native/blood/kernel_tests.blood`.
- Tests: `bench/config-units-phase2.test.ts` (kernel boundaries, binStep
  1 vs 100 equivalence, loader defaults/cadence/overrides/clamps, config-show
  derived provenance), `bench/lean-parity.test.ts` (Lean parity vectors),
  plus existing `bench/volatility.test.ts`, `bench/strategy.test.ts`,
  `bench/config-service.test.ts`, `bench/config-core.test.ts`,
  `bench/config-layers-phase1.test.ts`, `bench/db-config.test.ts`.

## Run the check

```bash
bun run verify:lean
LEAN_BIN=native/lean/.lake/build/bin/prism-kernels LEAN_PARITY_REQUIRED=1 \
  bun run test -- bench/lean-parity.test.ts
PATH="$HOME/.blood/bin:$PATH" bun run verify:blood   # includes config-units
bun run test -- bench/config-units-phase2.test.ts bench/volatility.test.ts \
  bench/strategy.test.ts bench/config-service.test.ts bench/config-core.test.ts \
  bench/config-layers-phase1.test.ts bench/config-cli.test.ts bench/db-config.test.ts
bun run typecheck:tsc && bun run lint && bun run docs:audit
bun run format:check && bun run check:unused-exports && bun run check:boundaries
bun run check:file-size && bun run check:changeset -- --base origin/main
```

## Prove the check still works

Scratch breaks (revert after): mutate the Blood
`is_high_volatility_price_bps` boundary from `<=` to `<` — `verify:blood
config-units` fails with 30 mismatch(es) (Lean equality pins included);
mutate one fixture `expected_high` to `false` — the parity family's fixture
staleness check fails (exit 1) before Blood comparison; regenerate the fixture
with `bun run scripts/blood/gen-config-units-fixtures.ts`. Drop the Lean
`effective_cycles_at_least_two` floor condition — `lake build` fails.

## Scope and limits

- Modeled (Lean/Blood): the pure integer kernels above; host float
  quantization (`Math.round(stddevBins × 1000)`) and config clamping stay TS.
- Not modeled: `prism.toml`/DB layer plumbing (Phase 1 tests + config-service
  tests), the adaptive range-width multiplier (`ADAPTIVE_RANGE_REFERENCE_STDDEV`
  remains raw-bin as its own follow-up), and System One cache-key bucketing
  (raw-bin volatility buckets unchanged).

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/blood-config-units-kernels.ts`, `engine/volatility-units.ts`, `engine/strategy-service.ts` | Blood primary volatility kernels + async float projections (`isHighVolatilityPriceBps`, `binVolatilityPriceBps`, `isHighVolatilityForPool`), normalized `recommendStrategy` path |
| `engine/config/cycle-units.ts`, `engine/blood-config-units-kernels.ts`, `engine/config/sections/{strategy,market-scan}.ts`, `engine/config-service.ts` | `effectiveCyclesForDurationKernel`, async `resolveCycleKnobResolution`, `configKeyProvided`, canonical MS + legacy cycle parsing |
| `cli/lib/config-layers.ts`, `cli/lib/config-show.ts` | `derivedCycleFor`, `provenanceFor`, `showRowFor`, derived human suffix |
| `native/lean/PrismFormal/{Kernels,Laws}.lean`, `native/lean/Main.lean`, `bench/lean-parity.test.ts` | `volatility_price_bps_milli`, `is_high_volatility_price_bps`, `effective_cycles_for_duration` + laws + parity vectors |
| `native/blood/config_units_kernels.blood`, `scripts/blood/gen-config-units-fixtures.ts`, `native/blood/fixtures/config-units-cases.json`, `scripts/blood/parity-config-units.ts`, `native/blood/kernel_tests.blood` | Blood twin (881 rows in the `config-units` family) + 2 law-pin tests |
| `bench/config-units-phase2.test.ts` | real-code unit/config/provenance companion tests |

Last confirmed in sync at branch `feat/config-layers-phase2-units` HEAD —
see the commit record for the exact verification commands run.
