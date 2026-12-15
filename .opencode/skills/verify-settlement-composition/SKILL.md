---
name: verify-settlement-composition
description: Check the settlement proceeds composition and ledger accounting identities (close-SOL leg added once, NULL unless every priced leg confirmed, rolling halt honesty). Use when touching engine/autonomous-runtime.ts settlement finalization (settlementGroupRealizedUsd, settlementDirectProceedsUsd, finalizeOneSettlementGroup), engine/pnl.ts realized-PnL helpers, native/tla/Ledger.tla, or the settlement configs under native/tla/.
---

# Verify settlement composition

## The promise

For a settled close, the ledger books either the full component sum —
direct/close-SOL leg added **once** plus confirmed job outputs, less deposit,
measured entry overhead and close costs — or NULL (`Unknown`). It never books
a partial-group figure and never double-counts the close-SOL leg; entry
overhead is subtracted so rent refunds do not book as profit; the rolling
realized-PnL halt is recomputed over the last window of known post-baseline
closes and an override baseline clears it.

## The harm if it breaks

A double-counted close-SOL leg or a partial settlement fill books phantom
profit (or hides a real loss), which feeds `REALIZED_PNL_HALT` and the per-pool
kill switch — capital stops cutting losses based on a wrong number. The
project's 2026-11-26 incident booked refunded rent as profit (+16% on $20)
for three months; the 2026-12-14 CLAUDIA/USDC sale dropped the direct USDC
leg and booked −$8.99 against −$0.85 chain truth. Both inverted the ledger.

## Where the property lives

- `native/tla/Ledger.tla` — settlement composition lane:
  `JobKinds`, `JobPriced`, `FullyPriced`, `ComponentSum`, `SettledRealized`,
  `CloseSettled`, and `SettledMatchesComponents`; plus the rolling-halt
  invariants `HaltImpliesLoss`, `OverrideClearsHalt`, `PostOverrideRearm`,
  `LedgerMatchesTruePnl`, `NoPhantomProfit`. Module header lines 42–68 state
  exactly which engine algebra is modeled (the v35 close-SOL composition).
- `native/tla/LedgerSettlementFixed.cfg` (must pass) and
  `native/tla/LedgerSettlementBuggy.cfg` (must fail
  `SettledMatchesComponents` via `DoubleCountCloseSol = TRUE`);
  `LedgerFixed.cfg`, `LedgerBuggy.cfg`, `LedgerOverheadBuggy.cfg` cover the
  rolling halt and entry-overhead identity.
- `scripts/tla-verify.sh` registers all five ledger runs; `run_must_fail`
  requires exit 12 and exactly one invariant-violation line naming the
  expected invariant.
- Engine source the model mirrors (read alongside any change):
  `engine/autonomous-runtime.ts` `settlementGroupRealizedUsd`,
  `settlementDirectProceedsUsd`, `settlementJobsFullyPriced`,
  `effectiveSettlementRealized`, `finalizeOneSettlementGroup`; `engine/pnl.ts`
  `computeNetRealizedPnlUsd`; `engine/db-service.ts` `finalizeSettlementGroup`.
- Real-code companion tests (not proof):
  `bench/program-autonomous-token.test.ts` (settlement composition, v39
  direct-leg, actualization, overhead gates, both-legs-or-NULL) and
  `bench/pnl-accounting.test.ts`.

## Run the check

```bash
bun run verify:tla && bun run test -- bench/program-autonomous-token.test.ts
```

Pass: `LedgerFixed`, `LedgerSettlementFixed`, and the halt/overhead runs hold;
`LedgerBuggy` violates exactly `HaltImpliesLoss`, `LedgerOverheadBuggy`
exactly `LedgerMatchesTruePnl`, `LedgerSettlementBuggy` exactly
`SettledMatchesComponents`; the settlement/program tests pass.

Read every TLA+ result with the pstack `/statechart` skill: it renders each
invariant violation as its shortest path in plain words and draws the state
graph when the model passes.

## If it fails

1. **Read the failing invariant and counterexample.** `SettledMatchesComponents`
   → the model's composition no longer adds the close-SOL leg once, changes
   the cost/overhead/cost-leg signs, or lets a partial group book. A halt
   invariant → `WindowSeq`/`RollingHalted`/`HaltUpdate`/`Override` drifted.
2. **Confirm against the engine, not only the model.** Compare the failing
   transition with `settlementGroupRealizedUsd` in
   `engine/autonomous-runtime.ts` and the identity in `engine/pnl.ts`. If the
   engine changed, update the model's algebra *before* changing tests; the
   negative control must keep failing on the defect it names.
3. **Real bug = restore the engine fix.** Never weaken an invariant or
   delete a negative control to get green. If a new settlement feature is
   intended, extend the model and add fixed + buggy configs for it (and keep
   prior controls passing).
4. **Known coverage gap, not a pass:** the model does **not** cover the v39
   direct-leg column, actualization, sibling-wait, or SOL denomination — a
   change there cannot be validated by this command's TLA step; rely on the
   companion tests and flag the gap here until `Ledger.tla` is extended.

## Prove the check still works

- TLA negative control: `LedgerSettlementBuggy.cfg` (already in the gate)
  sets `DoubleCountCloseSol = TRUE` and must exit 12 with exactly
  `Invariant SettledMatchesComponents is violated`. On a scratch copy, flip
  that constant into `LedgerSettlementFixed.cfg` to watch the fixed run fail,
  then revert.
- Real-code break: on a scratch edit, add the direct/close-SOL leg a second
  time in `settlementGroupRealizedUsd` (or drop the `settlementJobsFullyPriced`
  guard in the composition) and run
  `bun run test -- bench/program-autonomous-token.test.ts`; the settlement
  composition/actualization tests must fail. Revert and confirm they pass.
  The TLA model will not catch an engine-only edit by itself — the companion
  test is what makes the real code break visible, and a TLA pass means the
  model's own algebra is intact.

## Scope and limits

- **Modeled (TLA+)**: settlement lane over closed candidates with `closeSol`
  priced/unpriced, up to 2 jobs of kinds `posConfirmed`, `posZero`,
  `posUnconfirmed`, `zeroIntent`, fixed cents `Deposit=1988`, `Rent=300`,
  `RealLoss=100`, `CloseSolAmt=600`, `JobOutputAmt=500`, `CloseCostsAmt=40`;
  prior fees/rewards abstracted to 0; job execution costs cancelled
  algebraically; `MaxSettledCloses=2`. Rolling halt window/baseline over up to
  10 closes (`LedgerFixed`) or 3 (`LedgerSettlementFixed`). Note: with
  `CloseSolAmt=600 > Rent=300` the `gross < Rent` overhead-cover clause is not
  exercised by the current constants.
- **NOT modeled (real tests only)**: v39 `settlementDirectLegProceedsUsd`
  (native SOL delta incl. rent + stablecoin legs) and its v35 fallback; the
  exact `settlementGroupRealizedUsd`/`settlementDirectProceedsUsd`/
  `settlementJobsFullyPriced` code; AX-X settlement actualization
  (`planSettlementActualization`, residual-cost identity, negative-residual
  flag, `resolveFinalizeRealized`); `hasUnconfirmedSettlementSibling`
  (chunked sale-impact prefix remainder); the `hasMeasuredEntryOverhead` gate
  in `effectiveSettlementRealized`; SOL-denominated realized
  (`computeRealizedPnlSol`); job execution-cost gross-up/cancellation; DB
  persistence bounds. These are exercised by `bench/program-autonomous-token.test.ts`
  and `bench/pnl-accounting.test.ts`, not proved. **Second target worth
  formalizing:** extend `Ledger.tla` with the v39 direct-leg + actualization
  composition (fixed + buggy cfg), as suggested by the coverage gap above.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `native/tla/Ledger.tla` | settlement lane: `JobKinds`, `JobPriced`, `FullyPriced`, `ComponentSum`, `SettledRealized`, `CloseSettled`, `SettledMatchesComponents`; rolling halt: `WindowSeq`, `RollingHalted`, `HaltUpdate`, `HaltImpliesLoss`, `OverrideClearsHalt`, `PostOverrideRearm`, `LedgerMatchesTruePnl` |
| `native/tla/LedgerSettlementFixed.cfg`, `LedgerSettlementBuggy.cfg`, `LedgerFixed.cfg`, `LedgerBuggy.cfg`, `LedgerOverheadBuggy.cfg` | fixed and negative-control constant sets |
| `scripts/tla-verify.sh` | ledger fixed-pass and buggy-must-fail entries |
| `engine/autonomous-runtime.ts` | reviewed invariants target: `settlementGroupRealizedUsd`, `settlementDirectProceedsUsd`, `settlementJobsFullyPriced`, `effectiveSettlementRealized`, `finalizeOneSettlementGroup` (only the v35 composition algebra is modeled; see Scope and limits) |
| `engine/pnl.ts` | `computeNetRealizedPnlUsd` (ledger identity) |
| `bench/program-autonomous-token.test.ts`, `bench/pnl-accounting.test.ts` | real-code companion tests (not formal) |

Last confirmed in sync at commit: `82f04a9`.

Move that commit forward only after re-running the check **and** reading
`settlementGroupRealizedUsd` in `engine/autonomous-runtime.ts` and
`Ledger.tla`'s settlement lane to confirm the model still describes them.
If the settlement composition changed (for example v39 direct-leg or
actualization), extend the model and add the corresponding buggy control
first; do not claim coverage that is not in `Ledger.tla`.

For bringing this back in line after changes that did not recheck it, use the
`/maintain-formal-verification-skill` skill.
