---
name: verify-settlement-composition
description: Check the settlement proceeds composition and ledger accounting identities (close-SOL leg added once, NULL unless every priced leg confirmed, rolling halt honesty). Use when touching engine/autonomous/settlement-actualization.ts settlement finalization (settlementGroupRealizedUsd, settlementDirectProceedsUsd, finalizeOneSettlementGroup), engine/autonomous/settlement-execution.ts quote/chunk probes, engine/pnl.ts realized-PnL helpers, native/tla/Ledger.tla, or the settlement configs under native/tla/.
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
- `native/tla/Settlement.tla` — extended settlement model: v39 direct-leg
  total with v35 close-SOL fallback (`DirectSources`, `DirectValue`,
  `ExpectedComposition`, `SettledCompositionMatches`), sibling-wait
  finalization (`NoPrematureFinalization`, `FinalizeRequiresConfirmedJobs`),
  actualization residual identity (`ActualizationResidualIdentity`), and
  dyadic sale-impact chunk conservation/⅛ progress (`ChunkConservation`,
  `ChunkDustFloorProgress`). `SettlementFixed.cfg` passes; negative controls
  `SettlementDoubleCountBuggy.cfg` (`SettledCompositionMatches`),
  `SettlementSiblingBuggy.cfg` (`NoPrematureFinalization`), and
  `SettlementChunkBuggy.cfg` (`ChunkConservation`) fail exactly one each.
- `native/tla/LedgerSettlementFixed.cfg` (must pass) and
  `native/tla/LedgerSettlementBuggy.cfg` (must fail
  `SettledMatchesComponents` via `DoubleCountCloseSol = TRUE`);
  `LedgerFixed.cfg`, `LedgerBuggy.cfg`, `LedgerOverheadBuggy.cfg` cover the
  rolling halt and entry-overhead identity.
- `scripts/tla-verify.sh` registers all Ledger and Settlement runs;
  `run_must_fail` requires exit 12 and exactly one invariant-violation line
  naming the expected invariant; the registry check fails if any `.cfg` under
  `native/tla/` is unregistered.
- Engine source the model mirrors (read alongside any change):
  `engine/autonomous/settlement-actualization.ts` `settlementGroupRealizedUsd`,
  `settlementDirectProceedsUsd`, `settlementJobsFullyPriced`,
  `effectiveSettlementRealized`, `planSettlementActualization`,
  `settlementActualizationResidualUsd`, `hasUnconfirmedSettlementSibling`,
  `finalizeOneSettlementGroup`; `engine/autonomous/settlement-execution.ts`
  `settlementQuoteShortfallPct`, `settlementProbeChunk`/`settlementProbeRemainder`;
  `engine/pnl.ts` `computeNetRealizedPnlUsd`; `engine/db-service.ts`
  `finalizeSettlementGroup`.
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

Read every TLA+ result with everystate's native diagnostics (zero Java):
`node_modules/.bin/everystate -json -config native/tla/SettlementFixed.cfg native/tla/Settlement.tla`
(or the matching `Ledger*` config) prints the result/counterexample as one JSON
object, and `-dump projected:VAR <out>` writes the reachable state graph
projected on a variable (for example `settled`, `finalizations`, `actualized`,
`chunks`) as JSON.

## If it fails

1. **Read the failing invariant and counterexample.** `SettledMatchesComponents`
   → the model's composition no longer adds the close-SOL leg once, changes
   the cost/overhead/cost-leg signs, or lets a partial group book. A halt
   invariant → `WindowSeq`/`RollingHalted`/`HaltUpdate`/`Override` drifted.
2. **Confirm against the engine, not only the model.** Compare the failing
   transition with `settlementGroupRealizedUsd` in
   `engine/autonomous/settlement-actualization.ts` and the identity in
   `engine/pnl.ts`. If the engine changed, update the model's algebra *before*
   changing tests; the negative control must keep failing on the defect it
   names.
3. **Real bug = restore the engine fix.** Never weaken an invariant or
   delete a negative control to get green. If a new settlement feature is
   intended, extend the model and add fixed + buggy configs for it (and keep
   prior controls passing).
4. **Extended coverage:** `Settlement.tla` covers the v39 direct-leg column
   with v35 fallback, actualization residual identity, sibling-wait
   finalization, and dyadic chunk conservation/⅛ floor progress. SOL
   denomination (`computeRealizedPnlSol`) and DB persistence remain outside
   the TLA model; they stay covered by the companion tests.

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
| `native/tla/Settlement.tla`, `SettlementFixed.cfg`, `SettlementDoubleCountBuggy.cfg`, `SettlementSiblingBuggy.cfg`, `SettlementChunkBuggy.cfg` | v39/v35 direct-leg composition, sibling-wait, actualization residual, dyadic chunk invariants and negative controls |
| `scripts/tla-verify.sh` | ledger/settlement fixed-pass and buggy-must-fail entries + .cfg registry completeness check |
| `engine/autonomous/settlement-actualization.ts` | reviewed invariants target: `settlementDirectProceedsUsd`, `settlementGroupRealizedUsd`, `settlementJobsFullyPriced`, `effectiveSettlementRealized`, `planSettlementActualization`, `settlementActualizationResidualUsd`, `hasUnconfirmedSettlementSibling`, `finalizeOneSettlementGroup` (v39/v35 composition, residual, sibling/wait modeled; SOL denomination/DB persistence are not) |
| `engine/autonomous/settlement-execution.ts` | reviewed invariants target: `settlementQuoteShortfallPct`, `settlementProbeChunk`/`settlementProbeRemainder` (chunk conservation and dyadic probe floor modeled) |
| `engine/pnl.ts` | `computeNetRealizedPnlUsd` (ledger identity) |
| `bench/program-autonomous-token.test.ts`, `bench/pnl-accounting.test.ts`, `bench/ax-x-sale-impact-guard.test.ts` | real-code companion tests (not formal) |

Last confirmed in sync at commit: `085e9e8`.

Move that commit forward only after re-running the check **and** reading
`settlementGroupRealizedUsd` in `engine/autonomous/settlement-actualization.ts`,
`Ledger.tla`'s settlement lane, and `Settlement.tla` to confirm the models
still describe them.
If the settlement composition changed, extend the model and add the
corresponding buggy control first; do not claim coverage that is not in the
models.

For bringing this back in line after changes that did not recheck it, use the
`/maintain-formal-verification-skill` skill.
