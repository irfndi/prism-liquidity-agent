---
name: verify-fee-il-exit
description: Check the ONE fee/IL EXIT predicate (measured Data API fees AND maturity AND known bin utilization AND ratio strictly below 0.5, shared by the replay, live and launch lanes) against the Lean kernel fee_exit_fires, its laws and veto control, the parity vectors that compare the kernel to engine/fee-il-exit.ts itself, and the source scan that keeps a private floor comparison from reappearing. Use when touching engine/fee-il-exit.ts, FEE_IL_EXIT_FLOOR, the fee/IL branches of engine/cycle/evaluate-pool.ts / engine/cycle/live-exit-evaluation.ts / engine/launch-position.ts, native/lean fee_exit_fires, or native/rust/src/main.rs lean::fee_exit_fires.
---

# Verify the shared fee/IL EXIT predicate

## The promise

Exactly one rule decides the capital-protection fee/IL exit, and it lives in
`engine/fee-il-exit.ts` (`feeIlExitFires`). It fires only when **all four**
hold:

1. `feesMeasured` — the Data API measured the fees (modeled secondary-source
   and fabricated heuristic ratios are excluded, not trusted in either
   direction);
2. `mature` — the position is past the yield-maturity warmup (the launch lane
   passes `true`: its timebox owns the downside);
3. `binUtilizationKnown` — the bin reserves are known, so the IL term is
   trustworthy;
4. `feeIlRatio < FEE_IL_EXIT_FLOOR` (0.5, exclusive).

The TypeScript body MIRRORS the Lean kernel `fee_exit_fires`; the engine never
executes the kernel, and the two are pinned together by
`bench/lean-parity.test.ts`. **All three gates are kernel inputs** —
`fee_exit_fires (known, mature, bin_known, ratio)` — so the rule is the proven
predicate rather than a TS guard standing beside it. What stays TypeScript-side
and OUTSIDE the proof is provenance and nullability: whether the ratio was
measured, the null/non-finite path (the kernel takes a `Nat`), and the float
comparison before the ×100 quantization.

## The harm if it breaks

The floor has been written three times before (replay, live, launch) and one
copy silently dropped the bin-utilization veto. With the bin reserves unknown
the IL concentration multiplier sits at its 1× minimum, which **inflates** the
ratio — so a lane missing the veto fires a capital-protection exit on a number
the engine itself calls untrustworthy, and the position is cut for a reason no
other lane would accept. That is the #774 review finding.

The opposite drift is equally costly: a lane that restates the rule with the
floor baked in (`ratio < 0.5`) can move the floor without touching the kernel,
which is exactly how a kernel and its TS twin stop meaning the same thing.

## Where the property lives

- `engine/fee-il-exit.ts` — `FEE_IL_EXIT_FLOOR`, `FeeIlExitInput`,
  `feeIlExitFires` (the only body; its header maps each TS flag onto the
  kernel argument).
- Call sites (reviewed targets): `engine/cycle/evaluate-pool.ts` (replay),
  `engine/cycle/live-exit-evaluation.ts` (live), `engine/launch-position.ts`
  `isFeeIlBreached` (launch, always `mature: true`).
- `native/lean/PrismFormal/Kernels.lean` — `fee_exit_fires`; probe dispatch in
  `native/lean/Main.lean` (`fee_exit_fires <known> <mature> <bin_known> <ratioCenti>`).
- `native/lean/PrismFormal/Laws.lean` — `modeled_never_forces_exit` (an
  unmeasured ratio never forces an exit), `fee_exit_requires_bin_known` (∀
  ratio: unknown bins never fire), `fee_exit_launch_lane_requires_bin_known`,
  and the negative control `bin_veto_missing_fires_on_unknown_bins` /
  `bin_veto_spec_quiet_on_unknown_bins` plus
  `bin_veto_is_the_only_difference` (a veto-less twin differs from the spec
  **exactly** when the bin reserves are unknown — so a mutation cannot hide
  behind another input).
- Differential parity: `bench/lean-parity.test.ts` ("fee/IL EXIT matches
  feeIlExitFires over the full flag matrix") sweeps
  measured × mature × bins-known × ratios around the floor and compares the
  kernel to **`feeIlExitFires` itself** — never to a private mirror. It also
  asserts both outcomes and the veto occur in the sweep, and states the cent
  quantization band explicitly (0.499 maps to 50 centi).
- Source scan: `bench/fee-il-exit.test.ts` fails on a bare fee/IL floor
  comparison outside `engine/fee-il-exit.ts`, and asserts every lane calls the
  shared predicate.
- Rust host shadow: `native/rust/src/main.rs` `lean::fee_exit_fires(lean_bin,
  known, mature, bin_known, ratio)` — `prismd` shadows the kernel, never
  decides. Its `bin_known` is recorded PER POOL while the ratios are built
  (`reservesKnown !== false && anyStocked`, the same `liquidity_supply > 0`
  filter `concentration_multiplier` applies) and an absent entry reads as
  UNKNOWN, not as known: a ratio can exist with the bin array unavailable (the
  multiplier falls back to 1.0), which is exactly the case TS vetoes. Assuming
  a present ratio implied known bins would have made the shadow log a fire the
  engine would refuse.

## Tool and why

The rule is a four-way boolean gate over integer-quantized inputs, so it is a
Lean kernel plus laws quantified over every flag combination, checked
differentially against the TS predicate the lanes actually call. There is no
interleaving to explore, so no TLA+ model: the temporal neighbours (EXIT
precedence, cooldown) are covered by `verify-exit-precedence` and
`verify-cooldown-breaker`.

## Run the check

```bash
bun run verify:lean
LEAN_BIN=native/lean/.lake/build/bin/prism-kernels LEAN_PARITY_REQUIRED=1 \
  bun run test -- bench/lean-parity.test.ts bench/fee-il-exit.test.ts bench/launch-position.test.ts
bun run verify:rust     # prismd shadow arity + veto vector
```

Pass:

- `lake build` green, zero `sorry`, `prism-kernels main` still `300`;
- the flag-matrix parity sweep passes and reports a non-zero count of both
  fires and vetoed cases;
- the tree scan finds no second floor comparison;
- the Rust host tests pass with the four-argument wrapper.

Probe a single case (no Java, no TS):

```bash
native/lean/.lake/build/bin/prism-kernels fee_exit_fires true true true 40
# true
native/lean/.lake/build/bin/prism-kernels fee_exit_fires true true false 40
# false   (the bin-utilization veto — the launch-lane bug)
```

## If it fails

1. **Read the failing name.**
   - `fee_exit_requires_bin_known` / `fee_exit_launch_lane_requires_bin_known`
     → `fee_exit_fires` lost the `bin_known` conjunct.
   - `bin_veto_is_the_only_difference` → the kernel grew a *second* difference
     from the veto-less twin, i.e. the gate order or another conjunct changed.
   - `modeled_never_forces_exit` → an unmeasured ratio can now vote.
   - A parity vector → the kernel and `engine/fee-il-exit.ts` disagree: the TS
     predicate is the source of truth, so fix the kernel (and re-check every law
     above).
   - The tree scan → a lane re-derived the floor instead of calling
     `feeIlExitFires`.
   - A Rust test → the prismd shadow arity drifted from the kernel.
2. **Confirm against real code**, not only the kernel: read
   `engine/fee-il-exit.ts` and the three call sites; confirm each passes the
   flags it actually has (the launch lane's `mature: true` is deliberate).
3. **Real bug = restore the veto.** Never relax the kernel or the predicate to
   get green, and never reintroduce a private floor comparison.

## Prove the check still works

Every law above is total, and the control is proof-carrying, so the cheap proof
is a scratch edit:

1. Delete the `bin_known` conjunct from `fee_exit_fires` →
   `fee_exit_requires_bin_known` no longer proves (`lake build` exits 1) and the
   parity sweep disagrees with `feeIlExitFires` on the unknown-bins rows.
2. Change `FEE_IL_EXIT_FLOOR` to `0.6` in `engine/fee-il-exit.ts` only → the
   parity sweep fails (the kernel still uses 50 centi), which is the point of
   comparing against the real predicate rather than a mirror.
3. Drop `binUtilizationKnown` from the launch lane's call → the grid test in
   `bench/fee-il-exit.test.ts` fails (launch no longer equals the predicate).
4. Revert and re-run the commands above.

A check you have never seen fail proves nothing.

## Scope and limits

- **Modeled (Lean, total)**: the boolean gate over `(known, mature, bin_known,
  ratio-centi)`, and the veto-less twin used as the control.
- **Not modeled**: the provenance that produces `feesMeasured`
  (`hasMeasuredFees` is datapi-only — see `verify-decision-policy` for the
  modeled-ratio exclusion), the null/non-finite ratio path (TS returns false
  before reaching the kernel), `MIN_YIELD_EXIT_AGE_MS` maturity arithmetic, the
  hold-bias override, and the launch lane's `feesMeasuredFresh` freshness gate.
  Those are covered by `bench/fee-il-exit.test.ts`,
  `bench/launch-position.test.ts`, and the metric-level suites.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/fee-il-exit.ts` | `FEE_IL_EXIT_FLOOR`, `FeeIlExitInput`, `feeIlExitFires` |
| `engine/cycle/evaluate-pool.ts`, `engine/cycle/live-exit-evaluation.ts`, `engine/launch-position.ts` | reviewed targets: the three `feeIlExitFires` call sites |
| `native/lean/PrismFormal/Kernels.lean`, `native/lean/Main.lean` | `fee_exit_fires` (4-arg) + probe dispatch |
| `native/lean/PrismFormal/Laws.lean` | `modeled_never_forces_exit`, `fee_exit_requires_bin_known`, `fee_exit_launch_lane_requires_bin_known`, `bin_veto_is_the_only_difference`, `bin_veto_missing_fires_on_unknown_bins`, `bin_veto_spec_quiet_on_unknown_bins` |
| `bench/lean-parity.test.ts` | "fee/IL EXIT matches feeIlExitFires over the full flag matrix" |
| `native/rust/src/main.rs` | `lean::fee_exit_fires` wrapper + cargo vectors |
| `bench/fee-il-exit.test.ts`, `bench/launch-position.test.ts` | real-code companion tests (not proof) |

Last confirmed in sync: 2026-12-22 on `refactor/fee-il-exit-one-predicate`
(PR #774): 4-argument kernel, parity against `feeIlExitFires`, Rust shadow
updated, `lake build` green.
