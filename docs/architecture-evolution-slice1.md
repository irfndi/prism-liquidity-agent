# Architecture evolution — Issue #889 Slice 1

Status: **implemented slice** (foundational contracts + one end-to-end unified
decision path). This is Slice 1 of a multi-slice evolution; it does **not**
claim full #889 completion. The design context is
[`docs/architecture-evolution.md`](architecture-evolution.md).

## 1. Slice boundary

### Implemented in Slice 1

| Area | Module(s) | What landed |
| --- | --- | --- |
| Edge-quantized ABI | `engine/cycle/quantized-pool-context.ts` | One deeply-frozen `QuantizedPoolContext` built once at the IO boundary from hydrated pool/metrics/position/account/policy inputs, with explicit known flags and deterministic quantizers. |
| Unified pure decision core | `engine/cycle/decide-pool.ts` | `decidePool(ctx)` over `QuantizedPoolContext`: covered ENTER/candidate/HOLD/EXIT outcome ordering, sizing, trailing breach transition, and risk/accounting verdicts (`evaluateRisk`). |
| Replay adapter | `ops/backtest/replay/evaluate-pool.ts` | `evaluateReplayPool` now builds the quantized context and delegates to `decidePool`; input/output contract unchanged. |
| Live integration | `engine/cycle/live-evaluate-pool.ts`, `engine/cycle/live-entry-gates.ts`, `engine/cycle/live-exit-evaluation.ts`, `engine/cycle/live-pool-types.ts` | Live builds `frame.quantizedPool` / `frame.quantized` once per pool-cycle; covered ENTER gates (drift, fee/IL hard floor, candidate gates + weighted score) and the normal-lane economic exit predicates (volume-auth, fee-decay, fee/IL, yield-regression, trailing) call the same pure verdicts. |
| `StrategyLane` contract | `engine/cycle/strategy-lane.ts` | `match` / `sizeAndRange` / `exitOverlay` contract with read-only adapters for the covered lanes (normal, hot-window, launch, fallen-angel). |
| `AdvisoryPlugin` seam | `engine/cycle/advisory-plugin.ts`, `engine/cycle/systemone-advisory.ts` | Optional narrow advisory contract (default-off); systemone stress-halve is expressed as an adapter and routed through the seam in `resolveNormalEnterSize`; `LivePoolFrame` advisory fields are isolated under one `advisory` object. |
| Parity tests | `bench/quantized-pool-context.test.ts`, `bench/quantized-pool-context-parity.test.ts`, `bench/live-vs-replay-parity.test.ts` | Unit/property coverage of quantization + core, recorded-cycle fixture byte-identical replay, and live-vs-replay-vs-core decision parity. |

### Covered lanes and decision slice

Covered lanes: **normal** and **hot-window** (plus launch position-mode flags
for the covered exit predicates: trailing exemption, fee-decay/yield lane
exclusion).

Covered ENTER ordering (first rejection wins):
`[ta-gate]` → `[drift-gate]` → `[fee-il-gate]` → `[candidate-gate]`
(fee/IL ×1.5 strict, volume-authenticity inclusive floor, bin utilization,
TVL) → `[weighted-score]` → entry-size floor → allocation headroom cap →
`[min-ticket]` → `[expected-profit]`.

Covered EXIT ordering:
hot-window (`halt` > `oor` > `timebox`) → `[position-loss-cap]` →
`[ta-exhaustion]` → IL dominance → `[volume-authenticity]` → `[fee-decay]` →
`[fee-il]` → `[yield-regression]` → `[trailing-stop]` with the live confidence
ladder and short-circuit trailing-counter semantics.

Covered risk/accounting verdicts: `evaluateRisk` over the quantized account
facts — EXIT always approved, ENTER rejected/adjusted by the shared risk chain,
HOLD skips risk evaluation entirely (matching live).

### Explicitly NOT unified in Slice 1 (remaining work)

- Live lifecycle exits: launch/runner lifecycle, fallen-angel, TP target,
  support-range, bonus-stage hold, fee-death, W15 depeg/drain, stale-read
  forced exit, RWA market-hours, TVL-drop, max-age/fee-starvation,
  volatility/Phase 2 rebalance and its rebalance-benefit gates.
- ENTER lane ladders and modifiers: launch/runner ladder + dip/scale-in/
  winner scale-in/chase-up/relist, hot-window entry ladder, fallen-angel entry,
  support-range geometry, TP-rearm, bidask-flip, sol-bid research, copy-signal
  size boost, normal/runner rotation, System One fresh re-consult and verdict
  persistence.
- All 14 `install*Helpers(rt, frame)` mutators remain in place (live still
  populates `LivePoolFrame`); Slice 1 adds the quantized context and routes the
  covered gates/predicates through the pure core without a big-bang rewrite.
- `LivePoolFrame` still carries the remaining mutator-installed closures and
  fields; `advisory` isolates systemone but the full frame decomposition is
  later slice work.
- `StrategyLane` adapters are read-only projections (lane matching, baseline
  range, hot-window overlay); execution dispatch does not yet consume
  `sizeAndRange`/`exitOverlay`.
- `VenueRange` / `VenuePositionRef` de-binning, `VenueApi` + `ChainContext`
  split (`docs/architecture-evolution.md` §6), and Blood Stage 2/3 alignment.

## 2. ABI / quantization contract

`QuantizedPoolContext` is the single immutable value the pure core reads:

```
QuantizedPoolContext = {
  pool:     QuantizedPoolFacts,          // edge-quantized pool + metrics facts
  position: QuantizedPositionFacts|null, // optional evaluated position
  account:  QuantizedAccountFacts,       // portfolio/risk/sizing facts
  policy:   QuantizedDecisionPolicy,     // thresholds/weights, quantized once
}
```

Units:

| Domain | Unit | Notes |
| --- | --- | --- |
| USD amounts (TVL, volume, fees, position values, sizes, floors, caps) | integer **micro-USD** (`bigint`, 1e-6 USD) | Decimal-exact via `engine/fixed-usd.ts` (`usdToMicroUsd`, ties away from zero). |
| Small USD prices (TA closes) | integer **1e-12 USD** fixed units (`bigint`) | Prices can sit below one micro-USD. |
| Dimensionless rates (fee/IL ratio, bin utilization, TVL velocity, volatility) | integer **ppm** (`number`, safe integer) | 1 ppm = 1e-6. |
| Volume authenticity | integer **milli** (`number`) | Existing F6 grid; floor via `volumeAuthFloorMilli`. |
| Percentages (fee APR %, yield regression %, trailing/stop/loss %) | integer **basis points** (`number`) | 1% = 100 bps. |
| Fractions (allocation caps, decay/regression ratios) | integer **basis points** (`number`) | 1.0 = 10_000 bps. |
| Bin quantities (active/lower/upper bin, binStep, drift, width) | safe integer | Fractional/NaN fail closed to `null`. |
| Durations (position age, confirm/decay/TA min-hold, hot hold) | integer **ms** | Rounded once; NaN/absent → `null`. |

Rules:

- **Quantize once at the edge.** `buildQuantizedPoolFacts`,
  `buildQuantizedPositionFacts`, `buildQuantizedAccountFacts`,
  `buildQuantizedDecisionPolicy` perform all rounding at construction; gates
  compare integer fields (e.g. `feeIlRatioPpm < feeIlRatioHardFloorPpm`,
  `feeIlRatioPpm × 2 > minFeeIlRatioPpm × 3`, `tvlMicro > candidateTvlFloorMicro`,
  `volumeAuthMilli < floorMilli`, `currentValueMicro × 10 >= depositedMicro × 9`).
- **Known flags are explicit.** `pool.known.{tvl, feesMeasured, volumeMeasured,
  feeIlRatio, volumeAuth, binUtilization, drift}` carry provenance/knownness;
  `null` values are unknown, never zero. Modeled secondary fees
  (`geckoterminal`) never vote on fee/IL; heuristic stats fail candidate gates
  closed.
- **Fail closed on NaN/non-finite.** Every quantizer returns `null` for
  non-finite/absent input; gates treat `null` as unknown/fail-closed (ENTER
  rejected at candidate gate or exit predicate skipped exactly where the prior
  float code skipped).
- **Rounding bound.** USD values are within 0.5 micro-USD of their exact
  decimal intent; rates are within 0.5 ppm / 0.5 bps; ties round away from
  zero. Existing boundary tests (`feeIlRatio == floor`, `trailingStopPct 0`,
  exact yield-regression threshold, candidate ×1.5 / 2× TVL floors, expected
  profit frontier) remain exact on the quantized grid.
- **Immutability.** Every constructed context (including nested objects and
  arrays) is deep-frozen; `withQuantizedPosition` / `withQuantizedAccount` /
  `withQuantizedPolicy` return new frozen contexts and never mutate the
  receiver.

## 3. Unified `decidePool` core and parity

- **Replay:** `evaluateReplayPool(input)` constructs the context from its
  input struct and calls `decidePool(ctx)`, mapping the result back to the
  existing `ReplayEvaluation` shape (confidence/sizes dequantized only at the
  output boundary). `trailingStopFires` / `nextTrailingBreachCount` remain
  exported from `evaluate-pool.ts` for Lean parity tests.
- **Live:** `live-evaluate-pool.ts` builds `frame.quantizedPool` after metrics
  and `frame.quantized` after the prospective lane/account facts are known.
  `live-entry-gates.ts` routes drift, fee/IL hard floor, candidate gates and
  weighted score through `decide-pool.ts`; `live-exit-evaluation.ts` routes
  volume-auth, fee-decay, fee/IL, yield-regression and trailing verdicts
  through the same pure predicates while preserving live side effects (logs,
  fee-decay peak tracking, yield baseline read, breach-counter map sync).
  Live decision text/audit rows remain byte-compatible with existing tests.
- **Parity evidence:**
  - `bench/live-vs-replay-parity.test.ts`: existing verdict parity preserved;
    new tests assert `decidePool(ctx)` is field-identical to
    `evaluateReplayPool` across ENTER/EXIT/HOLD/reject fixtures, that the live
    candidate-gate boundary matches the quantized core and replay kernel, and
    that live/replay/core agree on the fee/IL EXIT.
  - `bench/quantized-pool-context-parity.test.ts`: captures real cycles through
    the production loop, replays them offline through the recorded boundary,
    and asserts `traceText` byte-identical decision traces plus agreement with
    `decidePool` on both an ENTER-rejection fixture and a held-position HOLD
    fixture.
  - Existing suites (`bench/replay-determinism.test.ts`,
    `bench/cycle-evaluate-pool.test.ts`, `bench/candidate-gate-audit.test.ts`,
    `bench/fee-il-exit.test.ts`, `bench/fee-decay-exit.test.ts`,
    `bench/backtest-fidelity.test.ts`, `bench/e2e-backtest.test.ts`) pass
    unchanged.

## 4. Contracts

### `StrategyLane`

`engine/cycle/strategy-lane.ts` defines:

```ts
interface StrategyLane {
  id: LaneId;
  label: string;
  match(context: QuantizedPoolContext): boolean;
  sizeAndRange(context: QuantizedPoolContext): { sizeMicro, halfWidthBins, lowerBinId, upperBinId };
  exitOverlay(context: QuantizedPoolContext): { exits, tag, reasoning };
}
```

Adapters exist for the covered lanes (`normal`, `hot-window`, `launch`,
`fallen-angel`) in prospective precedence order; they wrap the existing lane
classifier (`laneIdOfMode`), baseline range helper
(`baselineHalfWidthForBinStep`), and the shared hot-window exit verdict.
`matchStrategyLane(ctx)` is now the live lane-resolution call site (behavior
identical to the classifier); `sizeAndRange`/`exitOverlay` remain read-only
projections until lane dispatch is migrated in a later slice.

### `AdvisoryPlugin`

`engine/cycle/advisory-plugin.ts` defines an optional narrow seam:

```ts
interface AdvisoryPlugin {
  id: string;
  evaluate(input: { context; sizeMicro }): { pluginId; sizeMicro; note } | null;
}
```

`runAdvisoryPlugins` / `applyAdvisorySizeMicro` default to no plugins and no
size change. `engine/cycle/systemone-advisory.ts` wraps the existing pure
`resolveSystemOneStressHalve` as a default-off adapter (paper-only + explicit
halve flag + usable judgments), consumed by `resolveNormalEnterSize`; optional
extra plugins can be passed via `NormalEnterSizeInput.advisoryPlugins`.
`LivePoolFrame` advisory state now lives under one `advisory` object
(`PoolAdvisoryFrame`) rather than loose `systemOne*` core fields.

## 5. Remaining #889 slices

1. **Slice 2 — stage pipeline + mutator retirement:** decompose
   `live-evaluate-pool.ts` into explicit pure value-in → value-out stages
   (`PoolSnapshot` → `QuantizedPoolContext` → `PoolSignals` → `SafetyVerdict` →
   `PositionDecisions` → `EnterProposal` → `RiskVerdict` → `ExecutionEffect`),
   move lifecycle/W15/TA/loss-cap/TVL-drop/age/volatility/rebalance and all
   ENTER lane ladders onto the same context/core, and retire the 14
   `install*Helpers(rt, frame)` mutators from the per-pool hot path.
2. **Slice 3 — lane dispatch + advisory isolation:** make ENTER/EXIT dispatch
   consume `StrategyLane.match/sizeAndRange/exitOverlay`; prune unproven lanes
   on expiry; move systemone consult/persistence fully behind an injected
   `AdvisoryPlugin` registry so `LivePoolFrame` no longer carries advisory
   state.
3. **Slice 4 — venue/chain seams:** `VenueRange`/`VenuePositionRef` de-binning
   of `Position`/`RebalanceParams`/decision targets and the `VenueApi` +
   `ChainContext` split behind `AdapterService` (`docs/architecture-evolution.md`
   §6 steps 1–4), keeping new shared math as integer kernels with fixture
   tables (Lean twin when it moves money) so Blood Stage 2/3 can consume the
   same contracts.
4. **Acceptance still open:** zero `install*Helpers` mutators on the per-pool
   hot path; live vs offline replay byte-identical across every enabled lane;
   `bun run verify` (including Lean, TLA+, Blood parity) green at every slice.
