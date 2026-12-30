---
name: verify-settlement-composition
description: Check the settlement proceeds composition and ledger accounting identities (direct/close-SOL leg added once, NULL unless every priced leg confirmed, rolling halt honesty, failed closed-ledger read creates no orphan job). Use when touching engine/autonomous/settlement-actualization.ts settlement finalization (settlementGroupRealizedUsd, settlementDirectProceedsUsd, finalizeOneSettlementGroup), engine/autonomous/settlement-execution.ts quote/chunk probes, engine/autonomous/orphan-settlement.ts sweepOrphanSettlements, engine/pnl.ts realized-PnL helpers, native/tla/Ledger.tla or Settlement*.tla, or the settlement configs under native/tla/.
---

# Verify settlement composition

## The promise

For a settled close, the ledger books either the full component sum —
direct/close-SOL leg added **once** plus confirmed job outputs, less deposit,
measured entry overhead and close costs — or NULL (`Unknown`). It never books
a partial-group figure and never double-counts the direct/close-SOL leg; entry
overhead is subtracted so rent refunds do not book as profit; the rolling
realized-PnL halt is recomputed over the last window of known post-baseline
closes and an override baseline clears it. A settlement group waits for every
unconfirmed sibling before finalizing, and the orphan-settlement sweep creates
no job when the closed-position ledger read fails (a readable empty/active
ledger still permits an eligible holding).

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
  total with v35 close-SOL fallback behind the overhead-cover gate
  (`DirectSources`, `DirectValue`, `CorePriced`, `OverheadCovered`,
  `ExpectedComposition`, `SettledCompositionMatches`, `OverheadCoverGate`;
  `EntryOverheadC = 700` exceeds both direct amounts 600/550, so the
  overhead branch bites in the fixed build), sibling-wait + confirmed-jobs
  finalization with `jobsConfirmed` as an existential input
  (`NoPrematureFinalization`, `FinalizeRequiresConfirmedJobs`),
  actualization plan gate/residual/negative flag
  (`ActualizationGateRespected`, `ActualizationResidualIdentity`,
  `NegativeResidualFlagged`), and dyadic sale-impact chunk
  conservation/⅛ progress (`ChunkConservation`, `ChunkDustFloorProgress`).
  `SettlementFixed.cfg` passes; negative controls
  `SettlementDoubleCountBuggy.cfg` (`SettledCompositionMatches`),
  `SettlementSiblingBuggy.cfg` (`NoPrematureFinalization`),
  `SettlementChunkBuggy.cfg` (`ChunkConservation`),
  `SettlementClaimBuggy.cfg` (`NoSubmitWithoutClaim`),
  `SettlementPauseBuggy.cfg` (`UnpersistedPauseStaysArmed`),
  `SettlementUnconfirmedJobBuggy.cfg` (`FinalizeRequiresConfirmedJobs`),
  `SettlementOverheadCoverBuggy.cfg` (`OverheadCoverGate`),
  `SettlementActualizationDriftBuggy.cfg` (`ActualizationResidualIdentity`),
  `SettlementActualizationGateBuggy.cfg` (`ActualizationGateRespected`), and
  `SettlementNegativeResidualBuggy.cfg` (`NegativeResidualFlagged`) fail
  exactly one each.
- `native/tla/SettlementPrefixProbe.tla` — the sale-impact PREFIX walk behind
  the settlement shortfall guard (`resolveSettlementSaleChunk` /
  `dyadicSaleProbe`): `FullQuote`, `ProbeWithin`, `ProbeBreachMore`,
  `ProbeBreachLast`, `ProbeFailMore`, `ProbeFailLast`, `Stutter`; invariants
  `TypeInvariant`, `ProbeBudget` (at most three extra quotes after the
  full-size attempt), `NeverStrands` (a quotable probe always produces a sale
  — the breaching ⅛ dust floor sells anyway), `PrefixIsProper` (a partial
  prefix is strictly smaller than the full amount), `FullSizeOnlyWhenWithin`,
  `NeverOverSells`. `SettlementPrefixProbeFixed.cfg` passes; negative controls
  `SettlementPrefixProbeStrandBuggy.cfg` (`StrandOnFloorBug`, fails exactly
  `NeverStrands`) and `SettlementPrefixProbeBudgetBuggy.cfg`
  (`ExtraProbeBug`, a fourth 1/16 probe, fails exactly `ProbeBudget`).
  `ProbeBudget` is stated against the fixed contract (`probesTried <= 3`), not
  against a budget derived from the defect constant — otherwise the control
  could never fail.
- `native/tla/SettlementLedger.tla` — orphan-settlement sweep's closed-ledger
  gate: `ReadEmpty`, `ReadActive`, `ReadFailure`, `Classify`, `Stutter`;
  invariants `TypeInvariant`, `NoJobOnUnreadableLedger`,
  `ReadableEmptyLedgerPermitsJobs`, `ReadableActiveLedgerPermitsJobs`.
  `SettlementLedgerFixed.cfg` (readable empty/active permitted, failed read
  defers) passes; `SettlementLedgerBuggy.cfg` (`UnreadableAllowsJobs = TRUE`)
  fails exactly `NoJobOnUnreadableLedger`.
- `native/tla/LedgerSettlementFixed.cfg` (must pass) and
  `native/tla/LedgerSettlementBuggy.cfg` (must fail
  `SettledMatchesComponents` via `DoubleCountCloseSol = TRUE`);
  `LedgerFixed.cfg`, `LedgerBuggy.cfg`, `LedgerOverheadBuggy.cfg` cover the
  rolling halt and entry-overhead identity.
- `scripts/tla-verify.sh` registers all Ledger, Settlement and
  SettlementLedger runs; `run_must_fail` requires exit 12 and exactly one
  invariant-violation line naming the expected invariant; the registry check
  fails if any `.cfg` under `native/tla/` is unregistered.
- Engine source the model mirrors (read alongside any change):
  `engine/autonomous/settlement-actualization.ts` `settlementGroupRealizedUsd`,
  `settlementDirectProceedsUsd`, `settlementJobsFullyPriced`,
  `effectiveSettlementRealized`, `planSettlementActualization`,
  `settlementActualizationResidualUsd`, `hasUnconfirmedSettlementSibling`,
  `finalizeOneSettlementGroup`; `engine/autonomous/settlement-execution.ts`
  `settlementQuoteShortfallPct`, `settlementProbeChunk`/`settlementProbeRemainder`;
  `engine/autonomous/orphan-settlement.ts` `sweepOrphanSettlements` and
  `loadPositionBackedMints` (closed-ledger read failure defers the sweep);
  `engine/pnl.ts` `computeNetRealizedPnlUsd`; `engine/db/settlements.ts`
  `finalizeSettlementGroup`.
- Lean twin for the prefix walk (`native/lean/PrismFormal/Kernels.lean`:
  `settlement_probe_divisors`, `settlement_probe_quote_budget`,
  `settlement_probe_chunks`, `resolve_probe_aux`; laws in `Laws.lean`:
  `probe_quote_budget_is_three`, `probe_attempts_within_budget`,
  `probe_attempts_after_full_quote`, `resolve_probe_none_iff`,
  `resolve_probe_never_strands`, `resolve_probe_within_cap_wins`,
  `resolve_probe_dust_floor_smallest_breaching`,
  `resolve_probe_carried_floor_survives_failure`; `dyadic_chunk` /
  `dyadic_remainder` / `probe_chunk_usable` parity in
  `bench/lean-parity.test.ts`).
- Real-code companion tests (not proof):
  `bench/program-autonomous-token.test.ts` (settlement composition, v39
  direct-leg, actualization, overhead gates, both-legs-or-NULL, orphan-sweep
  ledger-read failure), `bench/orphan-settlement-revival.test.ts` (real-SQLite
  orphan revival persistence + guarded terminal-only UPDATE + finalized-field
  reset + single/multi-job finalized-terminal recovery + duplicate-create
  handling), `bench/pnl-accounting.test.ts`, and
  `bench/ax-x-sale-impact-guard.test.ts`.

## Run the check

```bash
bun run verify:tla && bun run test -- bench/program-autonomous-token.test.ts bench/orphan-settlement-revival.test.ts bench/pnl-accounting.test.ts bench/ax-x-sale-impact-guard.test.ts
```

Pass: `LedgerFixed`, `LedgerSettlementFixed`, `SettlementFixed`,
`SettlementPrefixProbeFixed`, and `SettlementLedgerFixed` hold;
`SettlementPrefixProbeStrandBuggy` violates exactly `NeverStrands`,
`SettlementPrefixProbeBudgetBuggy` exactly `ProbeBudget`, `LedgerBuggy` violates exactly `HaltImpliesLoss`,
`LedgerOverheadBuggy` exactly `LedgerMatchesTruePnl`,
`LedgerSettlementBuggy` exactly `SettledMatchesComponents`,
`SettlementDoubleCountBuggy` exactly `SettledCompositionMatches`,
`SettlementSiblingBuggy` exactly `NoPrematureFinalization`,
`SettlementChunkBuggy` exactly `ChunkConservation`,
`SettlementLedgerBuggy` exactly `NoJobOnUnreadableLedger`, and each remaining
Settlement buggy config (claim, pause, unconfirmed-job, overhead-cover,
actualization drift/gate, negative-residual) exactly its named invariant; the
settlement/pnl/sale-impact companion tests pass.

Read every TLA+ result with everystate's native diagnostics (zero Java):
`node_modules/.bin/everystate -json -config native/tla/SettlementFixed.cfg native/tla/Settlement.tla`
(or the matching `Ledger*` / `SettlementLedger*` config) prints the
result/counterexample as one JSON object, and `-dump projected:VAR <out>`
writes the reachable state graph projected on a variable (for example
`settled`, `finalizations`, `actualized`, `chunks`, `jobs`) as JSON.

## If it fails

1. **Read the failing invariant and counterexample.** `SettledMatchesComponents`
   → the model's composition no longer adds the close-SOL leg once, changes
   the cost/overhead/cost-leg signs, or lets a partial group book. A halt
   invariant → `WindowSeq`/`RollingHalted`/`HaltUpdate`/`Override` drifted.
   `SettledCompositionMatches` → the Settlement v39/v35 direct-leg composition
   or both-legs-or-NULL rule drifted. `NoPrematureFinalization` → sibling-wait
   guard dropped. `ChunkConservation` / `ChunkDustFloorProgress` → dyadic
   chunk/remainder or ⅛ progress drifted. `NoJobOnUnreadableLedger` →
   `sweepOrphanSettlements` treats a failed closed-position ledger read as an
   empty ledger instead of deferring.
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
   with v35 fallback behind the overhead-cover gate, sibling-wait and
   confirmed-jobs finalization, the actualization plan gate (epsilon diff,
   measured overhead, withdrawn anchor) with residual identity and
   negative-residual flag, and dyadic chunk conservation/⅛ floor progress.
   `SettlementLedger.tla` covers the orphan-sweep closed-ledger gate. SOL
   denomination (`computeRealizedPnlSol`), the DB residual rewrite itself,
   DB persistence, and chunk probe selection remain outside the TLA models;
   they stay covered by the companion tests (see Scope and limits).

## Prove the check still works

- TLA negative controls: `LedgerSettlementBuggy.cfg` (already in the gate)
  sets `DoubleCountCloseSol = TRUE` and must exit 12 with exactly
  `Invariant SettledMatchesComponents is violated`. On a scratch copy, flip
  that constant into `LedgerSettlementFixed.cfg` to watch the fixed run fail,
  then revert. The Settlement controls work the same way per defect
  constant (`IgnoreOverheadCoverBug`, `FinalizeWithUnconfirmedJobs`,
  `ActualizationResidualDriftBug`, `ActualizationGateBug`,
  `SuppressNegativeResidualFlagBug`): flipping one into a scratch copy of
  `SettlementFixed.cfg` must fail the fixed run on exactly the invariant
  its buggy config names, then revert.
- Real-code break: on a scratch edit, add the direct/close-SOL leg a second
  time in `settlementGroupRealizedUsd` (or drop the `settlementJobsFullyPriced`
  guard in the composition) and run
  `bun run test -- bench/program-autonomous-token.test.ts`; the settlement
  composition/actualization tests must fail. Revert and confirm they pass.
  The TLA model will not catch an engine-only edit by itself — the companion
  test is what makes the real code break visible, and a TLA pass means the
  model's own algebra is intact.

## Scope and limits

- **Modeled (TLA+)**: `Ledger.tla` settlement lane over closed candidates
  with `closeSol` priced/unpriced, up to 2 jobs of kinds `posConfirmed`,
  `posZero`, `posUnconfirmed`, `zeroIntent`, fixed cents `Deposit=1988`,
  `Rent=300`, `RealLoss=100`, `CloseSolAmt=600`, `JobOutputAmt=500`,
  `CloseCostsAmt=40`; prior fees/rewards abstracted to 0; job execution
  costs cancelled algebraically; `MaxSettledCloses=2`. Rolling halt
  window/baseline over up to 10 closes (`LedgerFixed`) or 3
  (`LedgerSettlementFixed`). Note: in the Ledger lane with `CloseSolAmt=600
  > Rent=300` the `gross < Rent` overhead-cover clause is not exercised;
  the Settlement lane exercises it with `EntryOverheadC=700` above both
  direct amounts. `Settlement.tla` additionally models v39/v35 direct-leg
  selection, `jobsConfirmed`/sibling inputs to finalization, and the
  actualization plan inputs (bundled figures-present boolean, measured
  overhead, withdrawn anchor, epsilon diff pairs incl. diff = epsilon).
- **Modeled (TLA+, `SettlementLedger.tla`)**: orphan sweep reads the
  closed-position ledger (empty/active/unreadable) and creates a job only when
  readable; failed read defers; readable empty/active permits an eligible
  holding (`HoldingEligible=TRUE` in the configs).
- **NOT modeled (real tests only)**: the exact engine code paths
  (`settlementGroupRealizedUsd` / `settlementDirectProceedsUsd` /
  `settlementJobsFullyPriced`, `repriceDirectLegFromAtomics`); AX-X
  arbitration in `resolveFinalizeRealized`/`effectiveSettlementRealized`
  (fill vs booked choice, `hasMeasuredEntryOverhead` gate and
  unknown-overhead NULL — a stored 0 is legacy-unmeasured);
  `completeConfirmedJobs` money-field completeness and
  `settlementGroupReady`'s already-finalized / chunk-remainder conditions
  beyond the confirmed boolean; `hasUnconfirmedSettlementSibling`
  read-failure fail-open and chunk remainder persistence retry; the DB
  residual rewrite/persistence in `finalizeSettlementGroup`; SOL-denominated
  realized (`computeRealizedPnlSol`); job execution-cost gross-up/cancellation;
  DB persistence bounds; chunk probe selection (`isUsableProbeChunk`, quote
  failures, remainder-job persistence); orphan-sweep
  attribution/revival/position-backed/dust logic beyond the closed-ledger
  gate. These are exercised by `bench/program-autonomous-token.test.ts`,
  `bench/pnl-accounting.test.ts`, and `bench/ax-x-sale-impact-guard.test.ts`,
  not proved.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `native/tla/Ledger.tla` | settlement lane: `JobKinds`, `JobPriced`, `FullyPriced`, `ComponentSum`, `SettledRealized`, `CloseSettled`, `SettledMatchesComponents`; rolling halt: `WindowSeq`, `RollingHalted`, `HaltUpdate`, `HaltImpliesLoss`, `OverrideClearsHalt`, `PostOverrideRearm`, `LedgerMatchesTruePnl` |
| `native/tla/LedgerSettlementFixed.cfg`, `LedgerSettlementBuggy.cfg`, `LedgerFixed.cfg`, `LedgerBuggy.cfg`, `LedgerOverheadBuggy.cfg` | fixed and negative-control constant sets |
| `native/tla/SettlementPrefixProbe.tla`, `SettlementPrefixProbeFixed.cfg`, `SettlementPrefixProbeStrandBuggy.cfg`, `SettlementPrefixProbeBudgetBuggy.cfg` | three-quote prefix budget, never-strand dust floor, proper prefix, full-size-only-when-within-cap |
| `native/tla/Settlement.tla`, `SettlementFixed.cfg`, `SettlementDoubleCountBuggy.cfg`, `SettlementSiblingBuggy.cfg`, `SettlementChunkBuggy.cfg`, `SettlementClaimBuggy.cfg`, `SettlementPauseBuggy.cfg`, `SettlementUnconfirmedJobBuggy.cfg`, `SettlementOverheadCoverBuggy.cfg`, `SettlementActualizationDriftBuggy.cfg`, `SettlementActualizationGateBuggy.cfg`, `SettlementNegativeResidualBuggy.cfg` | v39/v35 + overhead-cover composition, sibling-wait + confirmed-jobs, claim-lease and pause-latch lanes, actualization gate/residual/negative-flag, dyadic chunk invariants and negative controls |
| `native/tla/SettlementLedger.tla`, `SettlementLedgerFixed.cfg`, `SettlementLedgerBuggy.cfg` | orphan-sweep closed-ledger gate (`ReadEmpty`, `ReadActive`, `ReadFailure`, `Classify`; invariants `NoJobOnUnreadableLedger`, `ReadableEmptyLedgerPermitsJobs`, `ReadableActiveLedgerPermitsJobs`) and negative control |
| `scripts/tla-verify.sh` | ledger/settlement/settlement-ledger fixed-pass and buggy-must-fail entries + .cfg registry completeness check |
| `engine/autonomous/settlement-actualization.ts` | reviewed invariants target: `settlementDirectProceedsUsd`, `settlementGroupRealizedUsd`, `settlementJobsFullyPriced`, `settlementGroupReady`/`completeConfirmedJobs`, `effectiveSettlementRealized`, `planSettlementActualization`, `settlementActualizationResidualUsd`, `hasUnconfirmedSettlementSibling`, `finalizeOneSettlementGroup` (v39/v35 + overhead composition, confirmed/sibling guards, actualization gate/residual/flag modeled; fill arbitration, SOL denomination, DB persistence are not). Refinalizes a group when a previously finalized sibling coexists with a newly confirmed job (revived terminal recovery; not modeled, covered by `bench/orphan-settlement-revival.test.ts`) |
| `engine/autonomous/settlement-execution.ts` | reviewed invariants target: `settlementQuoteShortfallPct`, `settlementProbeChunk`/`settlementProbeRemainder` (chunk conservation and dyadic probe floor modeled), `dyadicSaleProbe` (selection fold now Blood primary via `resolveDyadicSaleProbeKernel`; frozen replay `scripts/blood/oracle-replay-ops-market-guards.ts`); fallback-only bounded exit unwind (`resolveSettlementSaleChunkWithUnwind`, Issue #1232) retries quote resolution once under `EXIT_SETTLEMENT_MAX_IMPACT_BPS` (100–500, default 100 = off) only after every standard 100 bps full + dyadic attempt fails with `price_impact_exceeded` — probe divisors/selection fold and composition identities unchanged |
| `engine/autonomous/orphan-settlement.ts` | reviewed invariants target: `sweepOrphanSettlements`, `loadPositionBackedMints` (failed closed-ledger read defers the sweep; readable empty/active permits), `sweepOrphanSettlementPlans` (explicit create/revive plans; no attempts inference), `persistSweptSettlementJobs` (honors actual boolean write result; revived jobs use terminal-only guarded update), `reviveOrphanJob` (clears finalized_at/realized_pnl_usd) and `mergePersistedOrphanJobs` (id-dedup in-memory list) — revival persistence not modeled, covered by `bench/orphan-settlement-revival.test.ts` |
| `engine/db/settlements.ts` | `finalizeSettlementGroup` persistence and `reviveTerminalSettlementJob` terminal-only guarded revival (resets finalized_at, realized_pnl_usd, and claim lease; not modeled; revival covered by `bench/orphan-settlement-revival.test.ts`) |
| `engine/pnl.ts` | `computeNetRealizedPnlUsd` (ledger identity) |
| `bench/program-autonomous-token.test.ts`, `bench/orphan-settlement-revival.test.ts`, `bench/pnl-accounting.test.ts`, `bench/ax-x-sale-impact-guard.test.ts` | real-code companion tests (not formal) |
| `native/blood/ops_market_guard_kernels.blood`, `scripts/blood/gen-ops-market-guard-fixtures.ts`, `native/blood/fixtures/ops-market-guard-cases.json`, `scripts/blood/parity-ops-market-guards.ts` | Blood-primary (W9, wired Phase 4 batch 23): `resolve_probe_aux` vs the frozen replay selection fold (126 rows) and `settlement_retry_state` vs `retryableJob`/`isTransientSettlementError` (14 rows) in the `ops-market-guards` family + Lean law replays |

Last confirmed in sync at commit: `f65eac5` (Ledger/SettlementLedger lanes);

Blood W9 recheck (2026-12-25): the `ops-market-guards` family ports
`resolve_probe_aux` (126 rows) and `settlement_retry_state` (14 rows);
`verify:blood` was green across all twenty-one kernel families and seven
frames, and `blood test` passed 188 tests. `Ledger/Settlement` TLA and Lean
sources were unchanged by W9; only the pure probe-selection fold was extracted
for the Blood oracle without changing production behavior.
Bounded exit unwind recheck (2026-12-30, Issue #1232): `settlement-execution.ts`
adds the fallback-only `EXIT_SETTLEMENT_MAX_IMPACT_BPS` unwind retry and
`settlement-retry.ts` classifies `price_impact_exceeded` transient within job
expiry; `settlement_probe_divisors` / Blood `resolve_probe_aux` and the
composition/accounting models are unchanged. Re-ran `verify:tla` (176 configs),
`verify:lean`, the settlement companion suites, `bench/exit-settlement-impact-unwind.test.ts`
and both settlement tear models — all green.
the Settlement.tla strengthening (confirmed-jobs input, overhead-cover gate,
actualization plan gate/residual/flag) was rechecked against current main on
the rebase (targeted everystate: fixed holds, each buggy control violates
exactly its named invariant).

Move that commit forward only after re-running the check **and** reading
`settlementGroupRealizedUsd` in `engine/autonomous/settlement-actualization.ts`,
`sweepOrphanSettlements` in `engine/autonomous/orphan-settlement.ts`,
`Ledger.tla`'s settlement lane, `Settlement.tla`, and `SettlementLedger.tla` to
confirm the models still describe them.
If the settlement composition changed, extend the model and add the
corresponding buggy control first; do not claim coverage that is not in the
models.

For bringing this back in line after changes that did not recheck it, use the
`/maintain-formal-verification-skill` skill.
