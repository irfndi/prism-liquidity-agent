---
name: verify-launch-runner
description: Check the launch/runner dip lifecycle and launch stale out-of-range no-fee exit invariants (measured-APR admission with drift floor and persistence, provably-unfilled dip bids, chase-up/relist fill gates, in-range-only net-bleed exit, dip scale-in, and the deliberate time-bounded stale no-fee launch exit that fails closed on unmeasured/stale fees) against RunnerDipLifecycle.tla, NetBleed.tla, LaunchStaleNoFee.tla, Lean runner/dip/net_bleed/launch_stale laws/parity, and the launch/runner suites. Use when touching engine/market-runner.ts, engine/runner-chase-relist.ts, engine/cycle/launch-helpers.ts net-bleed helpers, engine/cycle/live-rebalance-evaluation.ts runner paths, engine/launch-position.ts, engine/cycle/live-exit-evaluation.ts launch lifecycle calls, or the launch/runner Lean kernels.
---

# Verify launch/runner dip lifecycle

## The promise

- **Admission (measured only):** a runner entry requires the lane
  enabled, the pool admitted, and a **datapi-measured** fee APR at/above
  `MARKET_SCAN_RUNNER_MIN_FEE_APR` (`pool.statsSource === "datapi"` —
  modeled secondary/heuristic fees never route a pool into the runner
  posture). Drift: unknown drift fails OPEN (cold ring cannot prove a
  decline) **except** a known falling knife (≥20h snapshot drop beyond
  −25% on a non-major leg); known drift below `MARKET_SCAN_RUNNER_MIN_DRIFT_BINS`
  (default −8, accepted range −100..0) rejects. Admission and rotation
  superiority must persist across `MARKET_SCAN_RUNNER_CONFIRM_CYCLES`
  consecutive above-floor **measured** observations — a single-cycle spike
  never qualifies.
- **Dip lifecycle:** a runner dip entry is a whole-below-market
  single-sided quote (Y) band. While price stays above the range the
  position is *provably unfilled* (`isProvablyUnfilledSingleSidedY`: no
  fees/rewards booked, quote-only Y holdings, never observed in-range).
  Entering the range or dipping below it proves a fill; fill evidence is
  monotone.
  - *Chase-up* re-anchors only a provably-unfilled, above-range band.
  - *Relist* sells only a **filled** above-range position.
  - Scale-in fires only with known anchor + known current price, below
    the step, and under the max-steps cap.
- **Net-bleed EXIT:** fires only on a mature runner candidate with
  measured fees, **in-range** (`isNetBleedInRange`), a genuine realized
  in-range observation whose window has matured
  (`resolveNetBleedMinAgeMs`: override clamped to the 15m-capped floor),
  strictly positive time-in-range, and a known **strictly negative**
  unfloored signed net. Unknown/non-negative is quiet;
  `RUNNER_NET_FLOOR_PCT` gates ENTER/rotation only, never this exit.
  Above-range (unfilled bid) and below-range phases never fire it.
- **Launch stale out-of-range no-fee EXIT** (`[launch-stale-no-fee]`): a
  deliberate time-bounded launch-lane exit (distinct from the runner
  net-bleed gate above) that fires ONLY when ALL hold: the threshold is
  enabled (`LAUNCH_STALE_EXIT_MINUTES > 0`; default 20, 0 disables), the
  position is out of range (`outOfRangeSince != null`), the continuous OOR
  duration reached the threshold, current 1h fees are measured from a
  FRESH datapi pool state (`poolStateFresh` + `hasMeasuredFees` + known
  non-negative fees), and measured 1h fees are at or below the $0.01 dust
  floor. Unknown/unmeasured/non-datapi fees, stale/cached pool state,
  in-range positions, within-grace durations and healthy fees never fire.
  It runs AFTER timebox > volume-decay > drawdown > fee-IL so existing
  rules retain precedence.

## The harm if it breaks

This lane trades the hottest pools in the book, so its failures are the
expensive ones. Admitting on modeled fees or a one-cycle spike buys
fabricated APR. Dropping the drift floor re-buys a pool already bleeding
for hours (the 2026-08 field incident tripped the daily drawdown pause).
Firing net-bleed on an unfilled above-range dip bid kills the entry
before it can fill — the 2026-12 ETCHY/SOL incident: a position 26.2m
old was closed by a clamped `0.00%/day < 1%/day` floor while price had
never traded through the band. Chase-up on a filled position chases the
market with real inventory; relist on an unfilled position sells tokens
the wallet does not hold from that position. The deliberate
stale-no-fee launch exit is a separate, time-bounded capital-release
rule for a launch position that has sat out of range with measured
near-zero fees past `LAUNCH_STALE_EXIT_MINUTES`; it must never widen into
unmeasured/stale fee inputs, in-range positions or healthy fees, and it
never preempts the existing launch rules.

## Where the property lives

- `engine/market-runner.ts`: `isMarketRunnerPool`, `isMarketRunnerAprQualified`,
  `runnerDriftGateRejects`, `consecutiveAboveFloorObservations` (the
  persistence ring), `shouldRotate`, `isRotationArmValid`, plus the
  falling-knife supplement (`isKnownFallingKnife` in the scan-set window
  price change — see `engine/scan-set.ts`).
- `engine/runner-chase-relist.ts`: `isProvablyUnfilledSingleSidedY`,
  `paperFillProvenByFees`, `planChaseUpRange`/`planRunnerChaseUp`,
  `planRelistRange`/`planRunnerRelist`/`planRunnerRelistForFacts`,
  `evaluateRunnerRelist`, `resolveRelistLeg`.
- `engine/cycle/launch-helpers.ts`: `isNetBleedCandidate`,
  `isNetBleedInRange`, `netBleedFires`, `resolveNetBleedMinAgeMs`,
  `resolveRunnerAprOutlier`, launch size/width helpers.
- `engine/cycle/live-rebalance-evaluation.ts`: `evaluateRunnerNetBleed`,
  `maybeChaseUpRunner`, `maybeRelistRunner` (the phase/filled gates at
  the call site); `engine/cycle/startup-and-hydration.ts` for the
  realized time-in-range window floor.
- `engine/launch-gate.ts` / `engine/launch-position.ts`: launch-lane
  admission sharing the drift floor (`[launch-drift-gate]`), and the pure
  `launchPositionExit` lifecycle policy including the `stale-no-fee`
  reason (`LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD`, `staleExitMinutes`,
  `outOfRangeSinceMs`, `feesMeasuredFresh`).
- `engine/cycle/live-exit-evaluation.ts`: `launchExitEvaluation` passes
  `outOfRangeSince` and `feesMeasuredFresh = frame.poolStateFresh &&
  hasMeasuredFees(frame.metrics)`; `describeLaunchExitReason` emits
  `[launch-stale-no-fee]`.
- Formal:
  - `native/tla/RunnerDipLifecycle.tla` — invariants
    `UnfilledNeverFeeExited`, `ChaseUpOnlyProvablyUnfilled`,
    `RelistOnlyFilled`, `NoExitAboveRangeViaFeeGate`; `RunnerDipLifecycleFixed`
    (pass), `DipNetBleedUnfilledBuggy`, `DipChaseFilledBuggy`,
    `DipRelistUnfilledBuggy` (each must fail exactly its invariant).
  - `native/tla/NetBleed.tla` — invariants `NetBleedRequiresInRange`,
    `NetBleedNeedsObservation`, `NetBleedImpliesNegativeNet`,
    `NetBleedUnknownQuiet`, `EventuallyNetBleedClose`; `NetBleedFixed` +
    `NetBleedWin` (pass), `NetBleedGraceOnlyBuggy`, `NetBleedNoGraceBuggy`,
    `NetBleedClampZeroBuggy`, `NetBleedUnknownVotesBuggy` (must fail).
  - `native/tla/LaunchStaleNoFee.tla` — invariants
    `StaleNoFeeRequiresEnabled`, `StaleNoFeeRequiresOutOfRange`,
    `StaleNoFeeRespectsMinOorDuration`,
    `StaleNoFeeRequiresMeasuredFees`, `StaleNoFeeRequiresFreshState`,
    `StaleNoFeeImpliesDustFees`, `StaleNoFeeYieldsToHigherPriority`;
    `LaunchStaleNoFeeFixed` (pass) and seven buggy controls
    (`LaunchStaleNoFeeDisabledBuggy`, `...InRangeBuggy`,
    `...MinDurationBuggy`, `...UnmeasuredBuggy`, `...StaleStateBuggy`,
    `...HealthyFeesBuggy`, `...PriorityBuggy`) each must fail exactly
    its invariant.
  - `scripts/tla-verify.sh` registers all eighteen configs.
  - `native/lean/PrismFormal/Kernels.lean`: `runner_admitted`,
    `runner_relist_action`, `dip_scale_fires`, `net_bleed_in_range`,
    `net_bleed_signed_negative`, `net_bleed_fires`, `net_bleed_min_age_ms`,
    `runner_provenance`, `scale_in_band_side_c`, `scale_in_topup_x_c`,
    `scale_in_topup_y_c`, `launch_stale_no_fee_fires`;
    20 `runner_*`, 9 `dip_scale_*`, 16 `net_bleed_*`, 4 `runner_provenance_*`,
    11 `scale_in_*`, 9 `launch_stale_no_fee_*` laws in `Laws.lean`.
  - `bench/lean-parity.test.ts`: `runner_admitted`, `dip_scale_fires`,
    `net_bleed_*` (incl. `net_bleed_min_age_ms`), `runner_provenance`
    (vs `isRunnerLaunchEntry`), `scale_in_band_side_c`/`scale_in_topup_*`
    (vs `scaleInBandLeg`/`scaleInTopUpLegUsd`, issues #599/#600), and
    `launch_stale_no_fee_fires` (vs `launchPositionExit`) vectors against
    the real TS helpers.
  - Blood leg (three-way parity, W8): `native/blood/runner_guard_kernels.blood`
    — `runner_provenance` (vs `isRunnerLaunchEntry` with the managed-lane
    projection), `scale_in_band_side` and `scale_in_topup_x` /
    `scale_in_topup_y` (vs `scaleInBandLeg` / `scaleInTopUpLegUsd`),
    `net_bleed_in_range` (vs `isNetBleedInRange`) and `falling_knife_blocks`
    (vs `isKnownFallingKnife`); fixtures from
    `scripts/blood/gen-runner-guard-fixtures.ts`
    (`native/blood/fixtures/runner-guard-cases.json`, 507 rows: 16 provenance,
    132 band side, 90 top-up split, 162 net-bleed range, 107 falling knife;
    parity in `scripts/blood/parity-runner-guards.ts`); Lean laws replayed in
    `native/blood/kernel_tests.blood`.
  - Blood leg (three-way parity, W13): `native/blood/falling_knife_kernels.blood`
    ports the normal-lane `[falling-knife-gate]` hysteresis decision
    (`evaluateFallingKnifeHysteresis` in `engine/falling-knife.ts`:
    `falling_knife_recovery_floor_bps`, `falling_knife_fresh_trip`,
    `falling_knife_active_window`, `falling_knife_change_recovered`,
    `falling_knife_recovered`, `falling_knife_mode`, `falling_knife_blocked`,
    `falling_knife_tripped_at`) with Lean twins/laws/probes, 5,217 fixture rows
    (`scripts/blood/gen-falling-knife-fixtures.ts`,
    `native/blood/fixtures/falling-knife-cases.json`, parity in
    `scripts/blood/parity-falling-knife.ts`) and 5 Blood law replays. The
    runner admission predicate stays `falling_knife_blocks` (W8).
- Tests: `bench/market-runner.test.ts`, `bench/runner-chase-relist.test.ts`,
  `bench/runner-dip.test.ts`, `bench/runner-dip-lifecycle-properties.test.ts`,
  `bench/net-bleed-dip-entry.test.ts`, `bench/launch-helpers.test.ts`,
  `bench/launch-gate.test.ts`, `bench/launch-position.test.ts`,
  `bench/decision-loop-exit.test.ts`, `bench/launch-entry-net-gate.test.ts`,
  `bench/runner-preset.test.ts`.

## Run the check

```bash
bun run test -- bench/market-runner.test.ts bench/runner-chase-relist.test.ts bench/runner-dip.test.ts bench/runner-dip-lifecycle-properties.test.ts bench/net-bleed-dip-entry.test.ts bench/launch-helpers.test.ts bench/launch-position.test.ts bench/decision-loop-exit.test.ts bench/lean-parity.test.ts && bun run verify:tla && PATH="$HOME/.elan/bin:$PATH" bun run verify:lean
```

Pass: the lane suites pass (measured-only admission, drift floor +
falling-knife, persistence, unfilled/filled phase gates, net-bleed
in-range/observation/negative conjunction, ETCHY-style above-range
net-bleed silence, launch stale-no-fee boundaries + fresh-datapi-only
E2E), every `RunnerDipLifecycle*`/`Dip*Buggy`/`NetBleed*`/
`LaunchStaleNoFee*` config reports `ok` with each buggy control violating
exactly its invariant, and Lean parity is green.

## If it fails

1. **Read the invariant.** `UnfilledNeverFeeExited` /
   `NoExitAboveRangeViaFeeGate` → `netBleedFires` lost its in-range or
   filled/observed conjunct (the ETCHY class). `ChaseUpOnlyProvablyUnfilled`
   → chase-up stopped requiring `isProvablyUnfilledSingleSidedY`.
   `RelistOnlyFilled` → relist stopped requiring fill evidence.
   `NetBleedImpliesNegativeNet`/`NetBleedUnknownQuiet` → the signed-net
   comparison was clamped to the ENTER floor or nulls vote.
   `StaleNoFee*` → the launch stale-no-fee rule ignored the enabled
   threshold, out-of-range/duration anchor, fresh datapi measurement/dust
   floor, or preempted a higher-priority launch exit.
2. **Confirm against the code.** Check the phase (`above`/`in`/`below`
   vs `[lower, upper]`) and fill-evidence definitions at the call site
   in `live-rebalance-evaluation.ts` match the model; a model-only drift
   (e.g. time-in-range fallback counted as observation) is the usual
   culprit — the empirical pool fallback is **not** a genuine observation.
3. **Real break = restore the conjunct.** Never weaken a TLA invariant,
   delete a buggy config, or lower a Lean law. Admission changes
   (floors, persistence cycles) update TLA + Lean + parity + tests
   together.

## Prove the check still works

The fourteen buggy controls (`Dip*` three, `NetBleed*` four,
`LaunchStaleNoFee*` seven) run on every `verify:tla`. Scratch breaks the
suites must catch (revert after): drop `inRange` from `netBleedFires`;
count the empirical time-in-range fallback as observed; clamp signed
net at the ENTER floor before comparing; chase-up a filled position;
admit a runner on a single-cycle APR spike (drop the persistence ring);
admit on gecko-modeled fees (`statsSource !== "datapi"`); fire
stale-no-fee with unmeasured/stale-state fees or with healthy fees, or
ahead of the fee-IL rule.

## Scope and limits

- **Modeled (TLA+)**: `RunnerDipLifecycle` abstracts phase + monotone
  fill evidence over the lifecycle actions; `NetBleed` models the exit
  gate conjunction over a bounded observation clock with weak-fairness
  liveness; `LaunchStaleNoFee` models the launch stale-no-fee exit gate
  conjunction over a bounded OOR clock (enabled/OOR/duration/measured/
  fresh/dust/priority) with one buggy control per gate. APR/drift/
  persistence admission arithmetic is out of both models.
- **Modeled (Lean)**: `runner_admitted` (incl. unknown-drift fail-open
  and the falling-knife veto), relist action, dip scale-in, net-bleed
  conjunction + min-age clamp, and `launch_stale_no_fee_fires` (disabled
  threshold, OOR/fresh/known prerequisites, exact duration boundary, dust
  floor, healthy-fee quiet), with parity vectors. The persistence ring,
  rotation arm TTL, outlier rejection, and the rule-priority order are
  TS-tested (priority is also modeled in `LaunchStaleNoFee.tla`).
- **Not covered**: rotation superiority economics (size-aware capture —
  see `verify-positions-risk` for caps), launch timebox/drawdown
  ownership of below-range risk, and live relist execution legs beyond
  the pure planners. The stale-no-fee rule is intentionally separate
  from the runner net-bleed invariants; `RunnerDipLifecycle.tla` and
  `NetBleed.tla` remain unchanged and still forbid above-range
  fee-velocity exits.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/market-runner.ts`, `engine/scan-set.ts` | `isMarketRunnerPool`, drift gate, persistence ring, falling-knife window |
| `engine/runner-chase-relist.ts` | `isProvablyUnfilledSingleSidedY`, chase-up/relist planners, `evaluateRunnerRelist` |
| `engine/cycle/launch-helpers.ts`, `engine/cycle/live-rebalance-evaluation.ts` | `isNetBleedCandidate`, `isNetBleedInRange`, `netBleedFires`, `resolveNetBleedMinAgeMs`, runner net-bleed/chase/relist call sites |
| `engine/launch-position.ts`, `engine/cycle/live-exit-evaluation.ts`, `engine/config/sections/launch-venues.ts` | `launchPositionExit` `stale-no-fee` rule, `LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD`, fresh-datapi fee gating, `LAUNCH_STALE_EXIT_MINUTES` |
| `native/tla/RunnerDipLifecycle.tla`, `native/tla/NetBleed.tla` + configs, `scripts/tla-verify.sh` | 4 + 5 invariants, 3 pass + 3 + 4 buggy configs |
| `native/tla/LaunchStaleNoFee.tla` + configs, `scripts/tla-verify.sh` | 7 invariants, 1 pass + 7 buggy configs |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `bench/lean-parity.test.ts` | `runner_*` (20), `dip_scale_*` (9), `net_bleed_*` (16), `runner_provenance_*` (4), `scale_in_*` (11), `launch_stale_no_fee_*` (9) laws + parity vectors |
| `native/blood/runner_guard_kernels.blood`, `scripts/blood/gen-runner-guard-fixtures.ts`, `native/blood/fixtures/runner-guard-cases.json`, `scripts/blood/parity-runner-guards.ts` | Blood twin: `runner_provenance`, `scale_in_band_side`, `scale_in_topup_x`/`_y`, `net_bleed_in_range`, `falling_knife_blocks` (507 rows in the `runner-guards` family) + Lean law replays |
| `native/blood/falling_knife_kernels.blood`, `scripts/blood/gen-falling-knife-fixtures.ts`, `native/blood/fixtures/falling-knife-cases.json`, `scripts/blood/parity-falling-knife.ts` | Blood twin (W13): normal-lane falling-knife hysteresis (`evaluateFallingKnifeHysteresis`) with Lean `falling_knife_*` kernels/laws/probes, 5,217 fixture rows and 5 Blood law replays |
| `bench/market-runner.test.ts`, `bench/runner-*.test.ts`, `bench/net-bleed-dip-entry.test.ts`, `bench/launch-*.test.ts`, `bench/decision-loop-exit.test.ts` | real-code companion tests |

Last confirmed in sync at commit: `67252ecc`.

Measured active-bin share recheck (2026-12-25): `evaluateRunnerNetBleed`
now feeds the measured active-bin share from valued `cycleBinArray` into
`computePositionSignedNetDailyPct` (capped concentration ≤ 5× fallback, never
the uncapped reference-span model), and normal rotation arms persist
`shareEstimate` for revalidation in `engine/market-runner.ts`. The
`netBleedFires` conjunction, `RunnerDipLifecycle.tla`, `NetBleed.tla`, and
the Lean runner/net-bleed kernels are unchanged. Re-ran the runner/net-bleed/
rotation/Lean suites, `verify:tla` (168 configs), and `verify:lean` green.
Last confirmed in sync at commit: `d618623b`.

Blood W8 recheck (2026-12-25): the `runner-guards` family ports
`runner_provenance`, `scale_in_band_side`, `scale_in_topup_x`/`_y`,
`net_bleed_in_range` and `falling_knife_blocks` (507 rows); `verify:blood` was
green across all nineteen kernel families and seven frames, `blood test` passed
163 tests, and the inclusive falling-knife floor negative control failed 5 of
507 rows before reverting. Lean/TLA sources unchanged. Move that marker forward
only after re-running the check and reading the admission gate, the
phase/filled definitions, `netBleedFires`, and the stale-no-fee call site.
New lifecycle actions must be added to the relevant TLA models before they
are claimed covered.

Config-units Phase 2 recheck (2026-12-25, branch
`feat/config-layers-phase2-units`): `MARKET_SCAN_RUNNER_CONFIRM_MS` replaces
the cadence-coupled runner confirmation cycle default; effective cycles derive
as `max(2, ceil(ms / SCAN_INTERVAL_MS))` (0ms disables) with explicit legacy
`MARKET_SCAN_RUNNER_CONFIRM_CYCLES` overrides preserved, and the
`aprob:<pool>` ring capacity in `engine/cycle/live-pool-screening.ts` grows
with the derived count (floor 4). Runner admission/net-bleed/chase/relist
predicates and the `RunnerDipLifecycle` / `NetBleed` / `LaunchStaleNoFee` TLA
models are unchanged; `bench/config-units-phase2.test.ts`,
`bench/runner-apr-ring.tear.ts`, and `bench/market-runner.test.ts` cover the
window + ring. See `verify-config-units`.

Blood W13 recheck (2026-12-26): the `falling-knife` family ports the normal-lane
falling-knife hysteresis decision (`evaluateFallingKnifeHysteresis`: fresh trip
on unknown drift + non-major leg + known change strictly below the drop floor,
active cooldown until expiry or strict recovery above `-(dropFloor - hysteresis)`,
unknown-change safety) with Lean `falling_knife_*` kernels/laws/probes, 5,217
fixture rows and 5 Blood law replays; `verify:blood` is green across all
twenty-eight kernel families and seven frames (28,160 rows), `blood check`/
`blood lint` clean, `blood test` 225 tests. Mutating the strict recovery
boundary `>` to `>=` failed 268 of 5,217 rows (negative control verified,
reverted). The runner admission predicate (`falling_knife_blocks` / W8) and
RunnerDipLifecycle/NetBleed/LaunchStaleNoFee TLA models are unchanged.
