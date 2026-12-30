---
name: verify-entry-band-margin
description: Check the below-market entry-band margin contract (a dip band must keep at least one empty bin between itself and the active bin; minDipOffsetBins/fitsBelowMarketBand and the entry-range-guard's own supported() budget are the same predicate; every dip-band planner clamps to that floor so it can never emit a band the guard rejects) plus the P0-1 funded single-sided bounds and OOR-side classification with Lean 4 kernels/laws, differential parity vectors, the Blood `entry-band` parity leg, and the real guard/planner tests. Use when touching engine/entry-range-guard.ts, the dip-band planners engine/tp-rearm.ts planTpRearm, engine/ta-signals.ts limitProxyDip/supportSpotDip, engine/cycle/entry-geometry.ts resolveRunnerBandGeometry, native/tla/RunnerDipLifecycle.tla, or the entry_band_* / funded_bounds_* / classify_oor_side Lean kernels/parity.
---

# Verify the below-market entry-band margin

## The promise

A single-sided dip band that sits BELOW the market needs the quote leg (Y);
bins above the active bin hold X. Two invariants follow and both are load
bearing:

- **Margin**: a below-market band keeps `MIN_ENTRY_EMPTY_BIN_MARGIN` (= 1)
  empty bin between its upper edge and the active bin, so the guard has at
  least one bin of active-bin movement to tolerate. A band ending AT
  `active - 1` is "wholly below market" by the letter and is still refused.
- **One floor, three planners**: `minDipOffsetBins(halfWidth)` is
  `-(halfWidth + 1 + margin)`, `fitsBelowMarketBand` and the guard's
  `supported(active - upper - 1 >= 1)` budget are the SAME predicate, and
  every planner clamps with `Math.min(rawOffset, minDipOffsetBins(halfWidth))`
  — so a clamped planner can never emit a band the guard rejects.
- **Funded single-sided bounds (P0-1, PR #887)**: a single-sided deposit funds
  only the bins on its side of the active bin (Y below, X above), so
  `resolveFundedBinBounds` clamps the planned band to the funded side (or fails
  closed when no funded bin remains). A FORCED single-sided band overhanging
  the active bin clamps with the same `MIN_ENTRY_EMPTY_BIN_MARGIN` (= 1) empty
  bin (`upper = active - 1 - margin` for Y, `lower = active + 1 + margin` for
  X), while bands already strictly below/above stay untouched; `classifyOorSide`
  reports which side of the range the active bin sits on.
- **Funded width preservation (2026-12-27)**: a NORMAL (balance-driven,
  `forcedSide === undefined`) straddling/symmetric request that executes
  single-sided keeps its requested total width on the funded side, capped at
  `MAX_SINGLE_POSITION_WIDTH_BINS` (70). A symmetric 69-bin
  `[active - 34, active + 34]` request becomes `[active - 68, active]` (Y) or
  `[active, active + 68]` (X) instead of collapsing to 35 bins and doubling
  downside concentration; a 100-bin straddle caps at 70 bins. Explicit forced
  bands and already one-sided bands are byte-identical. The clamp-only core
  (the Lean/Blood twin and legacy-position reconciliation) lives in
  `resolveFundedBinBoundsClamped`.

## The harm if it breaks

Two directions, both observed in production:

- **2026-12-15 zero-fill incident** — a launch-runner / TA limit-proxy entry
  anchored its range wholly below the active bin but forced a single-sided-X
  deposit. `AddLiquidityByStrategy2` accepted the tx and landed 0/0 tokens: an
  empty Meteora position with a phantom basis that the zero-fill / stale-read
  guards later had to catch.
- **PR #761 (live-only break)** — a planner emitted a band flush against the
  active bin (`upper = active - 1`). Paper trading accepted it; the live
  `entry-range-guard` refused it, so every live dip entry in that shape failed
  at broadcast while the paper book kept filling them — the two books diverged
  and the runner lane silently went quiet live.

## Where the property lives

- `engine/entry-range-guard.ts` — `MIN_ENTRY_EMPTY_BIN_MARGIN`,
  `minDipOffsetBins`, `fitsBelowMarketBand`, `resolveEntryRangeSupport` →
  `forcedYSupport` / `singleSidedYSupport` → `supported` (the
  `active - upper - 1 >= 1` budget and the `MAX_ENTRY_ACTIVE_BIN_SLIPPAGE_BINS`
  cap), `entrySlippagePercentForBins`, plus P0-1 `resolveFundedBinBounds`
  (`fundedBoundsForMode` width-preserving clamp for balance-driven
  single-sided-Y / single-sided-X, the forced single-sided margin rules, and
  `MAX_SINGLE_POSITION_WIDTH_BINS`), its clamp-only core
  `resolveFundedBinBoundsClamped` (also used by legacy reconciliation), and
  `classifyOorSide`.
- Planners that clamp: `engine/tp-rearm.ts` `planTpRearm`,
  `engine/ta-signals.ts` `limitProxyDip` (both
  `Math.min(rawDropBins, minDipOffsetBins(halfWidth))`),
  `engine/cycle/entry-geometry.ts` `resolveRunnerBandGeometry` (fails closed
  with `[runner-band]` when `fitsBelowMarketBand` is false), and
  `engine/blood-normal-bidask-kernels.ts` `resolveNormalBelowSpotBidAskPlanKernel`
  (Blood primary; frozen replay `scripts/blood/oracle-replay-normal-bidask.ts`) (places
  `upper = active - MIN_ENTRY_EMPTY_BIN_MARGIN - dipOffsetBins` with a
  decoupled band width, so its forced-Y band always keeps the margin).
- `native/lean/PrismFormal/Kernels.lean` — `entry_empty_bin_margin`,
  `min_dip_offset_bins`, `fits_below_market_band`, `guard_below_market_bins`,
  `guard_accepts_below_market_band`, `clamp_dip_offset_to_guard`, plus P0-1
  `funded_lower_bin`, `funded_upper_bin`, `funded_bounds_valid` (the
  `resolveFundedBinBoundsClamped` core; the width-preserving entry wrapper is
  not yet mirrored), `classify_oor_side`; probe dispatch in
  `native/lean/Main.lean`
  (`min_dip_offset_bins`, `fits_below_market_band`,
  `guard_accepts_below_market_band`, `clamp_dip_offset_to_guard`,
  `funded_lower_bin`, `funded_upper_bin`, `funded_bounds_valid`,
  `classify_oor_side`). W13 adds the normal-lane below-spot BidAsk kernels
  `normal_bidask_eligible`, `normal_bidask_band_bins`,
  `normal_bidask_upper_bin` and `normal_bidask_lower_bin` (probe dispatch and
  laws `normal_bidask_upper_lt_active`, `normal_bidask_upper_le_active_sub_two`,
  `normal_bidask_lower_le_upper`, `normal_bidask_eligible_band_bounds`).
- `native/lean/PrismFormal/Laws.lean` — the contract laws:
  `guard_budget_iff_fits`, `guard_budget_eq_active_minus_upper`,
  `guard_agrees_with_fits`, `fits_monotone`, `floor_dip_offset_fits`,
  `clamp_never_shallower_than_floor`, `clamp_passthrough_when_already_deep`,
  `clamped_planner_never_rejected`,
  `clamped_planner_never_rejected_by_guard` (∀ raw offset, ∀ half width), plus
  the proof-carrying must-fail controls `unmargined_floor_rejected` (holds for
  EVERY half width), `band_flush_below_active_rejected`,
  `guard_rejects_band_flush_below_active`, and the boundary vectors
  `guard_accepts_one_bin_deeper`, `min_dip_offset_two_bin_band`,
  `min_dip_offset_zero_width`. P0-1 laws/pins:
  `funded_two_sided_lower_unchanged`, `funded_two_sided_upper_unchanged`,
  `funded_two_sided_valid`, `single_sided_y_upper_clamps_at_active`,
  `single_sided_x_lower_clamps_at_active`,
  `forced_y_overhang_clamps_with_margin`, `forced_y_already_below_unchanged`,
  `forced_y_strictly_below_active`, `forced_x_overhang_clamps_with_margin`,
  `forced_x_already_above_unchanged`, `forced_x_strictly_above_active`,
  `inverted_range_invalid`, plus concrete pins
  (`funded_forced_y_overhang_pin`, `funded_forced_x_overhang_pin`,
  `funded_forced_y_no_room_invalid_pin`, `funded_forced_x_no_room_invalid_pin`,
  `funded_single_sided_y_wholly_above_invalid_pin`,
  `funded_single_sided_x_wholly_below_invalid_pin`, edge pins and
  `forced_*_overhang_margin_pin`) and OOR-side laws/pins
  (`classify_oor_side_above_iff`, `classify_oor_side_below_iff`,
  `classify_oor_side_in_range_iff`, `classify_oor_side_pilly_pins`,
  `classify_oor_side_boundary_pins`).
- Differential parity: `bench/lean-parity.test.ts` ("lean parity entry-band
  margin contract") checks `minDipOffsetBins`, `fitsBelowMarketBand` and the
  clamp against the kernels over half widths 0..100 and offsets
  `floor - 4 .. 2`, and asserts at least one shallower offset is actually
  rejected (the margin cannot be decorative). "lean parity funded single-sided
  bounds + oor side" checks `resolveFundedBinBoundsClamped` (ok + clamped
  lower/upper, two-sided / single-sided-Y / single-sided-X / forced overhang
  and already strict bands / no-room, unfunded-side and inverted failures,
  forced results re-checked through `resolveEntryRangeSupport`) and
  `classifyOorSide` (above/below/in-range, boundaries, Pilly and inverted
  branch order). The width-preserving `resolveFundedBinBounds` wrapper is
  covered by `bench/funded-bounds-oor-side.test.ts`; the kernels do not model
  that policy yet. Parity detects TS↔kernel DRIFT only — it computes its own
  clamp, so it cannot see a planner mutation.
- Blood leg (three-way parity): `native/blood/entry_band_kernels.blood` —
  `entry_empty_bin_margin`, `min_dip_offset_bins`, `fits_below_market_band`,
  `guard_below_market_bins`, `guard_accepts_below_market_band`,
  `clamp_dip_offset_to_guard`, plus P0-1 `funded_lower_bin`,
  `funded_upper_bin`, `funded_bounds_valid`, `classify_oor_side`; fixtures from
  `scripts/blood/gen-entry-band-fixtures.ts`
  (`native/blood/fixtures/entry-band-cases.json`, 1,680 rows: 1,275 band rows
  covering the Lean boundary vectors, half widths 0..120 × offsets
  `floor - 4 .. floor + 4`, and a seeded sweep; 274 funded_bounds rows covering
  funded clamps, overhanging forced Y/X, already-strict bands, no-room /
  unfunded-side / inverted failures, boundaries and a seeded sweep; 131
  oor_side rows covering above/below/in-range, boundaries, Pilly and a seeded
  sweep); parity in `scripts/blood/parity-entry-band.ts` (registered as
  `entry-band` in `scripts/blood/parity.ts`, split out to keep the gate file
  under the 2,000-line cap); the Lean laws replayed as 12 Blood tests in
  `native/blood/kernel_tests.blood` (8 margin + 4 funded/OOR).
- Blood side-orientation twin (W8): `policy_guard_kernels.entry_range_compatible`
  in `native/blood/policy_guard_kernels.blood` (the Lean `entryRangeCompatible`
  predicate vs `resolveEntryRangeSupport`'s side-orientation half on 260
  generous-margin rows in the `policy-guards` family, fixtures from
  `scripts/blood/gen-policy-guard-fixtures.ts`, parity in
  `scripts/blood/parity-policy-guards.ts`). The empty-bin margin contract
  itself stays owned by `entry_band_kernels.blood`.
- **Planner-exercising control**: `bench/entry-dip-band-guard.tear.ts`
  (`entry-dip-band-planners-meet-entry-range-guard`) drives the real planners
  (TP re-arm, TA limit proxy, runner band, chase-up, sell ladder, normal
  below-spot BidAsk) and asserts every band they emit survives
  `resolveEntryRangeSupport`. This is the control that catches a planner
  mutation; the parity sweep cannot.
- Temporal companion: `native/tla/RunnerDipLifecycle.tla` covers the runner
  dip lifecycle (fill evidence, net-bleed/chase-up/relist) for bands this
  contract produced — the margin itself is static arithmetic, so it lives in
  Lean, not in a state machine.

## Tool and why

The contract is pure integer arithmetic over signed bin ids: a Lean 4 kernel
plus a law quantified over every raw offset and half width is the totality
argument a bounded state machine cannot give. `decide` pins the boundaries;
`omega` closes the quantified facts. Differential parity vectors keep the
kernel honest against the TypeScript source of truth.

## Run the check

```bash
bun run verify:lean
LEAN_BIN=native/lean/.lake/build/bin/prism-kernels LEAN_PARITY_REQUIRED=1 \
  bun run test -- bench/lean-parity.test.ts
bun run test -- bench/entry-range-guard.test.ts
bun run test:tear            # includes entry-dip-band-guard.tear.ts
PATH="$HOME/.blood/bin:$PATH" bun run verify:blood   # includes the entry-band family
```

Pass:

- `lake build` completes with zero `sorry` and `prism-kernels main` still
  prints `300`;
- every entry-band parity vector is green, including the clamp-totality sweep
  and the "at least one rejected shallower offset" assertion, plus the P0-1
  funded-bounds clamp/validity and OOR-side parity vectors;
- the guard's real-code tests pass (orientation refusals, the empty-bin
  margin, the slippage-tolerance cap, funded bounds and OOR side);
- the tear model passes 200/200 runs (`entry-dip-band-planners-meet-
  entry-range-guard`), so the planners themselves are exercised, not just the
  pure predicate;
- `verify:blood` agrees on all 1,680 `entry-band` rows (1,275 band + 274
  funded_bounds + 131 oor_side, TS oracle and Blood binary) plus the
  `cooldown-win` (547 rows), W8 `policy-guards` (1,385 rows incl. 260
  `entry_range_compatible` rows) and `runner-guards` (507 rows) families and
  all other families/frames (13,388 rows across 22 families), `blood check`/
  `blood lint` are clean, and `blood test` passes all 195 tests including the
  8 entry-band margin law replays and the 4 P0-1 funded/OOR law replays.

Probe a single case directly (no Java, no TS):

```bash
native/lean/.lake/build/bin/prism-kernels min_dip_offset_bins 2
# -4
native/lean/.lake/build/bin/prism-kernels fits_below_market_band -3 2
# false  (a 2-bin band flush against the active bin: the PR #761 shape)
native/lean/.lake/build/bin/prism-kernels guard_accepts_below_market_band -4 2
# true
native/lean/.lake/build/bin/prism-kernels funded_bounds_valid 1 true 4980 5020 5000
# true  (forced Y overhang clamps to 4980..4998)
native/lean/.lake/build/bin/prism-kernels classify_oor_side -484 -450 -427
# 1  (above; 0 = in range, 2 = below)
```

## If it fails

1. **Read the failing law/test name.**
   - `clamped_planner_never_rejected` (or its `_by_guard` twin) → the clamp
     and the floor no longer agree: `clamp_dip_offset_to_guard` stopped taking
     the deeper of (raw, floor), or `min_dip_offset_bins` lost a bin.
   - `guard_agrees_with_fits` → `fitsBelowMarketBand` and the guard's
     `supported()` budget drifted apart (the margin appears in one and not the
     other).
   - `unmargined_floor_rejected` → the margin itself changed meaning (if this
     law stops proving, `MIN_ENTRY_EMPTY_BIN_MARGIN` or the `+1` in the floor
     moved, and a flush band would be accepted again).
   - `band_flush_below_active_rejected` → the boundary vector flipped: the
     guard now accepts `upper = active - 1`.
   - `forced_y_strictly_below_active` / `forced_x_strictly_above_active` or
     `forced_*_overhang_margin_pin` → a forced single-sided clamp stopped
     keeping the empty-bin margin; `funded_bounds_valid` no longer matches
     `resolveFundedBinBounds` on no-room / unfunded-side / inverted inputs
     (`funded_forced_*_no_room_invalid_pin`,
     `funded_single_sided_*_invalid_pin`, `inverted_range_invalid`).
   - `classify_oor_side_*` → above/below/in-range encoding or branch order
     drifted from `classifyOorSide` (0 in range, 1 above, 2 below).
   - A parity vector → the TS source and the kernel disagree; the TS side is
     source of truth, so fix the kernel (and recheck the laws it underpins).
2. **Confirm against real code**, not only the kernel: re-read
   `engine/entry-range-guard.ts` (the `supported` budget and both forced-leg
   branches) and each planner's clamp; confirm the planner still fails closed
   rather than silently shrinking its hypothesis.
3. **Real bug = restore the floor.** Never widen the guard to accept a flush
   band, never drop the `- 1` from the budget, never lower a law to get green.

## Prove the check still works

Every law above is a total statement, and the controls are proof-carrying, so
the fast way to see this check fail is to break a constant on a scratch edit:

1. Set `MIN_ENTRY_EMPTY_BIN_MARGIN = 0` → `unmargined_floor_rejected` and
   `band_flush_below_active_rejected` stop proving (`lake build` exits 1) and
   the parity vectors disagree with the TS side.
2. Change `minDipOffsetBins` to `-(halfWidth + 1)` (drop the margin) →
   `clamped_planner_never_rejected` fails, and
   `bench/entry-range-guard.test.ts` fails on the live refusal.
3. Change a planner's clamp from `Math.min` to `Math.max` (or drop it) → the
   TEAR model fails (`entry-dip-band-planners-meet-entry-range-guard`), not
   the parity sweep: parity keeps its own `Math.min`, so it stays green while a
   mutated planner emits rejected bands. Verified 2026-12-22 by mutating
   `planTpRearm` to `Math.max`, which produced
   `FAIL test entry-dip-band-planners-meet-entry-range-guard — 0/1 passed`.
4. Set `entry_empty_bin_margin` from `1` to `0` in
   `native/blood/entry_band_kernels.blood` → `verify:blood` exits 1 with 2,049
   field mismatches across the 1,680 `entry-band` rows (floor, fits, guard,
   clamp and forced-margin clamps all drift from the TS oracle). The same
   mutation in `native/lean/PrismFormal/Kernels.lean` fails `lake build`
   (`min_dip_offset_zero_width`, `funded_forced_y_overhang_pin`,
   `funded_forced_x_overhang_pin`, `funded_forced_y_no_room_invalid_pin`,
   `funded_forced_x_no_room_invalid_pin`, `funded_forced_y_upper_edge_pin`,
   `funded_forced_x_lower_edge_pin`). Verified 2026-12-25; reverting returns
   green.
5. Revert and re-run the commands above.

A check you have never seen fail proves nothing.

## Scope and limits

- **Modeled (Lean, total)**: the integer floor, the fits predicate, the
  guard's above-market budget, the clamp — for every raw offset and every
  half width; the P0-1 funded lower/upper clamps (two-sided / single-sided-Y /
  single-sided-X, forced margin rules), `funded_bounds_valid`, and the
  `classify_oor_side` code (0 in range, 1 above, 2 below).
- **Not modeled**: `Number.isFinite`/floor-sanitization of float inputs
  (`halfWidthBins` is floored by the TS side and projected as a `Nat`),
  non-integer bin-id host validation (`finiteInt`), the legacy-position
  wrapper `resolveLegacyPositionFundedBounds` (host-side rebalance/leg
  inference), `MAX_ENTRY_ACTIVE_BIN_SLIPPAGE_BINS` capping, the SDK
  slippage-percent conversion (`entrySlippagePercentForBins`), the sol-bid
  research band (`resolveSolBidBand`) which fails closed on depth/width
  infeasibility instead of clamping, and the paper-vs-live deposit-shape
  divergence itself. Those are covered by `bench/entry-range-guard.test.ts`,
  `bench/funded-bounds-oor-side.test.ts`, the solver band tests, and the
  runner-lane tear models.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `native/lean/PrismFormal/Kernels.lean`, `native/lean/Main.lean` | `entry_empty_bin_margin`, `min_dip_offset_bins`, `fits_below_market_band`, `guard_below_market_bins`, `guard_accepts_below_market_band`, `clamp_dip_offset_to_guard`, `funded_lower_bin`, `funded_upper_bin`, `funded_bounds_valid`, `classify_oor_side` + probe dispatch (`min_dip_offset_bins`, `fits_below_market_band`, `guard_accepts_below_market_band`, `clamp_dip_offset_to_guard`, `funded_lower_bin`, `funded_upper_bin`, `funded_bounds_valid`, `classify_oor_side`) |
| `native/lean/PrismFormal/Laws.lean` | `guard_budget_iff_fits`, `guard_budget_eq_active_minus_upper`, `guard_agrees_with_fits`, `fits_monotone`, `floor_dip_offset_fits`, `clamp_never_shallower_than_floor`, `clamp_passthrough_when_already_deep`, `clamped_planner_never_rejected`, `clamped_planner_never_rejected_by_guard`, `unmargined_floor_rejected`, `band_flush_below_active_rejected`, `guard_rejects_band_flush_below_active`, `guard_accepts_one_bin_deeper`, `min_dip_offset_two_bin_band`, `min_dip_offset_zero_width`; P0-1 `funded_two_sided_lower_unchanged`, `funded_two_sided_upper_unchanged`, `funded_two_sided_valid`, `single_sided_y_upper_clamps_at_active`, `single_sided_x_lower_clamps_at_active`, `forced_y_overhang_clamps_with_margin`, `forced_y_already_below_unchanged`, `forced_y_strictly_below_active`, `forced_x_overhang_clamps_with_margin`, `forced_x_already_above_unchanged`, `forced_x_strictly_above_active`, `inverted_range_invalid`, concrete funded/edge/margin pins, `classify_oor_side_above_iff`, `classify_oor_side_below_iff`, `classify_oor_side_in_range_iff`, `classify_oor_side_pilly_pins`, `classify_oor_side_boundary_pins` |
| `engine/entry-range-guard.ts` | reviewed target: `MAX_SINGLE_POSITION_WIDTH_BINS`, `MIN_ENTRY_EMPTY_BIN_MARGIN`, `minDipOffsetBins`, `fitsBelowMarketBand`, `resolveEntryRangeSupport` / `forcedYSupport` / `singleSidedYSupport` / `supported`, `resolveFundedBinBounds` (width-preserving entry policy) / `resolveFundedBinBoundsClamped` (kernels + legacy) / `fundedBoundsForMode` / `fundedSingleSidedYBounds` / `fundedSingleSidedXBounds`, `classifyOorSide` |
| `engine/tp-rearm.ts`, `engine/ta-signals.ts`, `engine/cycle/entry-geometry.ts` | reviewed target: `planTpRearm`, `limitProxyDip`, `resolveRunnerBandGeometry` (the three clamps) |
| `bench/lean-parity.test.ts` | "lean parity entry-band margin contract" vectors (floor, fits, guard agreement, clamp totality, at-least-one-rejection) + "lean parity funded single-sided bounds + oor side" vectors against `resolveFundedBinBoundsClamped` (ok/clamped bounds, forced overhang/already-strict/no-room, unfunded-side/inverted failures, guard re-check, OOR side above/below/in-range); the width-preserving `resolveFundedBinBounds` wrapper is covered by `bench/funded-bounds-oor-side.test.ts` |
| `native/blood/entry_band_kernels.blood`, `native/blood/kernel_tests.blood` | Blood twin: `entry_empty_bin_margin`, `min_dip_offset_bins`, `fits_below_market_band`, `guard_below_market_bins`, `guard_accepts_below_market_band`, `clamp_dip_offset_to_guard`, `funded_lower_bin`, `funded_upper_bin`, `funded_bounds_valid`, `classify_oor_side` + 12 Blood law tests replaying the Lean contract (8 margin + 4 funded/OOR) |
| `scripts/blood/gen-entry-band-fixtures.ts`, `native/blood/fixtures/entry-band-cases.json`, `scripts/blood/parity-entry-band.ts` | 1,680 generated rows from the TS guard oracle (1,275 band: Lean vectors, half widths 0..120 × offsets floor−4..floor+4, seeded sweep; 274 funded_bounds: vectors, boundary grid, seeded sweep; 131 oor_side: vectors, boundaries, Pilly, seeded sweep); `entry-band` parity family registered in `scripts/blood/parity.ts` |
| `native/blood/policy_guard_kernels.blood`, `scripts/blood/gen-policy-guard-fixtures.ts`, `scripts/blood/parity-policy-guards.ts` | Blood side-orientation twin: `entry_range_compatible` vs `resolveEntryRangeSupport` orientation (260 generous-margin rows in the `policy-guards` family) + Lean `entry_range_*` law replay; margin stays in `entry_band_kernels.blood` |
| `bench/entry-range-guard.test.ts`, `bench/funded-bounds-oor-side.test.ts`, `bench/entry-dip-band-guard.tear.ts` | real-code companion tests: the guard's own refusals, funded bounds/OOR-side oracle tests, and the planner-exercising tear model that is the real planner-mutation control |
| `engine/blood-normal-bidask-kernels.ts`, `engine/normal-bidask-entry.ts`, `bench/normal-bidask-entry.test.ts` | normal-lane below-spot one-sided BidAsk planner (Blood-primary `resolveNormalBelowSpotBidAskPlanKernel`; frozen replay in `scripts/blood/oracle-replay-normal-bidask.ts`): forced-Y margin placement, decoupled band width, guard/funded-bounds compatibility, and paper/live explicit-band wiring |
| `engine/hot-window-sol-bid.ts`, `bench/hot-window-single-sided-sol.test.ts` | hot-window single-sided SOL bid (`resolveHotWindowSolBidBand` / `buildHotWindowSolBidPlan`): `upper = active - 1 - MIN_ENTRY_EMPTY_BIN_MARGIN`, ceilinged depth→offset so the covered drop never under-shoots the request, a hard 70-bin `MAX_SINGLE_POSITION_WIDTH_BINS` refusal (never a silent shrink), a grid sweep asserting every feasible band passes `resolveEntryRangeSupport` with `forcedSide: "y"`, and the exit verdict built on `classifyOorSide` (unfilled-above holds, lower breach stops out, filled-above exits) |
| `native/blood/normal_bidask_kernels.blood`, `scripts/blood/gen-normal-bidask-fixtures.ts`, `native/blood/fixtures/normal-bidask-cases.json`, `scripts/blood/parity-normal-bidask.ts` | Blood-primary (W13, wired Phase 4 batch 23): `normal_bidask_eligible`, `normal_bidask_band_bins`, `normal_bidask_upper_bin`, `normal_bidask_lower_bin` vs the frozen `scripts/blood/oracle-replay-normal-bidask.ts` oracle (313 deduplicated rows: Lean pins, invalid-input matrix, valid-geometry grid, seeded sweep; full-span band with a 60-bin depth floor) + Lean law replays |

Hot-window SOL bid recheck (2026-12-26): the new `engine/hot-window-sol-bid.ts`
planner places every band with the guard's empty-bin margin
(`upper = active - 1 - margin`), refusal-not-shrink on the 70-bin cap, and its
exit verdict reuses `classifyOorSide`; `bench/hot-window-single-sided-sol.test.ts`
sweeps binStep × depth and asserts every feasible band is accepted by
`resolveEntryRangeSupport` with `forcedSide: "y"` (the live refusal path), and
`bench/entry-range-guard.test.ts` / `bench/funded-bounds-oor-side.test.ts` stay
green. `entryDepositModeFromLegs` is now exported (leg-implied deposit mode the
bid classifier reads) with no behavior change. Lean/Blood re-run requires the
`prism-kernels` binary + Blood toolchain (not built in this local checkout;
`bun run verify:lean` / `verify:blood` are the CI-side re-proof).

Last confirmed in sync: 2026-12-25 (Blood W10 funded single-sided bounds +
OOR-side extension of the `entry-band` family plus W8/W9 additions;
`verify:lean` green (zero `sorry`), `bench/lean-parity.test.ts` 145 tests
green, `verify:blood` green with 1,680 `entry-band` rows (1,275 band + 274
funded_bounds + 131 oor_side), 547 cooldown-win rows, 1,385 policy-guards rows
(incl. 260 `entry_range_compatible` rows), 507 runner-guards rows and all
other families/frames (13,388 rows across 22 families), 195 Blood tests,
`blood check`/`blood lint` clean, `scripts/blood/parity.ts` 1,945 lines; the
existing margin laws and `scripts/tla-verify.sh` are unchanged, and P0-1 adds
the funded/OOR kernels + laws).

Width-preservation recheck (2026-12-27): `resolveFundedBinBounds` now keeps a
normal (unforced) straddling single-sided request's total width on the funded
side (`[active - 34, active + 34]` → `[active - 68, active]` / `[active,
active + 68]`, capped at 70), while explicit forced and already one-sided bands
are byte-identical. `resolveFundedBinBoundsClamped` preserves the P0-1 clamp
the Lean/Blood kernels and legacy-position reconciliation consume, so the
native twins and their fixtures are unchanged (the parity oracles now import
the clamped function). `bench/funded-bounds-oor-side.test.ts` covers the
wrapper (69-bin Y/X, 100-bin cap at 70, forced and already-one-sided
byte-identical, live adapter wrapper); `bench/adapter-enter.test.ts` covers a
balance-driven adapter entry end to end. `bun run lint`, `bun run format:check`,
`bun run check:unused-exports` and `bun run docs:audit` are green; Lean/Blood
re-runs need the native toolchains (CI).

Blood W13 recheck (2026-12-26): the `normal-bidask` family ports the
below-spot quote-only BidAsk eligibility and bin-bounds kernel
(`normal_bidask_eligible`, `normal_bidask_band_bins`, `normal_bidask_upper_bin`,
`normal_bidask_lower_bin`) against `resolveNormalBelowSpotBidAskPlan`, with Lean
laws proving eligible bands keep `upper <= active - 2` (strictly below the
active bin with the empty-bin margin), `lower <= upper` and
`bandFloor <= band <= maxBins - 1` (the configured depth floor preserves the
winning >=60-bin span); 313 deduplicated fixture rows and 3 Blood law replays.
`verify:blood` is green across all twenty-eight kernel families and seven
frames (25,328 rows), `blood check`/`blood lint` clean, `blood test` 225 tests.
The normal-bidask upper-edge off-by-one mutation remains the family's
negative control (re-run against the refreshed 313-row fixture).

Normal-bidask 60-bin resting-bid upgrade (2026-12-28): `resolveNormalBelowSpotBidAskPlan`
now takes `minBandBins` (default 60, clamped to `maxBins - 1`) and builds
`band = clamp(2 × halfWidth + 1 - margin - dip, minBandBins, maxBins - 1)`; the
live 34-bin/8%-dip plan is 60 bins (`upper = active - 9`, `lower = active - 68`).
The rest of the resting-bid behavior lives in
`engine/normal-bidask-lifecycle.ts` (no generic recenter above the band, OOR
alert downgraded to info, PR #1167 profit lock suppressed until fill, opt-in
runaway/timebox exits), with `bench/normal-bidask-entry.test.ts` /
`bench/normal-bidask-lifecycle.test.ts` covering the geometry, quote guard,
config/DB/hot-reload registration, expected-profit bid pricing and the
unfilled-bid interactions. `verify:lean` and `verify:blood` green.
