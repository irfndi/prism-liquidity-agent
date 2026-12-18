---
name: verify-proposals
description: Check the external-harness proposal queue (pending -> approved/rejected, stale expiry, approve refuses stale, replace pending never approved, queue full, EXIT never downgraded, non-ENTER never promoted to ENTER, autonomous never applies) with native everystate TLA+ fixed/buggy configs and the real CLI/DB tests. Use when touching engine/db-service.ts insertProposal/setProposalStatus/pruneProposals, cli/proposals.ts, engine/proposal-schema.ts isProposalStale, engine/risk-service.ts evaluateAgentProposal structural gates, engine/program.ts proposal application, or native/tla/Proposals*.
---

# Verify proposal queue + apply validation

## The promise

The DB-backed proposal queue (`cli/proposals.ts`, `engine/proposal-schema.ts`,
`engine/risk-service.ts`, `engine/program.ts`, `engine/db-service.ts`):

- transitions are `pending -> approved` (approve) or `pending -> rejected`
  (reject); stale pending rows are deleted by prune and stale approved rows
  become rejected;
- `prism approve` refuses a stale proposal (`isProposalStale`), returning
  `stale` without changing status;
- re-proposing the same pool replaces pending rows only; an active approved row
  blocks the insert (`approved_exists`) and is never silently cancelled or
  replaced by a proposer; the queue capacity is enforced on active non-stale
  rows (`queue_full`);
- `evaluateAgentProposal` structural gates reject a safety EXIT downgrade
  (`originalAction === "EXIT" && action !== "EXIT"`) and a non-ENTER -> ENTER
  promotion (`originalAction !== undefined && originalAction !== "ENTER" &&
  action === "ENTER"`);
- `AGENT_PROPOSAL_MODE=autonomous` stores proposals but never applies them;
  only supervised mode applies a human-approved, non-stale proposal.

If this breaks, an LLM/harness loop can self-approve stale proposals, cancel a
human approval, overflow the queue, downgrade a capital-protection EXIT,
promote a HOLD to ENTER, or execute proposals in autonomous mode.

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
- `scripts/tla-verify.sh` registers the model and all seven configs; the
  registry check fails on any unregistered `.cfg` under `native/tla/`.
- Engine source the model mirrors (read alongside any change):
  `engine/db-service.ts` `insertProposal`, `setProposalStatus`,
  `pruneProposals`, `countActiveProposals`; `cli/proposals.ts` `proposeCommand`
  / `approveOrRejectCommand`; `engine/proposal-schema.ts` `isProposalStale`;
  `engine/risk-service.ts` `evaluateAgentProposal` and
  `checkProposalStructuralGates`; `engine/program.ts`
  `shouldHoldForSupervisedApproval`, `AGENT_PROPOSAL_MODE` application paths.
- Complementary real-code tests: `bench/cli-proposals.test.ts`,
  `bench/cli-mcp.test.ts`, `bench/program.test.ts` (proposal hold/validation),
  `bench/multi-position.test.ts` (ENTER proposal cap).

## Tool and why

TLA+ checked by the native **everystate** model checker (single Rust binary
from the lockfile-pinned dev dependency; **zero Java**, no TLC/JDK/mutable
jar). Queue transitions, stale clocks, replace/capacity races, and
mode/apply gating are event-order state-machine properties; bounded TLA+
exploration proves every ordering in scope. Pure `isProposalStale` and
`shouldHoldForSupervisedApproval` parity is also covered in
`bench/lean-parity.test.ts` (`supervisedHold` kernel).

## Run the check

```bash
bun run verify:tla
```

Pass:

- `ProposalsFixed` reports `ok: … holds`;
- each of the six negative controls exits 12 and violates **exactly** its named
  invariant;
- the script reports the complete `.cfg` registry (`69 configs executed, 0
  Java` at the time of writing) and all other TLA+ models still pass.

Diagnose with native everystate output (no Java):

```bash
node_modules/.bin/everystate -json -config native/tla/ProposalsFixed.cfg native/tla/Proposals.tla
node_modules/.bin/everystate -json -config native/tla/ProposalsFixed.cfg native/tla/Proposals.tla -dump projected:slotStatus /tmp/proposals-status
```

`-json` prints one JSON result/counterexample; `-dump projected:VAR FILE`
writes the reachable state graph merged on `VAR` as JSON.

## If it fails

1. **Read the failing invariant/test name.**
   - `StaleProposalNeverApproved` → approve stopped calling/checking
     `isProposalStale` (or the TLA `AllowStaleApprove` path leaked into fixed).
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
   - A buggy config passing (exit 0) → the model stopped detecting its defect;
     fix the model/config before trusting green.
2. **Confirm against real code**, not only the model. Check
   `Proposals.tla` still matches `insertProposal`, `approve`/`reject`,
   `pruneProposals`, and `checkProposalStructuralGates`. If behavior changed on
   purpose, update model + fixed/buggy configs + registrations together with
   the code and state the new promise here.
3. **Real bug = restore the guard.** Never weaken an invariant, delete a
   negative control, or skip the registry check.

## Prove the check still works

The negative controls run on every `verify:tla`. On a scratch edit:

1. Remove the stale check from `approveOrRejectCommand` in
   `cli/proposals.ts` → `bench/cli-proposals.test.ts` stale-approve journey
   fails; `ProposalsStaleApproveBuggy` demonstrates the TLA invariant.
2. Remove the `approved_exists` branch in `insertProposal`
   (`engine/db-service.ts`) → CLI proposal tests fail; the
   `ProposalsReplaceApprovedBuggy` model class shows the defect class.
3. Revert and re-run the command above.

## Scope and limits

- **Modeled (TLA+)**: 2 proposal slots, 2 pools, actions
  {ENTER, REBALANCE, EXIT, HOLD}, originals {NONE, ENTER, EXIT, HOLD},
  max queue size 1, TTL/staleness 1 clock tick, bounded clock 2 cycles,
  modes {autonomous, supervised}. `WriteSlot`/`ClearSlot` reuse an abstract
  capacity slot for rejected/expired rows (DB rows are retained in reality);
  this models active-capacity semantics, not SQL row retention.
- **Not modeled**: CLI JSON envelopes/exit codes, idempotent `proposalId`
  retry concurrency beyond the ON CONFLICT semantics, confidence floor/sizing/
  range/targeting validation gates 5–8, DB transactions/SQLite races, and
  proposal consumption after a successful execution. Those are covered by
  `bench/cli-proposals.test.ts`, `bench/cli-mcp.test.ts`, and
  `bench/program.test.ts`.
- **Not covered**: HTTP status API proposal listing filters, queue prune
  retention across process restarts, and the historical provenance fields
  (`originalAction`/`originalConfidence` preservation in execution) beyond the
  structural-gate abstraction.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `native/tla/Proposals.tla` | `ProposeFresh`, `ReplacePending`, `ReplaceApprovedBug`, `ProposeQueueFullBug`, `ApproveFresh`, `ApproveStaleBug`, `Reject`, `PruneProposals`, `ApplyRejectInvalid`, `ApplyDowngradeBug`, `ApplyPromotionBug`, `ApplyAutonomousBug`, `Tick`; invariants `StaleProposalNeverApproved`, `ApprovedProposalNeverReplaced`, `QueueFullRejectsInsert`, `ExitNeverDowngraded`, `NonEnterNeverPromoted`, `AutonomousNeverApplies`, `TypeInvariant` |
| `native/tla/Proposals*.cfg` | fixed + six negative-control constant sets |
| `scripts/tla-verify.sh` | registration, `run_must_pass`/`run_must_fail`, `.cfg` registry completeness check |
| `engine/db-service.ts` | reviewed target: `insertProposal`, `setProposalStatus`, `pruneProposals`, `countActiveProposals` |
| `cli/proposals.ts` | reviewed target: `proposeCommand`, `approveOrRejectCommand` (`approve`/`reject` files) |
| `engine/proposal-schema.ts` | `isProposalStale` |
| `engine/risk-service.ts` | `evaluateAgentProposal`, `checkProposalStructuralGates` |
| `engine/program.ts` | `shouldHoldForSupervisedApproval`, supervised/autonomous proposal application |
| `bench/cli-proposals.test.ts`, `bench/cli-mcp.test.ts`, `bench/program.test.ts` | real-code companion tests (not formal) |

Last confirmed in sync at commit: `085e9e8`.

Move that commit forward only after re-running `bun run verify:tla` and reading
`Proposals.tla` against the cited queue/validator code to confirm the model
still describes it. If a queue transition, capacity rule, structural gate, or
proposal mode changes, update the model and add/keep the matching negative
control first.

For bringing this back in line after changes that did not recheck it, use the
user-level `/maintain-formal-verification-skill` skill.
