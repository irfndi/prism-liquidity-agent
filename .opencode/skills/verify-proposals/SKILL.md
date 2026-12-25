---
name: verify-proposals
description: Check the external-harness proposal queue (pending -> approved/rejected, stale expiry, approve refuses stale, replace pending never approved, queue full, EXIT never downgraded, non-ENTER never promoted to ENTER, autonomous never applies, dispatched proposals consumed at most once with a fail-closed consumed marker) with native everystate TLA+ fixed/buggy configs and the real CLI/DB tests. Use when touching engine/db/proposals.ts insertProposal/setProposalStatus/pruneProposals, cli/proposals.ts, engine/proposal-schema.ts isProposalStale, engine/risk-service.ts evaluateAgentProposal structural gates, engine/cycle/proposal-dispatch.ts or live-decision-risk.ts proposal application/consumption, engine/execution-helpers.ts proposalConsumedState, engine/proposal-consumed.ts, or native/tla/Proposals* / ProposalConsumption*.
---

# Verify proposal queue + apply validation

## The promise

The DB-backed proposal queue (`cli/proposals.ts`, `engine/proposal-schema.ts`,
`engine/risk-service.ts`, `engine/db/proposals.ts`,
`engine/cycle/proposal-dispatch.ts`, `engine/cycle/live-decision-risk.ts`,
`engine/execution-helpers.ts`, `engine/proposal-consumed.ts`):

- transitions are `pending -> approved` (approve) or `pending -> rejected`
  (reject); stale pending rows are deleted by prune and stale approved rows
  become rejected;
- `prism approve` refuses a stale proposal (`isProposalStale`), returning
  `stale` without changing status;
- approve and reject are bound to the REVIEWED row instance
  (`approveProposalIfFresh` / `rejectProposalIfReviewed` bind
  `proposed_at`/`expires_at` in the UPDATE): a row deleted and recreated
  under the same id can be neither approved nor rejected from a stale
  review, and a lost race re-reads the row (`not_found` / `not_pending` /
  reject-only `superseded`);
- re-proposing the same pool replaces pending rows only; an active approved row
  blocks the insert (`approved_exists`) and is never silently cancelled or
  replaced by a proposer; the queue capacity is enforced on active non-stale
  rows (`queue_full`);
- `evaluateAgentProposal` structural gates reject a safety EXIT downgrade
  (`originalAction === "EXIT" && action !== "EXIT"`) and a non-ENTER -> ENTER
  promotion (`originalAction !== undefined && originalAction !== "ENTER" &&
  action === "ENTER"`);
- `AGENT_PROPOSAL_MODE=autonomous` stores proposals but never applies them;
  only supervised mode applies a human-approved, non-stale proposal;
- a dispatched proposal is consumed at most once: its row is deleted or
  rejected, or (when both writes fail) carries a durable consumed marker; a
  failed marker read is UNKNOWN and skips dispatch fail-closed; an unresolved
  (`pendingVerification`) dispatch is consumed before any later attempt, and
  retiring a consumed approved row keeps the marker (`ProposalConsumption.tla`).
  When the delete, reject and consumed-marker writes all fail, finalization
  fails closed and the proposal is blocked from re-dispatch until a
  resolver-side consumption retry succeeds (no second ENTER/REBALANCE
  execution while unresolved).

If this breaks, an LLM/harness loop can self-approve stale proposals, cancel a
human approval, overflow the queue, downgrade a capital-protection EXIT,
promote a HOLD to ENTER, execute proposals in autonomous mode, or replay an
already-dispatched proposal (duplicate live ENTER).

## Where the property lives

- `native/tla/Proposals.tla` — temporal model: `ProposeFresh`,
  `ReplacePending`, `ReplaceApprovedBug`, `ProposeQueueFullBug`,
  `ApproveFresh`, `ApproveStaleBug`, `Reject`, `PruneProposals`,
  `ApplyRejectInvalid`, `ApplyDowngradeBug`, `ApplyPromotionBug`,
  `ApplyAutonomousBug`, `Tick`; invariants `TypeInvariant`,
  `StaleProposalNeverApproved`, `ApprovedProposalNeverReplaced`,
  `QueueFullRejectsInsert`, `ExitNeverDowngraded`, `NonEnterNeverPromoted`,
  `AutonomousNeverApplies`.
- Configs under `native/tla/`:
  - `ProposalsFixed.cfg` (must pass);
  - negative controls (must fail exactly one invariant):
    `ProposalsStaleApproveBuggy.cfg` (`StaleProposalNeverApproved`),
    `ProposalsReplaceApprovedBuggy.cfg` (`ApprovedProposalNeverReplaced`),
    `ProposalsQueueFullBuggy.cfg` (`QueueFullRejectsInsert`),
    `ProposalsExitDowngradeBuggy.cfg` (`ExitNeverDowngraded`),
    `ProposalsNonEnterPromotionBuggy.cfg` (`NonEnterNeverPromoted`),
    `ProposalsAutonomousApplyBuggy.cfg` (`AutonomousNeverApplies`).
- `native/tla/ProposalConsumption.tla` — proposal-consumption protocol:
  `Approve`, `Dispatch(read)`, `FinalizeHold`, `FinalizeHoldLostMarker`,
  `RetryBlockedConsumption`, `FinalizeClean`, `RetireConsumed`; invariants
  `TypeInvariant`, `AtMostOnceExecution`, `ConsumedMarkerDurable`. The fixed
  config enables marker-write failure (`MarkerWriteCanFail = TRUE`): the
  finalizer blocks re-dispatch until consumption retries durably, so
  at-most-once holds unconditionally. Configs: `ProposalConsumptionFixed.cfg`
  (must pass); negative controls `ProposalConsumptionUnknownBuggy.cfg` and
  `ProposalConsumptionMarkerWriteBuggy.cfg` (both must fail exactly
  `AtMostOnceExecution`).
- `scripts/tla-verify.sh` registers the `Proposals` and `ProposalConsumption`
  models and all ten configs (`ProposalsFixed` + six controls +
  `ProposalConsumptionFixed` + two controls); the registry check fails on any
  unregistered `.cfg` under `native/tla/`.
- Engine source the model mirrors (read alongside any change):
  `engine/db/proposals.ts` `insertProposal`, `setProposalStatus`,
  `approveProposalIfFresh`, `rejectProposalIfReviewed` (timestamp-bound:
  a row recreated under the same id can be neither approved nor rejected
  from a stale review), `pruneProposals`, `countActiveProposals`,
  `retireConsumedProposals`; `cli/proposals.ts` `proposeCommand` /
  `approveOrRejectCommand` / `transitionProposal`; `engine/proposal-schema.ts`
  `isProposalStale`; `engine/risk-service.ts` `evaluateAgentProposal` and
  `checkProposalStructuralGates`; `engine/cycle/proposal-dispatch.ts`
  `shouldHoldForSupervisedApproval`, `finalizeAppliedProposal`;
  `engine/cycle/live-decision-risk.ts` `resolveQueuedProposal` /
  `applyDecisionProposal`; supervised overlay;
  `engine/cycle/live-pool-screening.ts` `findPendingProposal`;
  `engine/execution-helpers.ts` `proposalConsumedState`,
  `markProposalConsumed`; `engine/proposal-consumed.ts` metadata key.
- Complementary real-code tests: `bench/cli-proposals.test.ts`,
  `bench/cli-mcp.test.ts`, `bench/proposals-db.test.ts`,
  `bench/risk-service.test.ts` (structural gates and proposal validation),
  `bench/program.test.ts` (proposal hold/validation, consumption marker and
  pending-verification hold), `bench/multi-position.test.ts` (ENTER proposal
  cap), `bench/proposal-queue-races.tear.ts` (queue race model),
  `bench/v08-enter-unresolved.test.ts` (submitted-unresolved pending
  verification).

## Tool and why

TLA+ checked by the native **everystate** model checker (single Rust binary
from the lockfile-pinned dev dependency; **zero Java**, no TLC/JDK/mutable
jar). Queue transitions, stale clocks, replace/capacity races, and
mode/apply gating are event-order state-machine properties; bounded TLA+
exploration proves every ordering in scope. Pure `isProposalStale` and
`shouldHoldForSupervisedApproval` parity is also covered in
`bench/lean-parity.test.ts` (`supervisedHold` kernel) and on the Blood three-way
leg in `native/blood/policy_guard_kernels.blood`
(`should_hold_for_supervised_approval`; 16 `supervised_hold` rows in the
`policy-guards` family via `scripts/blood/parity-policy-guards.ts`, Lean laws
replayed in `native/blood/kernel_tests.blood`).

## Run the check

```bash
bun run verify:tla
```

Pass:

- `ProposalsFixed` and `ProposalConsumptionFixed` (with
  `MarkerWriteCanFail = TRUE`) report `ok: … holds`;
- each of the six `Proposals` and two `ProposalConsumption` negative controls
  exits 12 and violates **exactly** its named invariant;
- the script reports the complete `.cfg` registry (all configs executed, 0
  Java at the time of writing) and all other TLA+ models still pass.

Diagnose with native everystate output (no Java):

```bash
node_modules/.bin/everystate -json -config native/tla/ProposalsFixed.cfg native/tla/Proposals.tla
node_modules/.bin/everystate -json -config native/tla/ProposalsFixed.cfg native/tla/Proposals.tla -dump projected:slotStatus /tmp/proposals-status
```

`-json` prints one JSON result/counterexample; `-dump projected:VAR FILE`
writes the reachable state graph merged on `VAR` as JSON.

## If it fails

1. **Read the failing invariant/test name.**
   - `StaleProposalNeverApproved` → approve stopped enforcing
     `isProposalStale` / the `approveProposalIfFresh` freshness predicates (or
     the TLA `AllowStaleApprove` path leaked into fixed).
   - `ApprovedProposalNeverReplaced` → `insertProposal` stopped returning
     `approved_exists` before deleting/replacing same-pool rows.
   - `QueueFullRejectsInsert` → `countActiveProposals` / `queue_full` guard
     drifted (stale rows must not count against capacity).
   - `ExitNeverDowngraded` → `checkProposalStructuralGates` lost the
     `originalAction === "EXIT" && action !== "EXIT"` reject.
   - `NonEnterNeverPromoted` → structural gate lost the non-ENTER -> ENTER
     reject.
   - `AutonomousNeverApplies` → proposal application no longer requires
     `agentProposalMode === "supervised"` / approved proposal.
   - `AtMostOnceExecution` → `proposalConsumedState` treats a failed marker
     read as `not_consumed`, or `finalizeAppliedProposal` stops consuming an
     unresolved (`pendingVerification`) dispatch / writing the durable marker,
     or `resolveQueuedProposal` no longer skips consumed/unknown rows; or a
     lost marker write no longer blocks re-dispatch (finalizer back to
     log-and-return-normally). Restore the fail-closed block in
     `finalizeAppliedProposalOrBlock` + resolver retry.
   - `ConsumedMarkerDurable` → a consumed marker was cleared or retired with
     the row.
   - A buggy config passing (exit 0) → the model stopped detecting its defect;
     fix the model/config before trusting green.
2. **Confirm against real code**, not only the model. Check
   `Proposals.tla` still matches `insertProposal`, `approve`/`reject`
   (`approveProposalIfFresh`), `pruneProposals`, and
   `checkProposalStructuralGates`, and that `ProposalConsumption.tla` still
   matches `proposalConsumedState`, `finalizeAppliedProposal`, and
   `retireConsumedProposals`. If behavior changed on purpose, update model +
   fixed/buggy configs + registrations together with the code and state the
   new promise here.
3. **Real bug = restore the guard.** Never weaken an invariant, delete a
   negative control, or skip the registry check.

## Prove the check still works

The negative controls run on every `verify:tla`. On a scratch edit:

1. Remove the freshness predicate from `approveProposalIfFresh`
   (`engine/db/proposals.ts`) or bypass it in `transitionProposal`
   (`cli/proposals.ts`) → `bench/proposals-db.test.ts` / CLI stale-approve
   tests fail; `ProposalsStaleApproveBuggy` demonstrates the TLA invariant.
2. Remove the `approved_exists` branch in `insertProposal`
   (`engine/db/proposals.ts`) → CLI/DB proposal tests fail; the
   `ProposalsReplaceApprovedBuggy` model class shows the defect class.
3. Make `proposalConsumedState` treat a metadata read failure as
   `not_consumed` → `bench/program.test.ts` unknown-marker test fails;
   `ProposalConsumptionUnknownBuggy` demonstrates the TLA invariant.
4. Revert and re-run the command above.

## Scope and limits

- **Modeled (TLA+)**: 2 proposal slots, 2 pools, actions
  {ENTER, REBALANCE, EXIT, HOLD}, originals {NONE, ENTER, EXIT, HOLD},
  max queue size 1, TTL/staleness 1 clock tick, bounded clock 2 cycles,
  modes {autonomous, supervised}. `WriteSlot`/`ClearSlot` reuse an abstract
  capacity slot for rejected/expired rows (DB rows are retained in reality);
  this models active-capacity semantics, not SQL row retention.
- **Modeled separately (TLA+, `ProposalConsumption.tla`)**: one proposal id
  dispatched at most once across approve/dispatch/finalize/retire transitions;
  failed marker read is unknown and fail-closed; unresolved
  `pendingVerification` finalization writes the marker; retirement keeps the
  marker; when the marker write fails the finalizer blocks re-dispatch until
  a resolver-side consumption retry succeeds (`MarkerWriteCanFail = TRUE` in
  the fixed config). Limitation: no process-restart transition — the runtime
  block is in-process, so a restart while all writes keep failing relies on
  the marker read failing closed / stale expiry, not on the blocked set.
- **Not modeled**: CLI JSON envelopes/exit codes, idempotent `proposalId`
  retry concurrency beyond the ON CONFLICT semantics, confidence floor/sizing/
  range/targeting validation gates 5–8, DB transactions/SQLite races (covered
  by `bench/proposals-db.test.ts`, `bench/proposal-queue-races.tear.ts`,
  `bench/cli-proposals.test.ts`, `bench/cli-mcp.test.ts`, and
  `bench/program.test.ts`).
- **Not covered**: HTTP status API proposal listing filters, queue prune
  retention across process restarts, and the historical provenance fields
  (`originalAction`/`originalConfidence` preservation in execution) beyond the
  structural-gate abstraction.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `native/tla/Proposals.tla` | `ProposeFresh`, `ReplacePending`, `ReplaceApprovedBug`, `ProposeQueueFullBug`, `ApproveFresh`, `ApproveStaleBug`, `Reject`, `PruneProposals`, `ApplyRejectInvalid`, `ApplyDowngradeBug`, `ApplyPromotionBug`, `ApplyAutonomousBug`, `Tick`; invariants `StaleProposalNeverApproved`, `ApprovedProposalNeverReplaced`, `QueueFullRejectsInsert`, `ExitNeverDowngraded`, `NonEnterNeverPromoted`, `AutonomousNeverApplies`, `TypeInvariant` |
| `native/tla/Proposals*.cfg` | fixed + six negative-control constant sets |
| `native/tla/ProposalConsumption.tla`, `ProposalConsumptionFixed.cfg`, `ProposalConsumptionUnknownBuggy.cfg`, `ProposalConsumptionMarkerWriteBuggy.cfg` | consumption protocol: `Approve`, `Dispatch(read)`, `FinalizeHold`, `FinalizeHoldLostMarker`, `FinalizeClean`, `RetireConsumed`; invariants `AtMostOnceExecution`, `ConsumedMarkerDurable`, `TypeInvariant`; fixed + two negative controls |
| `scripts/tla-verify.sh` | registration, `run_must_pass`/`run_must_fail`, `.cfg` registry completeness check for both proposal models |
| `engine/db/proposals.ts` | reviewed target: `insertProposal`, `setProposalStatus`, `approveProposalIfFresh`, `rejectProposalIfReviewed`, `pruneProposals`, `countActiveProposals`, `retireConsumedProposals` |
| `cli/proposals.ts` | reviewed target: `proposeCommand`, `approveOrRejectCommand`, `transitionProposal` |
| `engine/proposal-schema.ts` | `isProposalStale` |
| `engine/risk-service.ts` | `evaluateAgentProposal`, `checkProposalStructuralGates` |
| `engine/cycle/proposal-dispatch.ts`, `engine/cycle/live-decision-risk.ts`, `engine/cycle/live-pool-screening.ts` | `shouldHoldForSupervisedApproval`, `finalizeAppliedProposal`, `finalizeAppliedProposalOrBlock`, `retryBlockedProposalConsumption`, `unconsumedBlockedProposalSet`, `resolveQueuedProposal`, `applyDecisionProposal`, `findPendingProposal`, supervised overlay, resolver blocked-retry |
| `native/blood/policy_guard_kernels.blood`, `scripts/blood/gen-policy-guard-fixtures.ts`, `scripts/blood/parity-policy-guards.ts` | Blood twin: `supervisedHold` vs `shouldHoldForSupervisedApproval` (16 `supervised_hold` rows in the `policy-guards` family) + Lean `supervised_hold_*` law replay |
| `engine/execution-helpers.ts`, `engine/proposal-consumed.ts` | `proposalConsumedState` (3-valued), `markProposalConsumed`, consumed metadata key |
| `native/tla/ProposalConsumption.tla` | `Approve`, `Dispatch(read)`, `FinalizeHold`, `FinalizeHoldLostMarker`, `RetryBlockedConsumption`, `FinalizeClean`, `RetireConsumed`; invariants `AtMostOnceExecution`, `ConsumedMarkerDurable`, `TypeInvariant` |
| `native/tla/ProposalConsumption*.cfg` | fixed (marker-write failure enabled with `MarkerWriteCanFail = TRUE`, must pass) + unknown-replay and ignored-marker-failure negative controls (must fail `AtMostOnceExecution`) |
| `bench/cli-proposals.test.ts`, `bench/cli-mcp.test.ts`, `bench/proposals-db.test.ts`, `bench/risk-service.test.ts`, `bench/program.test.ts`, `bench/multi-position.test.ts`, `bench/proposal-queue-races.tear.ts`, `bench/v08-enter-unresolved.test.ts` | real-code companion tests (not formal); `bench/program.test.ts` also carries the marker-write-failure journeys (fail-closed effect, blocked set, clean retry, injected + real DB) |

Last confirmed in sync at commit: `f65eac5` for the `Proposals.tla` model;
the `ProposalConsumption.tla` fail-closed rows were rechecked on the
consumed-marker fail-closed change (targeted everystate: fixed passes with
`MarkerWriteCanFail = TRUE`, both buggy controls violate exactly
`AtMostOnceExecution`; targeted vitest in `bench/program.test.ts` /
`bench/proposals-db.test.ts` / `bench/cli-proposals.test.ts`).

Blood W8 recheck (2026-12-25): the `policy-guards` family ports
`should_hold_for_supervised_approval` (16 `supervised_hold` rows);
`verify:blood` was green across all nineteen kernel families and seven frames,
and `blood test` passed 163 tests. Lean/TLA sources unchanged.

Move that commit forward only after re-running `bun run verify:tla` and reading
`Proposals.tla` and `ProposalConsumption.tla` against the cited queue,
consume/marker and validator code to confirm the models still describe them.
If a queue transition, capacity rule, structural gate, proposal mode, or
consumption/marker rule changes, update the model and add/keep the matching
negative control first.

For bringing this back in line after changes that did not recheck it, use the
user-level `/maintain-formal-verification-skill` skill.
