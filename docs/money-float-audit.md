# Money float audit: where the engine crosses from integers to JS floats

Status: audit of the TypeScript money/decision path (2026-12-24), plus the
shipped integer-exact slices (the settlement sale-impact guard, F4, the
volume-authenticity floor compare, F6, the exit-impact entry guard, F5, the
bin-utilization cross-multiplied compares, F7, the TVL threshold compares
over the fixed-point USD ingestion contract, F8, the F2/F3
capital-protection exits, the F10 ticket/sizing compares, the F11
wallet/reserve drawdown/allocation-gate/SOL-budget compares and the F12
market-gate fee-APR/turnover compares) and the integer decision kernel for
fee/IL (F1; Blood primary since Phase 4 batch 18 — the float ratio stays a
ranking/display projection). This is the gate named in [`docs/blood-migration.md`](blood-migration.md): a Blood host has
nothing integer-exact to diff against until the values the decisions compare
are themselves exact. This document enumerates every float-derived value that
reaches a host decision, ranks it by decision risk, and records what can be
made integer-exact without a schema change — and what cannot.

Everything below refers to the `engine/` TypeScript path (source of truth
until parity is green). Token amounts are already `bigint`; timestamps are
integers. **USD is `number` everywhere**: prices, TVL, volume, fees, PnL.

## 1. Where the float enters

There are three entry points, and every row downstream inherits them:

| Entry | Producer | Precision carried | Notes |
|---|---|---|---|
| Pool stats USD | Meteora Data API / DexScreener / GeckoTerminal `fetch` JSON → `PoolState.tvlUsd`, `volume24hUsd`, `fees24hUsd` (`engine/types.ts:198-200`) | IEEE-754 double, ~15-17 significant digits, as the provider sent it | the only measured source is `datapi`; secondary fees are a model (`docs/blood-migration.md`, AGENTS.md) |
| Token & SOL prices USD | Jupiter price API / pool-derived token prices → `PoolState.tokenXPriceUsd` etc. and `getTokenPrices` map | IEEE-754 double | used to convert every `bigint` atomic amount to USD (`atomicUsd`, `atomicFixedUsd`) |
| Derived quantities | `feeIlRatio`, volume authenticity, IL fraction, fee density, drawdown %, shortfall % … | IEEE-754 double, computed from the two rows above | never persisted as an exact unit; recomputed each cycle |

SQLite stores USD numbers as `REAL` (`realized_pnl_usd REAL` at
`engine/db.ts:839`, `912`; `positions`, `settlement_jobs`, `paper_positions`).
So a persisted PnL read back is a double, not cents.

## 2. Inventory: float-derived values that reach a decision

Ordered as found in the decision chain. "Kernel" names the Lean/Blood twin
where one exists.

| # | Value | Source | Current precision | Decision(s) that read it | Kernel | Risk |
|---|---|---|---|---|---|---|
| F1 | `feeIlRatio` | computed: `fees24hUsd / estimateDailyIlUsd` (`engine/strategy-service.ts:209-213`, `197-206`) | double over IL from `impermanentLossFraction(priceRatio)` (`:49`, `sqrt`), `cyclesPerDay`, concentration multiplier | **EXIT** `feeIlExitFires` (`feeIlRatio < 0.5`, `engine/cycle/fee-il-live-kernels.ts` / frozen `scripts/blood/oracle-replay-fee-il.ts`); **ENTER** `[fee-il-gate]` `feeIlRatio < minFeeIlRatio` (`engine/cycle/live-entry-gates.ts`); candidate gate `feeIlRatio > minFeeIlRatio × 1.5` (`engine/strategy-service.ts`) | Lean `fee_exit_fires` (ratio ×100); Blood `fee-il` family primary (`engine/blood-fee-il-kernels.ts`, quantized projection in `engine/fee-il-model.ts`) | **1 — capital-protection EXIT** |
| F2 | `lossPct` (position) | computed `(currentValueUsd − depositedUsd) / depositedUsd` for display; the decision is integer-exact in `engine/capital-exit-guards.ts` (`stopLossBreached`, 1e-12 USD BigInt) | integer USD 1e-12 + bps | **EXIT** stop-loss `(deposited − current) × 10000 > stopBps × deposited` (`engine/risk-service.ts` calls the guard) | Blood `stop_loss_breached` | **2 — capital-protection EXIT** |
| F3 | equity drawdown | computed `(highestValueUsd − value) / highestValueUsd` for display; the decision is integer-exact in `engine/capital-exit-guards.ts` (`trailingDrawdownBreached`, 1e-12 USD BigInt); `highestValueUsd` persisted `REAL` is quantized once | integer USD 1e-12 + bps | **EXIT** trailing stop `(highest − value) × 10000 > thresholdBps × highest` (`engine/cycle/live-exit-evaluation.ts` and replay `ops/backtest/replay/evaluate-pool.ts` call the guard) | Blood `trailing_drawdown_breached` | **3 — capital-protection EXIT** |
| F4 | settlement sale shortfall | computed: `(spotUsd − quotedUsd) / spotUsd` from `atomicUsd` (`engine/autonomous/settlement-execution.ts`, was `:112-125`) | double | **money movement**: guard compares `shortfall > SETTLEMENT_MAX_IMPACT_PCT` and chunks the sale (½, ¼, ⅛ probes) | Lean `settlement_shortfall_bps` / `settlement_shortfall_blocks` | **4 — moves actual money** |
| F5 | exit-impact `impactPct` | computed: `1 − quotedUsd / spotUsd` (`engine/exit-impact.ts`) | **integer** 1e-12 USD legs + 1e-7-unit cap (`exit_impact_blocks_units`, Blood primary); float `impactPct` kept for display | **ENTER skip** `EXIT_IMPACT_MAX_PCT` (hot/launch lanes) | Lean/Blood `exit_impact_blocks` | 5 — skips an entry |
| F6 | `volumeAuthenticity` | `scoreMilli` integer sum → `Math.max(0, scoreMilli) / 1000` (`engine/strategy-service.ts:434-476`) | **integer milli** end-to-end through the gate (`volumeAuthFloorMilli` projection in `engine/volume-auth-floor.ts`; Blood `volume-auth` primary since phase 4 batch 2) | **ENTER** `volumeAuth >= minVolumeAuth` integer compare, EXIT/pre-filter below-threshold compare | Integer tier ladder in `checkVolumeAuthenticity` + `candidate_gates` / `volume_auth_fires` in Lean; Blood `volume-auth` family | 6 — ENTER only |
| F7 | `binUtilization` | computed `activeCount / total` (integers → float) | **integer** counts + bps threshold cross-multiply (`binUtilizationThresholdBps` projection in `engine/bin-utilization.ts`; Blood `bin-utilization` primary since phase 4 batch 2; `binUtilizationActive` / `binUtilizationTotal` on `PoolMetrics`); replay capture-override fallback stays float | **ENTER** `binUtilization > MIN_BIN_UTILIZATION` and candidate `> 0.4`, exact integer compare | Lean `candidate_gates` bin leg (milli twin) + Blood `bin-utilization` family | 7 — ENTER only |
| F8 | `pool.tvlUsd` | provider float | **integer micro-USD** (`engine/fixed-usd.ts`; `PoolState.tvlUsdMicro` / `DiscoveredPool.tvlUsdMicro` quantized once at ingestion; `tvlUsd` kept for display) | pre-filter `tvlUsd < MIN_POOL_TVL_USD` (launch/runner lane: `LAUNCH_SCAN_MIN_TVL_USD`), candidate `> 2 × MIN_POOL_TVL_USD` (launch/runner lane: `> LAUNCH_SCAN_MIN_TVL_USD`), hot-window depth band / share cross-multiply, market-gate TVL floor/ceiling | Lean `candidate_gates` TVL leg + `hot_window_depth_band_empty`; Blood `tvl-threshold` family | 8 — ENTER gate |
| F9 | fee density `fees24hUsd / tvlUsd` | quantized at derive point to integer ppm (`feeDensityPpmPerDay`, `engine/cooldown.ts`; `resolveFeeDensityPpmPerDay`, `engine/cycle/program-policy.ts`) | **integer ppm** for the decision (provider USD stays double at ingestion; density rounding ≤0.5 ppm) | **cooldown length** `computeLowYieldCooldownMs` (`engine/cooldown.ts`), integer ms interpolation (BigInt cross-multiplication, floor) | Lean `cooldown_low_yield_ms` + Blood `low_yield_kernels.blood` | 9 — re-entry timing |
| F10 | `positionSizeUsd` (finalized) | computed from wallet/TVL/equity floats; the sizing compares are **integer micro-USD** (`engine/entry-sizing.ts`, `engine/fixed-usd.ts`) | integer micro-USD for the min-ticket skip and caps; the size value stays float USD | min ticket `size < max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity × MIN_ENTRY_SIZE_PCT)` → skip (`belowEffectiveMinTicket`); `size > equity × MAX_ENTRY_SIZE_PCT` cap (`applyEntryPercentageCeiling`, `engine/cycle/program-policy.ts`); `MAX_ENTRY_SIZE_USD` / lane maxima clamps (`dynamicMaxEntrySizeUsd`, `dynamicLaneMaxUsd`); `applyMintAuthorityRunnerCap` | Lean `min_ticket_blocks` / `dynamic_min_ticket_cents` / `dynamic_max_ticket_cents` / `cap_entry_size_pct_c` + Blood `ticket-sizing` family | 10 — sizing |
| F11 | wallet/USD reserves (`walletBalanceUsd`, SOL price) | adapter float | **integer micro-USD** at the compare boundary (`engine/fixed-usd.ts`; SOL-budget lamports exact BigInt ceil) | SOL-budget resize (`fitEntrySizeToSolBudget`, exact `usdToLamports`), `[wallet-reserve]`, drawdown/allocation gates (`portfolioDrawdownExceeded`, `withinAllocationCap`, `allocationHeadroomUsd`, `evaluatePerPoolAllocation`, `checkPositionSizeGate`) | Lean `alloc_approved_c`/`alloc_adjusted_c`/`alloc_headroom_c`/`size_gate_c` + Blood `wallet-reserve` family | 11 — sizing/risk |
| F12 | fee APR / turnover (market gate) | `fees24hUsd × 365 / tvl × 100`, `volume/tvl` | **integer micro-USD over integer ppm thresholds** (Blood-primary `market-gate` kernel since phase 4 batch 5; the retired TS oracle lives in `scripts/blood/oracle-market-gate.ts`); rank values stay float for ordering | market-gate admission (`engine/market-gate.ts`); ranking stays float (ordering only) | Blood `market-gate` family | 12 — discovery only |
| F13 | `farmAprPct` | datapi float | double | `weightedEntryScore` term | — | 13 — scoring |
| F14 | `tvlVelocity`, momentum, TVL trend | snapshots arithmetic | double | pre-filter (`VOLUME_AUTH_THRESHOLD`, `MIN_BIN_UTILIZATION`), score terms | — | 14 — scoring |
| F15 | pool score (pool-score.ts) | **integer** centi (`poolScoreFinalCenti`) | integer ✓ | diagnostic only | Lean `pool_score_final` | none — already exact |
| F16 | `realized_pnl_usd`, `cumulativeFeesClaimedUsd`, `entryAmountX/YUsd` | DB `REAL` columns | double | ledger/report/LP score display, `cumulativeFeesClaimedUsd` feeds paper accrual & expected-profit gates | — | 15 — mostly display; feeds F11/F10 indirectly |
| F17 | all `reasoning` / log / audit strings | formatted floats (`toFixed(2)`) | display | none | — | **display-only** |

`hasMeasuredFees` / `hasMeasuredVolume` provenance (`engine/types.ts`) is a
guard *around* these values, not a value: the modeled secondary-source fee
ratio is excluded from F1/F4/F5/F10's fee terms in both directions. Any
integer-exactness change must preserve that exclusion — an exact number is
still not a measured number.

## 3. Risk ranking — what a 1e-9 difference can change

The decision risk splits into **proximity** (can a 1e-9 change flip a
comparison?) and **consequence** (what happens if it does). For every row the
comparison is against a configured threshold, so a 1e-9 difference flips it
only when the float already sits within 1e-9 of the threshold.

| Rank | Row | Threshold | Consequence of an accidental flip | How close a 1e-9 is to mattering |
|---|---|---|---|---|
| 1 | F1 fee/IL EXIT | 0.5 (exclusive) | closes a position early (capital-protection) | the ratio is a `sqrt`-containing quotient; a 1e-9 absolute move needs the ratio within 1e-9 of 0.5 — and the quotient's own `sqrt` roundoff is ~1e-16 relative |
| 2 | F2 stop-loss | `stopLossPct` (exclusive) | closes at the stop | `(value − deposit)/deposit`; flip only within 1e-9 of the configured percent |
| 3 | F3 trailing stop | `trailingStopPct` | closes on drawdown | highest-value persisted as `REAL`; drawdown is a quotient — flip only within 1e-9 |
| 4 | F4 settlement guard | `SETTLEMENT_MAX_IMPACT_PCT` (5% default) | **splits or fails to split a real sale** — the 15.7% WEIGHTS field loss is exactly this decision | shortfall is a quotient of two `atomicUsd` products; flip only within 1e-9 of the cap |
| 5 | F5 exit-impact | `EXIT_IMPACT_MAX_PCT` | skips an ENTER (no position opened) | exact integer comparison since the F5 slice (see §4) |
| 6–9 | F6–F9 | fixed tier/floor thresholds (`0.85`, `0.4`, `MIN_POOL_TVL_USD`, density band) | skips/blocks an ENTER, or moves a cooldown by <1 ms | discrete tiers (F6 is already integer) and thresholds |
| 10–12 | F10–F12 | sizing / reserve bounds | entry size differs by a rounding unit | sizing is bounded by `Math.min/max` clamps that dominate |
| 13–14 | F13–F14 | scoring terms | ranking order changes only | score is a weighted sum; not a gate |
| 15 | F16 | none directly | displayed number differs | ledger readback; downstream gates reuse its derived floats |

**Bottom line on risk:** the probability of a 1e-9 change flipping a decision
is ~1e-9 per comparison (the value must sit within 1e-9 of the threshold), so
the numeric risk is negligible for *correctness*. The migration risk is
different: a Blood host has **no oracle** for a float comparison it cannot
reproduce, so every row from F1 to F11 blocks a parity gate even when the
float is fine. Rank order above is the order in which a parity gate should be
earned — capital-protection EXITs first, then the money-moving guard, then
ENTER gates, then sizing and scoring.

Display-only: F17 (formatted reasoning/log/audit rows) and the UI/chart
overline (`engine/ascii-charts.ts`, `cli/tui.ts`). They never compare.

## 4. The cheapest correct move: one vertical slice

The guard whose float comparison actually cost money is **F4**. It now compares
in integers:

- The settlement sale-impact guard (`settlementLegsFixedUsd` in
  `engine/autonomous/settlement-execution.ts`, evaluated by the Blood
  `shortfall` kernel since Phase 4 batch 9; the TypeScript
  `settlementShortfallBlocks` predicate is retired) converts each leg's atomic
  amount at a quantized price into **integer USD in 1e-12-USD units**
  (`atomicFixedUsd`, BigInt, nearest-unit rounding), then applies the exact
  inequality `maxBps × spot < (spot − quoted) × 10000` — the Lean twin's
  `settlement_shortfall_blocks` (Kernels.lean).
- The cap is integer **basis points** (`SETTLEMENT_MAX_IMPACT_PCT` percent ×
  100, rounded at the config→kernel boundary).
- `quoted >= spot` (a premium) never blocks; an unpriceable leg reads `false`
  — identical fail-open semantics to the float guard.
- `settlementQuoteShortfallPct` is kept for display and for the existing
  parity tests; the guard no longer calls it.

**F5 — exit-impact entry guard** is the same slice (`engine/exit-impact.ts`,
Blood primary since Phase 4 batch 19):

- The 1e-12 USD leg quantization (`exitImpactLegsFixedUsd`, BigInt) converts the
  quoted buy-leg output (atomic at the full-precision buy price) and the spot sell
  value into integer USD, and the Blood `exit_impact_blocks_units` kernel applies
  the exact inequality `capUnits × spot < (spot − quoted) × 10^7` — equivalent to
  the Lean twin `exit_impact_blocks` (`max_bps × spot < (spot − quoted) × 10000`)
  and the whole-bps `exit_impact_kernels.blood` form. The retired TS comparison
  lives in the frozen `scripts/blood/oracle-exit-impact.ts` oracle.
- The price is NOT rounded into the fixed unit before multiplying: the JS
  number's shortest round-trip decimal (`digits × 10^exponent`) is multiplied as
  an exact decimal and only the **final total** is rounded once into 1e-12 USD
  units. A `1.49e-12` unit price therefore values a quote at `1.49e-12`, never
  the rounded `1e-12` sentinel.
- The cap is integer **1e-7 fraction units** (0.001 bp; `EXIT_IMPACT_MAX_PCT`
  percent × 10^7), so fractional-basis-point ceilings keep their exact boundary
  (e.g. 0.05004 and 0.05006 are distinct ceilings). Whole-bps caps are the
  `capUnits = bps × 1000` subset the Blood kernel fixture uses.
- Premiums (`quoted >= spot`), unpriceable legs, a disabled gate and a
  missing/non-finite ceiling never block — the same fail-open semantics as the
  float gate; the probe still fails OPEN (`unavailable`) on quote failure,
  missing decimals, unpriceable legs, or a fixed-leg conversion that rounds to
  zero (never a silent `within`).
- `computeExitImpactPct` / `exceedsExitImpactPct` stay for display (the audit
  `impactPct` in the `[exit-impact]` decision) and the Lean parity test; the
  production probe calls the integer guard.

What is exact and what is not: the *comparison* is exact integer arithmetic on
the quantized values (BigInt cross-multiplication, no division). The remaining
projection is the single rounding of the final total into 1e-12 USD units; the
price keeps the full precision of its shortest decimal representation. F4's
sweep (`bench/ax-x-sale-impact-guard.test.ts`: seeded 600-case sweep across 8
caps, plus the 15.7% WEIGHTS case, the exact-5% boundary, premium and
unpriceable legs) and the existing settlement rig tests (chunking ½/¼/⅛, dust
floor, fail open) pass unchanged. F5 carries its own seeded 600-case
equivalence sweep (`bench/exit-impact.test.ts`: 9 caps, exact boundary one
1e-12 unit below the cap, low-price full-precision case, fractional-bp
ceilings, premium, quoted zero, unpriceable legs, fixed-leg conversion
failure, disabled/non-finite caps) and a 226-row Blood fixture table with the
same boundary/field vectors. The binary float rounding band (~1e-9 from the
cap) is the documented quantization edge; integer comparisons are exact there.

Why this and not F1 (at that time): F1's ratio embeds `sqrt` and a modeled
concentration multiplier, so making it exact without redefining the IL model is
a larger change; F4 is already a two-value ratio with atomic bigints at both ends
and a single guard constant.

## 4b. F1 fee/IL decision kernel — integer model + second oracle

F1 now has a fixed-point decision kernel that reconciles the three gates against
the float path over committed fixtures. Since Phase 4 batch 18 the Blood kernel
family (`native/blood/fee_il_kernels.blood`, dispatched from
`engine/blood-fee-il-kernels.ts`) is the PRIMARY live decision; the retired
TypeScript oracle lives on as the frozen `scripts/blood/oracle-fee-il.ts` (and
the synchronous offline replay copy `scripts/blood/oracle-replay-fee-il.ts`).

**Model.** The gate only ever needs the comparison `ratio ? threshold` where
`ratio = fees24h / (tvl × IL(priceRatio) × cyclesPerDay × concentration)`.
Every quantity is pinned to an integer scale at the ingestion edge:

| Component | Integer representation | Rounding |
|---|---|---|
| fees24hUsd, tvlUsd | micro-USD (`×1e6`, F8 contract): `feesMicroUsd`, `tvlMicroUsd` | nearest |
| price ratio `r = clamp(p/p₀, 0.5, 2)` | pico-units (`×1e12`): `ratioPpt` (no drift: `1e12 + binStep × 1e9` exactly) | nearest |
| `t = r − 1` | pico-units; when `|t| ≥ 1e-3`, re-quantized to ppb before squaring | half-up |
| `sqrt(r)` | floor `isqrt(round(r × 1e9) × 1e9)` at ppb | floor |
| IL fraction | femto (`×1e15`), via the cancellation-free `IL = t² / ((1+r)(1+√r)²)` | floor at each mul-div |
| concentration multiplier | ppb (`×1e9`), `clamp(20 × W / max(D, W), 1, 10)` | half-up |
| cycles/day | micro (`×1e6`): `floor(86 400 000 × 1e6 / elapsedMs)` | floor |
| thresholds (`0.5`, `minFeeIlRatio`, `1.5 × min`) | ppb (`×1e9`) | nearest |
| comparison | `fee/tvl × 1e12` vs `threshold × dailyIL × 1e12`, integer cross-multiply | exact |

**No square root approximation is needed on the decision path**: the model
squares `1 − √r` into `(r − 1)² / ((1 + r)(1 + √r)²)` and only needs `√r` to
ppb accuracy (the relative error of the square root is suppressed by the `(1+r)`
factor). The residual projection is the input quantization at the ingestion
edge, not the IL arithmetic.

**Maximum decision difference vs today.** On a seeded 36k-scenario sweep
(`bench/fee-il-exact.test.ts`), the largest relative ratio deviation for
realistic fees (≥ $0.01/day) is ~1e-5 and the decision band is ≤ ~1e-7 relative
outside the sub-cent-fee tail; mismatches occur only when the float ratio sits
inside that band of a threshold. Equivalence tests assert identical EXIT, ENTER
floor and ×1.5 candidate verdicts over the sweep, at constructed ±1e-5..1e-3
boundaries, on the no-drift bin-step fallback, and on the unmeasured-fee path
(`feesMeasured=false` never votes). Exact equality at a threshold is strict
(neither `<` nor `>` fires).

**Live wiring.** Phase 4 batch 18 carries the integer values through
`PoolMetrics.feeIlModel` (projected by `engine/fee-il-model.ts` at the ingestion
edge, copied into `QuantizedPoolFacts.feeIlModel`): the EXIT floor, the
`[fee-il-gate]` ENTER floor and the ×1.5 candidate leg all dispatch the Blood
kernel; the float `feeIlRatio` only feeds ranking/display (weighted score,
confidence, audit rows). `verify:blood` still diffs the `fee-il` family over its
253 fixture rows (including both sides of the former ~$9.007M nano-USD grid
ceiling and deep-pool TVLs through $1B).

### Bin utilization (F7)

`binUtilization` is a quotient of two integers (`activeCount / total`), so the
decision no longer divides:

- `PoolMetrics` carries `binUtilizationActive` / `binUtilizationTotal` when the
  bin array was actually scanned; `binUtilizationKnown` keeps its old rule
  (stocked bins required, else unknown) and replay captures that only carry
  the scalar `binUtilizationOverride` keep the legacy float fallback.
- The pre-filter reject (`ratio < minBinUtilization`), candidate floor
  (`ratio > 0.4`) and screener filter cross-multiply
  `activeCount × 10000 ? thresholdBps × totalBins` against the integer-bps
  threshold (`binUtilizationThresholdBps`). Unknown provenance still skips the
  pre-filter and fails ENTER closed; a zero total never rejects and never
  passes (the float quotient is NaN).
- Thresholds on the bps grid (`0.3 → 3000`, `0.4 → 4000`) are exact against
  the float quotient; off-grid thresholds round to the nearest bp, so they can
  differ only for ratios inside the ≤0.5 bp quantization band (pinned in
  `bench/bin-utilization-exact.test.ts`).
- Seeded sweep: exhaustive count pairs for `total ≤ 120` across 13 bps-grid
  thresholds plus 20k seeded pairs across totals up to 100k — integer and
  float decisions agree on every point; zero total, zero active, full
  utilization and exact boundaries are pinned explicitly. The Blood kernel
  family `bin-utilization` (`native/blood/bin_utilization_kernels.blood`,
  544 fixture rows from `scripts/blood/gen-bin-utilization-fixtures.ts`)
  mirrors the Lean `candidate_gates` bin leg.

### USD quantization contract (F8)

Provider USD is quantized to **integer micro-USD** (`1 unit = 1e-6 USD`) by
one documented module, `engine/fixed-usd.ts`: the contract the remaining
sizing/discovery rows (F10, F11, F12) will use (today it is imported by TVL
ingestion, the TVL gates and the market-gate TVL floor/ceiling):

- **Unit choice — micro-USD, not cents.** Provider TVL carries sub-cent
  precision (`12345.6789`) and floors can be sub-cent config values; a cent
  grid would collapse every TVL below $0.005 to zero and blur a `$0.001`
  floor with `$0`. Micro-USD keeps six decimal digits of provider precision;
  the plausible TVL range 1e-3 .. 1e9 USD maps to 1e3 .. 1e15 integer units,
  still a safe JS integer (2^53 = 9.007e15) and exact as `bigint`.
- **Rounding semantics.** `usdToMicroUsd` parses the number's shortest
  round-trip decimal (`String(value)`), multiplies in exact BigInt decimal and
  rounds **once** to the nearest micro-USD with ties away from zero
  (`round half up` on the magnitude). `usdToMicroUsdScaled` does the same for
  an exact product (`2 × MIN_POOL_TVL_USD`) with one rounding. Non-finite or
  absent input returns `null` (unknown — never a fabricated zero); non-positive
  inputs keep their sign so the positivity checks stay exact.
- **Rounding bound.** Every quantized amount is within **0.5 micro-USD
  (5e-7 USD)** of its decimal intent **per amount** (the bound is not per
  decision): two independently rounded operands can cross, e.g.
  `1.00000051` and `1.00000149` both quantize to `1000001`, so an integer
  compare reads equal where the float compare reads below. Comparisons are
  exact integer arithmetic
  (`usdBelowUsdThreshold`, `usdAboveScaledThreshold`,
  `usdMicroLessThan`/`GreaterThan`, and `compareUsdMicroTimes` for the
  hot-window share cross-multiply `tvl × share ? entry` over the share's exact
  decimal digits — no division or intermediate rounding).
- **Ingestion boundary.** `PoolState.tvlUsdMicro` and
  `DiscoveredPool.tvlUsdMicro` are set once where provider TVL enters the
  decision path — `enrichPoolWithDatapi`, `enrichPoolFromGecko` (DexScreener
  delegates here), the adapter's `getPoolState`, discovery `toDiscoveredPool`,
  the snapshot-fallback hydration and the replay `snapshotsToTicks` — while the
  float `tvlUsd` stays for ranking, scoring and display. The stored field is a
  safe-integer micro-USD `number` (`usdToMicroUsdField`; exact through
  $9,007,199,254, so the metrics/audit JSON stays serializable without a bigint
  replacer), while the helpers compute with exact `bigint`/BigInt products.
  Legacy/mock rows without the field quantize `tvlUsd` through the same helper
  at the gate, so the decision is identical.
- **F8 gates made exact.** Pre-filter floor (`tvlUsd < MIN_POOL_TVL_USD`),
  candidate `2 ×` floor, hot-window depth band (`minPoolTvl`, `maxPoolTvl` and
  the `entry / sharePct` bounds plus the empty-band check) and the market-gate
  TVL floor (and matching max-TVL ceiling). Unknown/non-finite inputs keep
  their old fail-closed/fail-open semantics: non-finite market TVL still
  rejects, a non-finite input falls back to the float compare, and the
  pre-filter's "not measurable" positivity check stays on the float so a
  positive sub-micro TVL is still measurable.
- **Equivalence sweep.** `bench/fixed-usd.test.ts` runs seeded integer-vs-float
  sweeps across 1e-3 .. 1e9 USD for the pre-filter and market floors (20k +
  4k points), the candidate `2×` floor (20k points) and the hot-window depth
  band (12k points, sampling all three boundaries and the full range across
  three configs). Integer and float decisions agree everywhere outside the
  half-micro-USD band; mismatches (a handful at sampled boundaries) are
  asserted to lie inside the band and are pinned explicitly at `floor ± 1
  micro`, `2 × floor ± 1 micro`, share bounds and the provider-float quirks
  (`0.1 + 0.2` vs `0.3` resolves to decimal-equal, `1e-7`, `1e-3`, `1e9`).
- **Legitimate differences.** (1) A TVL or threshold within 0.5 micro-USD of
  the other sits on the quantization grid: e.g. `50000 - 0.4e-6` rounds up to
  `50000`, so the integer compare reads equal while the float compare reads
  below. (2) IEEE-754 arithmetic drift is resolved toward the decimal intent:
  `0.1 + 0.2` (0.30000000000000004 as a double) quantizes to the same micro-USD
  as `0.3`, where the raw float compare says above. Both are documented and
  pinned in the test file.
- **Blood kernel.** `native/blood/tvl_threshold_kernels.blood` (family
  `tvl-threshold`) ports the four compares (`below_floor`, `above_multiple`,
  `share_below`, `share_above`) plus the Lean-shaped `depth_band_empty` over
  micro-USD and integer-ppm shares, cross-multiplying without overflow. The
  Lean twins are the `candidate_gates` TVL leg (`min_tvl_usd * 2 < tvl_usd`)
  and `hot_window_depth_band_empty`; their laws are replayed in
  `native/blood/kernel_tests.blood`. Fixtures:
  `native/blood/fixtures/tvl-threshold-cases.json` (368 rows from
  `scripts/blood/gen-tvl-threshold-fixtures.ts`); the candidate threshold is
  the once-quantized `2 × floor` product (TS `usdToMicroUsdScaled`), passed in
  as `floor2_micro` so Blood never re-rounds a doubled floor. Negative control:
  making the candidate compare inclusive turns 15 of 368 rows red.

### Ticket/sizing compares (F10)

The ENTER ticket compares build on the same micro-USD contract
(`engine/fixed-usd.ts`) as F8:

- **Effective min-ticket skip** — `belowEffectiveMinTicket` (`engine/entry-sizing.ts`)
  compares a positive finite finalized size against `max(ENTRY_SIZE_FLOOR_USD,
  MIN_ENTRY_SIZE_USD, extraFloorUsd, equity × MIN_ENTRY_SIZE_PCT)` in integer
  micro-USD: the fixed floors are quantized once and the percentage term is
  cross-multiplied in exact decimal (`equityMicro × pct ? sizeMicro`, no float
  product or quotient before the compare). The live skip (`checkMinTicketEnter`)
  and the replay reuse (`replayMinTicketReject`) call it; `isBelowMinTicket` on a
  precomputed floor is the same micro compare. Unknown/non-finite/non-positive
  sizing still never trips (legacy fail-closed semantics).
- **Percentage ceiling and size clamps** — `applyEntryPercentageCeiling` caps a
  size strictly above `equity × MAX_ENTRY_SIZE_PCT` at the exact once-rounded
  product (`microUsdToUsd(usdToMicroUsdScaled(equity, pct))`), never raising the
  request (a cap that collapses onto the size returns the size unchanged).
  `dynamicMaxEntrySizeUsd` (the absolute `MAX_ENTRY_SIZE_USD` clamp +
  percentage), `dynamicLaneMaxUsd` (launch/runner lane maxima) and
  `dynamicMinEntrySizeUsd` quantize the percentage product once and never cross
  their static bound; `applyMintAuthorityRunnerCap` compares base vs lane cap on
  the micro grid.
- **Legitimate differences.** The residual projection is the half-micro-USD
  band per operand (a size at `24.9999996` quantizes to `$25` and no longer
  trips the `$25` floor; a `$60.39 × 40%` product is exact `$24.156`). IEEE-754
  drift resolves toward the decimal intent: `1.1 × 0.1` is
  `0.11000000000000001` in float, so the old compare tripped on `$0.11` while
  the exact cross-multiply reads equal; `7 × 0.1` caps at `$0.7` not
  `0.7000000000000001`. The TS cross-multiply is exact for any decimal
  percentage; the Blood kernel takes a percentage on the integer ppm grid, so
  an off-ppm config rounds the factor to the nearest ppm (≤0.5 ppm, pinned).
- **Equivalence sweep.** `bench/ticket-sizing-exact.test.ts`: 20,000 seeded
  configs × 10 boundary/random sizes for the min-ticket skip (about 200,000
  decisions), 20,000 configs × 7 sizes around the percentage cap (140,000
  decisions), 20,000 dynamic max/lane/min cap points and 5,000 exact
  static-vs-percentage crossings, across equity $1..$1e9, floors/caps and
  off-grid percentages. Integer and legacy float decisions agree everywhere
  outside the half-micro band (0 far mismatches); cap values sit on the micro
  grid within half a micro of the float product; every legitimate difference is
  pinned explicitly.
- **Blood kernel.** `native/blood/ticket_sizing_kernels.blood` (family
  `ticket-sizing`) mirrors the Lean `min_ticket_blocks`,
  `dynamic_min_ticket_cents`, `dynamic_max_ticket_cents` and
  `cap_entry_size_pct_c` kernels over micro-USD and integer-ppm percentages
  (`below_fixed_floor`, `below_pct_floor`, `min_ticket_below`,
  `pct_capped_micro`, `entry_cap_micro`, `scaled_pct_round`), with 879 fixture
  rows from `scripts/blood/gen-ticket-sizing-fixtures.ts`, the Lean laws
  replayed in `native/blood/kernel_tests.blood`, and parity in
  `scripts/blood/parity.ts`. Negative control: making the fixed-floor compare
  inclusive turns 134 of 879 rows red.

### Wallet/reserve compares (F11)

The wallet drawdown, per-pool allocation and SOL-budget resize compares build
on the same micro-USD contract (`engine/fixed-usd.ts`):

- **Drawdown gate** — `portfolioDrawdownExceeded` (`engine/risk-service.ts`)
  quantizes `portfolioValueUsd` and `|recentPnlUsd|` once to integer micro-USD
  and cross-multiplies the ratio (`compareUsdMicroTimes(portfolioMicro, 0.1,
  lossMicro)`), so no float quotient sits before the strict `> 10%` compare.
  The finite-data rejection, sign guard and non-positive-portfolio semantics
  are unchanged; the float ratio remains only for the reasoning string.
- **Allocation gates** — `withinAllocationCap` cross-multiplies
  `(size + exposure) ≤ portfolio × pct` over micro-USD integers (no rounded
  cap before the compare); `allocationCapUsd` / `allocationHeadroomUsd` compute
  the cap product floored once (`usdToMicroUsdScaledFloor`) and the saturating
  headroom in micro-USD so validation and clamping share one boundary.
  `checkPositionSizeGate`, `resolveProposalPositionSize` and
  `evaluatePerPoolAllocation` all use these helpers, with the entry-floor /
  dust compares on the micro grid (`usdStrictlyBelow`). Non-finite inputs keep
  their old fail-closed rejections.
- **SOL-budget resize and `[wallet-reserve]`** — `usdToLamports`
  (`engine/entry-sol-budget.ts`) quantizes both the USD amount and the SOL
  price to micro-USD and computes the ceiling
  `ceil(usdMicro × 1e9 / solPriceMicro)` in BigInt; `fitEntrySizeToSolBudget`'s
  closed-form upper bound uses the same integer lamport budget, its
  min/desired compares are micro-exact, and the `[wallet-reserve]` gate's
  `neededLamports ≤ entrySolBudgetLamports` is already an exact bigint
  compare. Non-positive / non-finite amounts or a zero price still fail closed
  to 0 lamports (floor + wrap only), exactly as before.
- **Legitimate differences.** Each operand carries the half-micro-USD
  quantization band: a drawdown sitting exactly at 10% in decimal is not
  strictly above it (`0.07 / 0.7` is `0.10000000000000002` in float, so the
  legacy gate fired on an exact 10% drawdown), and sub-micro USD amounts
  keep their float ordering instead of collapsing to equal zero. For lamports
  the conversion can differ from the legacy float quotient by the
  quantization bound `≤ 0.5e-6 USD / SOL` (plus the SOL price's half-micro
  band and double resolution loss at very large lamport counts), pinned in
  the sweep.
- **Equivalence sweep.** `bench/wallet-reserve-exact.test.ts`: 4,000 seeded
  drawdown points, 4,000 seeded allocation points (cap/headroom/within-cap),
  3,000 USD-to-lamport points across $0.001..$100,000 and SOL $0.01..$100,000,
  and 3,000 seeded SOL-budget resizes across SOL $1..$5,000. Integer and
  legacy float decisions agree everywhere outside the half-micro band; every
  legitimate difference is asserted inside the band and pinned explicitly.
- **Blood kernel.** `native/blood/wallet_reserve_kernels.blood` (family
  `wallet-reserve`) mirrors the drawdown cross-multiply, the allocation
  cap/headroom/within-cap compares and the Lean `alloc_headroom_c` /
  `alloc_approved_c` / `alloc_adjusted_c` / `size_gate_c` /
  `size_gate_adjusted_c` gates, plus the exact lamport ceiling and
  `estimateEntrySolLamports` shape. Fixtures:
  `native/blood/fixtures/wallet-reserve-cases.json` (1,237 rows from
  `scripts/blood/gen-wallet-reserve-fixtures.ts`); the Lean laws are replayed
  in `native/blood/kernel_tests.blood`, and the parity table compares every
  emitted field including the allocation/size-gate outputs and string-encoded
  u64 lamports (lossless above 2^53). Negative controls: making the shared
  boundary compare inclusive turns 858 of 1,237 rows red, flooring the
  lamport ceiling turns 278 rows red, and dropping the wSOL wrap buffer turns
  1,012 rows red.


### Market-gate fee APR / turnover (F12)

The market-gate admission compares build on the shared micro-USD contract
(`engine/fixed-usd.ts`) as well:

- **Fee-APR floor** — the Blood-primary `market-gate` kernel (the frozen TS oracle `feeAprBelowFloorMicro` now lives in `scripts/blood/oracle-market-gate.ts`)
  compares `fees24h × 365 × 100 / tvl < minFeeApr` as the exact BigInt
  cross-multiply `feesMicro × 365 × 1e6 < minAprPpm × tvlMicro`. The threshold
  percent is quantized once at the config boundary to integer ppm of the APR
  fraction (`feeAprThresholdPpm`, `percent × 1e4`; 100% = 1_000_000 ppm).
  Both the 24h fee-APR gate and the multi-window stable-APR spike guard call
  it (the stable daily fees figure is quantized once via `usdToMicroUsd`).
- **Turnover floor and wash ceiling** — `turnoverBelowFloorMicro` /
  `turnoverAboveCeilingMicro` compare `volume24h / tvl ? min/maxTurnover` as
  `volumeMicro × 1e6 ? turnoverPpm × tvlMicro` with the ratio thresholds
  quantized once to integer ppm (`turnoverThresholdPpm`). The absolute
  `minFees24hUsd` / `minVolume24hUsd` floors use `usdBelowUsdThreshold`.
- **TVL operand** — the gate reads `DiscoveredPool.tvlUsdMicro` when present and
  otherwise quantizes `tvlUsd` through `usdFieldToMicroUsd` (the same
  ingestion-field contract as F8).
- **Missing/unknown metadata** keeps today's fail-open/fail-closed behaviour
  unchanged: absent fee windows leave the spike guard skipped (fail open),
  non-finite/non-positive fees or volume still reject with `no 24h fees` /
  `no 24h volume`, and a non-quantizable operand or non-finite threshold falls
  back to the legacy float compare.
- **Ranking stays float, explicitly.** `feeAprPct`, `volumeTurnover`, `score`
  and the exact-duplicate `stableFeeAprPct` remain float projections used only
  to order pools and format notes (`sort` by score, duplicate preference by
  stable APR then TVL); every admission decision uses the integer-exact
  compares.
- **Legitimate differences.** The residual projection is the half-micro-USD
  band per quantized USD operand plus half-ppm threshold rounding (≤0.5 ppm of
  the fraction, i.e. ≤5e-5 percentage points for APR): a row inside that band
  can read equal/above where the float reads strictly below. Anything outside
  the band agrees exactly.
- **Equivalence sweep.** `bench/market-gate-exact.test.ts`: 20,000 seeded
  fee-APR decisions across TVL $1e-3..$1e9 and fees $1e-7..$1e7 (thresholds
  0..12,345%), 20,000 seeded turnover floor decisions and 20,000 turnover
  ceiling decisions, plus exact integer boundary rows and the pinned off-grid
  threshold rounding. Every mismatch is inside the quantization band (under
  1% of rows); the full-gate test verifies the exact boundary admits, one
  micro-USD below rejects, missing fee windows fail open and non-finite
  activity keeps its existing rejection.
- **Blood kernel.** `native/blood/market_gate_kernels.blood` (family
  `market-gate`) ports `fee_apr_below`, `turnover_below` and `turnover_above`
  over micro-USD + integer-ppm thresholds using a full 64×64→128-bit product
  split so no u64 cross-product overflow can flip a decision, with 1,033
  fixture rows from `scripts/blood/gen-market-gate-fixtures.ts` and parity in
  `scripts/blood/parity.ts`. No Lean twin exists for these market-gate
  compares. Negative control: making the fee-APR floor compare inclusive turns
  8 of 1,033 rows red (the turnover floor and ceiling inclusive controls each
  turn 45 rows red).

### Capital-protection exits (F2, F3)

The two capital-protection EXITs now compare in integers too:

- `engine/capital-exit-guards.ts` quantizes the USD readings once into integer
  USD in **1e-12-USD units** (the same scale as the settlement guard) and the
  configured fraction into integer **basis points** (`stopLossPct × 10000`,
  `trailingStopPct × 10000`, rounded at the config→kernel boundary). The guards
  are exact BigInt cross-multiplications with no division:
  `(deposited − current) × 10000 > stopBps × deposited` (F2) and
  `(highest − value) × 10000 > thresholdBps × highest` (F3). Thresholds stay
  strict (`>`), as in the float comparisons.
- Short-circuit and unknown-input semantics are unchanged: a missing/non-positive
  deposit short-circuits the stop-loss; a missing peak falls back to the deposit
  and a non-positive peak reads zero drawdown, both exactly as
  `computeTrailingDrawdown` did. Both the live trailing stop and the replay
  evaluator call the one guard; the float ratio remains only for the reasoning
  string.
- The Blood kernel family `capital` carries both comparisons
  (`native/blood/capital_kernels.blood`), with 324 fixture rows regenerated from
  the TS oracle (`scripts/blood/gen-capital-fixtures.ts`) and parity in
  `scripts/blood/parity.ts`. The split-multiply split keeps the u64 kernel exact
  up to the full u64 domain (a $10,000 ticket included); no Lean twin exists for
  these two comparisons.
- Equivalence: a seeded 6000-point stop-loss sweep and 6000-point trailing sweep
  (`bench/capital-exit-guards.test.ts`, plus 2000 equity-stock cases) match the
  float guards everywhere outside the 1e-12 USD quantization grain
  (`|part × 10000 − bps × whole| / 10000 ≤ 2` fixed units). The three deliberate
  differences: non-finite readings fail closed (the float guard can fire on
  `-Infinity`), a configured fraction finer than one basis point is rounded to
  the nearest bps, and a deposit below half a fixed unit quantizes to blind. Real
  configs are bps-exact (0.15 → 1500 bps) and real USD readings are finite.

## 5. What is not integer-exact without a schema/contract change

- **Prices (all rows).** Every USD value is `atomic × price`; prices arrive as
  doubles from external APIs and are not persisted in a fixed-point unit.
  Making them exact requires an ingestion contract that stores integer
  micro-USD prices (or a rational) alongside the floats. Until then
  `atomicFixedUsd` is a documented quantization, not a proof of equality with
  the provider's intent.
- **TVL (F8) now shares the micro-USD ingestion contract** (`engine/fixed-usd.ts`):
  provider TVL arrives as a double, is quantized once at ingestion into
  integer micro-USD (`PoolState.tvlUsdMicro` / `DiscoveredPool.tvlUsdMicro`)
  and the four TVL compares run in integers (see the F8 subsection). The
  residual projection is the half-micro-USD rounding band per quantized
  amount; F10, F11 and F12 now build on the same helper (see the
  F10/F11/F12 subsections).
- **DB USD columns** (`REAL`). `realized_pnl_usd` etc. would need integer cents
  columns (or cents-as-INTEGER migration) to make ledger readback exact.
- **IL / fee-IL (F1)**. The integer decision kernel (4b) pins the price ratio
  (pico), IL (femto via `(r−1)²`), concentration (ppb) and thresholds (ppb) and
  reaches the gates through an exact cross-multiply. What still blocks a live
  switch is the **ingestion contract**: provider USD values (fees, TVL) and
  prices are IEEE-754 doubles and are not persisted in integer units; the model
  quantizes them at the boundary (micro-USD, pico ratio), which is a small
  rounding projection rather than a proof of equality with the provider's
  intent. The micro-USD scale keeps the whole model inside the JSON-safe
  integer grid up to $9,007,199,254.74 of fees/TVL; a model still outside that
  grid fires the EXIT (never silently drops fee/IL protection) and is counted
  in the fee-il `domainRejections` soak counter.
- **Volume authenticity (F6)** shipped as an integer slice: the score stays
  integer milli from `checkVolumeAuthenticity` through `PoolMetrics` and the
  live frame, and the ENTER, EXIT, candidate and pre-filter compares use
  `volumeAuthFloorMilli` (predicate helpers were retired to the Blood kernel in phase 4 batch 2)
  (`engine/volume-auth-floor.ts`) with no `/1000` before the compare. The
  floor conversion returns the smallest integer milli score passing the float
  threshold, so the integer decision is identical to the float decision for
  every reachable score and every double threshold. Shadowed by the Blood
  `volume-auth` kernel family (fixtures from the TS oracle).
- **Low-yield cooldown (F9) — now integer-exact.** The density is quantized
  once at the derive point to integer ppm (`feeDensityPpmPerDay`,
  `resolveFeeDensityPpmPerDay`) and the interpolation runs in integer ms
  (`ceiling - floor((density - low) * (ceiling - floor) / (high - low))`, BigInt
  cross-multiplication) — the same arithmetic as the Lean `cooldown_low_yield_ms`
  and Blood `low_yield_kernels.blood` twins. Unknown/unmeasured density and
  non-datapi provenance still fail closed to the static duration. The residual
  projection is the ≤0.5 ppm density rounding (bounded in the seeded sweep in
  `bench/cooldown-density.test.ts`); the exact-rational result rounds up to the
  next whole millisecond, so the float reference differs only by a fractional
  ms and by one-ulp whole-ms boundaries (same file).
- **Bin utilization (F7)** shipped as an integer slice (see the F7 subsection
  above): the comparison is exact over the integer bin counts and integer-bps
  threshold, with the replay capture-override float fallback retained; the
  residual projection is off-bps-grid threshold rounding (≤0.5 bp).
- **F2/F3 (stop-loss and trailing drawdown) quantize at the guard boundary**
  (1e-12 USD + bps), so the comparison is exact but the USD readings themselves
  are still doubles projected onto that grid; a fixed-point ingestion contract
  would remove even that projection.
- **Sizing / entry impact / stop levels (F5, F10, F11)** are quotients of two
  or more float USD values. F10's *compares* are now integer-exact over the
  shared micro-USD contract (`belowEffectiveMinTicket`, the percentage ceiling
  and the dynamic max/lane caps — see the F10 subsection), but the finalized
  size is still backed by float wallet/TVL/equity readings (F11), whose
  compares are now integer-exact too (see the F11 subsection), so the
  projection is the half-micro-USD band on those operands. F5's *comparison*
  is likewise exact over quantized legs while its inputs remain float USD
  prices; F12's fee-APR/turnover compares are now integer-exact too (see the
  F12 subsection), with ranking intentionally float.

## 6. Method

- Inventory came from grepping every comparison in `engine/cycle/*`,
  `engine/risk-service.ts`, `engine/fee-il-model.ts`, `engine/blood-fee-il-kernels.ts`, `engine/cooldown.ts`,
  `engine/exit-impact.ts`, `engine/autonomous/settlement-execution.ts`,
  `engine/entry-sizing.ts`, `engine/market-gate.ts`, and reading
  `engine/strategy-service.ts` for the derived metrics.
- Risk is stated as: does a 1e-9 perturbation flip the comparison (distance to
  threshold), and what consequential action does that comparison gate.
- The F4 slice's fixtures are the existing settlement tests plus the new
  integer-guard tests in `bench/ax-x-sale-impact-guard.test.ts`. The F2/F3
  slice's are the seeded equivalence sweeps in `bench/capital-exit-guards.test.ts`
  and the 324-row fixture in `native/blood/fixtures/capital-exit-cases.json`
  (`bun run verify:blood`). Neither slice wires Blood into the runtime; TS
  remains the source of truth.
- The F10 sizing slice's fixture is the seeded equivalence sweep in
  `bench/ticket-sizing-exact.test.ts` and the 879-row
  `native/blood/fixtures/ticket-sizing-cases.json` (`bun run verify:blood`).
- The F11 wallet/reserve slice's fixture is the seeded equivalence sweep in
  `bench/wallet-reserve-exact.test.ts` and the 1,237-row
  `native/blood/fixtures/wallet-reserve-cases.json` (`bun run verify:blood`).
- The F12 market-gate slice's fixture is the seeded equivalence sweep in
  `bench/market-gate-exact.test.ts` and the 1,033-row
  `native/blood/fixtures/market-gate-cases.json` (`bun run verify:blood`).- The F1 kernel's fixtures are the seeded equivalence suite in
  `bench/fee-il-exact.test.ts`, `native/blood/fixtures/fee-il-cases.json`
  (253 rows, regenerated by `scripts/blood/gen-fee-il-fixtures.ts`) and the
  `fee-il` family in `scripts/blood/parity.ts`.
