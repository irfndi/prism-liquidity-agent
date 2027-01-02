---
name: verify-fee-il-exit
description: Check the ONE fee/IL EXIT rule (measured Data API fees AND maturity AND known bin utilization AND ratio strictly below 0.5, shared by the replay, live and launch lanes) against the Lean kernel fee_exit_fires, its laws and veto control, and the Blood primary `fee-il` kernel family plus the frozen replay oracle and parity vectors. Use when touching engine/blood-fee-il-kernels.ts, engine/fee-il-model.ts, scripts/blood/oracle-replay-fee-il.ts, the fee/IL branches of engine/cycle/decide-pool.ts / engine/cycle/live-exit-evaluation.ts / engine/launch-position.ts, native/lean fee_exit_fires.
---

# Verify the shared fee/IL EXIT predicate

## The promise

Exactly one rule decides the capital-protection fee/IL exit: the Blood `fee-il`
kernel family (`engine/blood-fee-il-kernels.ts`, primary on live paths) over the
integer model projected at the ingestion edge (`engine/fee-il-model.ts`); the
synchronous offline replay core keeps the frozen `scripts/blood/oracle-replay-fee-il.ts` copy
and `scripts/blood/oracle-fee-il.ts` is the frozen parity oracle. It fires only
when **all four** hold:

1. `feesMeasured` — the Data API measured the fees (modeled secondary-source
   and fabricated heuristic ratios are excluded, not trusted in either
   direction);
2. `mature` — the position is past the yield-maturity warmup (the launch lane
   passes `true`: its timebox owns the downside);
3. `binUtilizationKnown` — the bin reserves are known, so the IL term is
   trustworthy;
4. `feeIlRatio < FEE_IL_EXIT_FLOOR` (0.5, exclusive).

The Blood kernel is the primary decision and the Lean kernel `fee_exit_fires`
states its flag laws; `bench/lean-parity.test.ts` pins the Lean kernel to the
frozen float predicate (`scripts/blood/oracle-fee-il.ts`). **All three gates are kernel inputs** —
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

- `engine/blood-fee-il-kernels.ts` — primary `fee-il` dispatch (EXIT fails
  SAFE on a transiently unavailable kernel or a missing legacy model, and
  FIRES on a present-but-out-of-domain model to preserve exit sovereignty;
  ENTER floor / candidate fail CLOSED). The model is integer micro-USD
  (`engine/fee-il-model.ts`), so the grid reaches $9,007,199,254.74 of fees/TVL;
  a residual out-of-domain hit increments
  `bloodKernel.families["fee-il"].domainRejections` and logs a warning.
- `engine/fee-il-model.ts` — the integer model projection; `scripts/blood/oracle-replay-fee-il.ts`
  — the frozen synchronous replay copy; `scripts/blood/oracle-fee-il.ts` — the
  frozen parity/generator oracle.
- Call sites (reviewed targets): `engine/cycle/decide-pool.ts` (replay),
  `engine/cycle/live-exit-evaluation.ts` + `engine/cycle/fee-il-live-kernels.ts`
  (live/launch). The launch lane passes `mature: true` by construction.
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
  kernel to the frozen **`feeIlExitFires`** oracle — never to a private mirror. It also
  asserts both outcomes and the veto occur in the sweep, and states the cent
  quantization band explicitly (0.499 maps to 50 centi).
- Source scan: `bench/fee-il-exit.test.ts` fails on a bare fee/IL floor
  comparison outside `scripts/blood/oracle-replay-fee-il.ts`, and asserts the live lanes
  dispatch the Blood primary and replay uses the frozen copy.
- Domain/cutoff coverage: `bench/fee-il-numeric-grid.test.ts` pins the
  micro-USD projection and the live dispatcher at $8.9M / $9.007M / $9.008M /
  $50M / $500M / $1B TVL (both verdicts) and the out-of-domain EXIT fires +
  counter; `bench/blood-decide-guards-primary.test.ts` pins the distinct audit
  reason (`numeric-grid domain rejection` vs the below-floor ratio).
  `native/blood/fixtures/fee-il-cases.json` carries the matching cutoff rows.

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
BLOOD_PARITY_REQUIRED=1 bun run scripts/blood/parity.ts --build fee-il
```

Pass:

- `lake build` green, zero `sorry`, `prism-kernels main` still `300`;
- the flag-matrix parity sweep passes and reports a non-zero count of both
  fires and vetoed cases;
- the Blood `fee-il` parity check passes (`BLOOD_PARITY_REQUIRED=1` fails
  loudly when the binary is missing);
- the tree scan finds no second floor comparison;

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
   - A parity vector → the Blood kernel and the frozen oracle disagree: fix
     the kernel (and re-check every law above).
   - The tree scan → a lane re-derived the floor instead of calling
     `feeIlExitFires`.
2. **Confirm against real code**, not only the kernel: read
   `engine/blood-fee-il-kernels.ts` and the call sites; confirm each passes the
   flags it actually has (the launch lane's `mature: true` is deliberate).
3. **Real bug = restore the veto.** Never relax the kernel or the predicate to
   get green, and never reintroduce a private floor comparison.

## Prove the check still works

Every law above is total, and the control is proof-carrying, so the cheap proof
is a scratch edit:

1. Delete the `bin_known` conjunct from `fee_exit_fires` →
   `fee_exit_requires_bin_known` no longer proves (`lake build` exits 1) and the
   parity sweep disagrees with `feeIlExitFires` on the unknown-bins rows.
2. Change `FEE_IL_EXIT_FLOOR` to `0.6` in `scripts/blood/oracle-fee-il.ts` only →
   the parity sweep fails (the Lean kernel still uses 50 centi), which is the
   point of comparing against the real predicate rather than a mirror.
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
| `engine/blood-fee-il-kernels.ts`, `engine/fee-il-model.ts`, `scripts/blood/oracle-replay-fee-il.ts` | Blood primary dispatch, integer model projection, frozen replay copy |
| `engine/cycle/decide-pool.ts`, `engine/cycle/live-exit-evaluation.ts`, `engine/cycle/fee-il-live-kernels.ts`, `engine/launch-position.ts` | reviewed targets: replay, live and launch fee/IL branches |
| `native/lean/PrismFormal/Kernels.lean`, `native/lean/Main.lean` | `fee_exit_fires` (4-arg) + probe dispatch |
| `native/lean/PrismFormal/Laws.lean` | `modeled_never_forces_exit`, `fee_exit_requires_bin_known`, `fee_exit_launch_lane_requires_bin_known`, `bin_veto_is_the_only_difference`, `bin_veto_missing_fires_on_unknown_bins`, `bin_veto_spec_quiet_on_unknown_bins` |
| `bench/lean-parity.test.ts` | "fee/IL EXIT matches feeIlExitFires over the full flag matrix" |
| `bench/fee-il-exit.test.ts`, `bench/launch-position.test.ts` | real-code companion tests (not proof) |
| `bench/fee-il-numeric-grid.test.ts`, `native/blood/fixtures/fee-il-cases.json` | micro-USD domain/cutoff rows and the out-of-domain EXIT-fires policy |

Last confirmed in sync: 2027-01-02 on `fix/blood-fee-il-numeric-grid` (F10):
the model moved from nano-USD to the F8 micro-USD contract (grid ceiling
$9,007,199,254.74 instead of ~$9.007M), a present-but-out-of-domain model now
fires the EXIT (exit sovereignty) with a `domainRejections` counter + warning
while a transient kernel loss or missing model still fails SAFE, and cutoff
fixtures/tests cover $8.9M / $9.007M / $9.008M / $50M / $500M / $1B. The Lean
kernel `fee_exit_fires` is untouched (it takes the ratio, not USD). The Rust
host was retired (#890) on 2026-12-27, so the shadow wrapper and cargo vectors
are gone; the Lean kernel and TS predicate are the remaining pinned pair.
