---
name: verify-launch-runner
description: Check the launch/runner dip lifecycle invariants (measured-APR admission with drift floor and persistence, provably-unfilled dip bids, chase-up/relist fill gates, in-range-only net-bleed exit, dip scale-in) against RunnerDipLifecycle.tla, NetBleed.tla, Lean runner/dip/net_bleed laws/parity, and the launch/runner suites. Use when touching engine/market-runner.ts, engine/runner-chase-relist.ts, engine/cycle/launch-helpers.ts net-bleed helpers, engine/cycle/live-rebalance-evaluation.ts runner paths, or the launch/runner Lean kernels.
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
the wallet does not hold from that position.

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
  admission sharing the drift floor (`[launch-drift-gate]`).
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
  - `scripts/tla-verify.sh` registers all ten configs.
  - `native/lean/PrismFormal/Kernels.lean`: `runner_admitted`,
    `runner_relist_action`, `dip_scale_fires`, `net_bleed_in_range`,
    `net_bleed_signed_negative`, `net_bleed_fires`, `net_bleed_min_age_ms`,
    `runner_provenance`, `scale_in_band_side_c`, `scale_in_topup_x_c`,
    `scale_in_topup_y_c`;
    20 `runner_*`, 9 `dip_scale_*`, 16 `net_bleed_*`, 4 `runner_provenance_*`,
    11 `scale_in_*` laws in `Laws.lean`.
  - `bench/lean-parity.test.ts`: `runner_admitted`, `dip_scale_fires`,
    `net_bleed_*` (incl. `net_bleed_min_age_ms`), `runner_provenance`
    (vs `isRunnerLaunchEntry`), `scale_in_band_side_c`/`scale_in_topup_*`
    (vs `scaleInBandLeg`/`scaleInTopUpLegUsd`, issues #599/#600) vectors
    against the real TS helpers.
- Tests: `bench/market-runner.test.ts`, `bench/runner-chase-relist.test.ts`,
  `bench/runner-dip.test.ts`, `bench/runner-dip-lifecycle-properties.test.ts`,
  `bench/net-bleed-dip-entry.test.ts`, `bench/launch-helpers.test.ts`,
  `bench/launch-gate.test.ts`, `bench/launch-position.test.ts`,
  `bench/launch-entry-net-gate.test.ts`, `bench/runner-preset.test.ts`.

## Run the check

```bash
bun run test -- bench/market-runner.test.ts bench/runner-chase-relist.test.ts bench/runner-dip.test.ts bench/runner-dip-lifecycle-properties.test.ts bench/net-bleed-dip-entry.test.ts bench/launch-helpers.test.ts bench/lean-parity.test.ts && bun run verify:tla && bun run verify:lean
```

Pass: the lane suites pass (measured-only admission, drift floor +
falling-knife, persistence, unfilled/filled phase gates, net-bleed
in-range/observation/negative conjunction, ETCHY-style above-range
silence), every `RunnerDipLifecycle*`/`Dip*Buggy`/`NetBleed*` config
reports `ok` with each buggy control violating exactly its invariant,
and Lean parity is green.

## If it fails

1. **Read the invariant.** `UnfilledNeverFeeExited` /
   `NoExitAboveRangeViaFeeGate` → `netBleedFires` lost its in-range or
   filled/observed conjunct (the ETCHY class). `ChaseUpOnlyProvablyUnfilled`
   → chase-up stopped requiring `isProvablyUnfilledSingleSidedY`.
   `RelistOnlyFilled` → relist stopped requiring fill evidence.
   `NetBleedImpliesNegativeNet`/`NetBleedUnknownQuiet` → the signed-net
   comparison was clamped to the ENTER floor or nulls vote.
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

The seven buggy controls run on every `verify:tla`. Scratch breaks the
suites must catch (revert after): drop `inRange` from `netBleedFires`;
count the empirical time-in-range fallback as observed; clamp signed
net at the ENTER floor before comparing; chase-up a filled position;
admit a runner on a single-cycle APR spike (drop the persistence ring);
admit on gecko-modeled fees (`statsSource !== "datapi"`).

## Scope and limits

- **Modeled (TLA+)**: `RunnerDipLifecycle` abstracts phase + monotone
  fill evidence over the lifecycle actions; `NetBleed` models the exit
  gate conjunction over a bounded observation clock with weak-fairness
  liveness. APR/drift/persistence admission arithmetic is out of both
  models.
- **Modeled (Lean)**: `runner_admitted` (incl. unknown-drift fail-open
  and the falling-knife veto), relist action, dip scale-in, and the
  net-bleed conjunction + min-age clamp, with parity vectors. The
  persistence ring, rotation arm TTL, and outlier rejection are
  TS-tested only.
- **Not covered**: rotation superiority economics (size-aware capture —
  see `verify-positions-risk` for caps), launch timebox/drawdown
  ownership of below-range risk, and live relist execution legs beyond
  the pure planners.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/market-runner.ts`, `engine/scan-set.ts` | `isMarketRunnerPool`, drift gate, persistence ring, falling-knife window |
| `engine/runner-chase-relist.ts` | `isProvablyUnfilledSingleSidedY`, chase-up/relist planners, `evaluateRunnerRelist` |
| `engine/cycle/launch-helpers.ts`, `engine/cycle/live-rebalance-evaluation.ts` | `isNetBleedCandidate`, `isNetBleedInRange`, `netBleedFires`, `resolveNetBleedMinAgeMs`, runner net-bleed/chase/relist call sites |
| `native/tla/RunnerDipLifecycle.tla`, `native/tla/NetBleed.tla` + configs, `scripts/tla-verify.sh` | 4 + 5 invariants, 2 pass + 3 + 4 buggy configs |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `bench/lean-parity.test.ts` | `runner_*` (20), `dip_scale_*` (9), `net_bleed_*` (16), `runner_provenance_*` (4), `scale_in_*` (11) laws + parity vectors |
| `bench/market-runner.test.ts`, `bench/runner-*.test.ts`, `bench/net-bleed-dip-entry.test.ts`, `bench/launch-*.test.ts` | real-code companion tests |

Last confirmed in sync at commit: `66e6640`. Move that marker forward
only after re-running the check and reading the admission gate, the
phase/filled definitions, and `netBleedFires`. New lifecycle actions
must be added to both TLA models before they are claimed covered.
