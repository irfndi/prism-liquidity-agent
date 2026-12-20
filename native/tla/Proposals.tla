---- MODULE Proposals ----
\* Formal model of the external-harness proposal queue + apply validation
\* (`engine/db/proposals.ts` insertProposal/setProposalStatus/pruneProposals,
\* `cli/proposals.ts` propose/approve/reject, `engine/risk-service.ts`
\* evaluateAgentProposal structural gates, `engine/cycle/proposal-dispatch.ts`
\* shouldHoldForSupervisedApproval, `engine/cycle/live-decision-risk.ts`
\* proposal-mode application):
\*
\*   - Queue transitions: pending -> approved (approve) or rejected (reject);
\*     stale pending is deleted by prune and stale approved is rejected;
\*     approve refuses a stale proposal (isProposalStale).
\*   - Re-proposing the same pool replaces PENDING rows only; an active
\*     approved row blocks the insert (`approved_exists`) and is never
\*     replaced by a proposer. Queue capacity (`MaxQueueSize`) rejects an
\*     insert beyond the cap (`queue_full`), with stale rows excluded.
\*   - Structural validation: a safety EXIT (`originalAction = "EXIT"`) can
\*     never be downgraded to a non-EXIT action, and a non-ENTER proposal can
\*     never be promoted to ENTER.
\*   - Autonomous proposal mode never applies a proposal; only supervised
\*     mode can apply an approved, non-stale proposal.
\*
\* Defect constants (each isolates exactly one invariant):
\*   AllowStaleApprove       -> pending stale approved (StaleProposalNeverApproved)
\*   AllowReplaceApproved    -> approved replaced by re-propose
\*                              (ApprovedProposalNeverReplaced)
\*   IgnoreQueueFull         -> insert past MaxQueueSize (QueueFullRejectsInsert)
\*   AllowExitDowngrade      -> accepts original EXIT -> non-EXIT
\*                              (ExitNeverDowngraded)
\*   AllowNonEnterPromotion  -> accepts non-ENTER original -> ENTER
\*                              (NonEnterNeverPromoted)
\*   AllowAutonomousApply    -> applies an approved proposal in autonomous mode
\*                              (AutonomousNeverApplies)
\*
\* Run:
\*   bunx everystate -config ProposalsFixed.cfg Proposals.tla
\*   bunx everystate -config ProposalsStaleApproveBuggy.cfg Proposals.tla
\*   bunx everystate -config ProposalsReplaceApprovedBuggy.cfg Proposals.tla
\*   bunx everystate -config ProposalsQueueFullBuggy.cfg Proposals.tla
\*   bunx everystate -config ProposalsExitDowngradeBuggy.cfg Proposals.tla
\*   bunx everystate -config ProposalsNonEnterPromotionBuggy.cfg Proposals.tla
\*   bunx everystate -config ProposalsAutonomousApplyBuggy.cfg Proposals.tla

EXTENDS Naturals, TLC

CONSTANTS
  MaxQueueSize,            \* AGENT_PROPOSAL_MAX_QUEUE_SIZE
  TTL,                     \* proposal expiresAt = proposedAt + TTL (clock ticks)
  StaleMs,                 \* unified staleness window (clock ticks)
  MaxClock,                \* bounded clock
  AllowStaleApprove,       \* defect
  AllowReplaceApproved,    \* defect
  IgnoreQueueFull,         \* defect
  AllowExitDowngrade,      \* defect
  AllowNonEnterPromotion,  \* defect
  AllowAutonomousApply     \* defect

Slots == 1..2
Pools == {"A", "B"}
Actions == {"ENTER", "REBALANCE", "EXIT", "HOLD"}
OrigActions == {"NONE", "ENTER", "EXIT", "HOLD"}
Statuses == {"empty", "pending", "approved", "rejected"}

VARIABLES
  clock,               \* logical now (0..MaxClock)
  mode,                \* "autonomous" | "supervised"
  slotStatus,          \* [Slots -> Statuses]
  slotPool,            \* [Slots -> Pools]
  slotAction,          \* [Slots -> Actions]
  slotOrig,            \* [Slots -> OrigActions]
  slotProposedAt,      \* [Slots -> 0..MaxClock]
  staleApproved,       \* ghost: stale pending was approved
  approvedReplaced,    \* ghost: an active approved row was replaced
  queueOverflow,       \* ghost: insert past MaxQueueSize succeeded
  exitDowngraded,      \* ghost: EXIT original applied as non-EXIT
  nonEnterPromoted,    \* ghost: non-ENTER original applied as ENTER
  autonomousApplied    \* ghost: proposal applied in autonomous mode

vars == <<clock, mode, slotStatus, slotPool, slotAction, slotOrig,
          slotProposedAt, staleApproved, approvedReplaced, queueOverflow,
          exitDowngraded, nonEnterPromoted, autonomousApplied>>

Init ==
  /\ clock = 0
  /\ mode \in {"autonomous", "supervised"}
  /\ slotStatus = [i \in Slots |-> "empty"]
  /\ slotPool = [i \in Slots |-> "A"]
  /\ slotAction = [i \in Slots |-> "HOLD"]
  /\ slotOrig = [i \in Slots |-> "NONE"]
  /\ slotProposedAt = [i \in Slots |-> 0]
  /\ staleApproved = FALSE
  /\ approvedReplaced = FALSE
  /\ queueOverflow = FALSE
  /\ exitDowngraded = FALSE
  /\ nonEnterPromoted = FALSE
  /\ autonomousApplied = FALSE

\* `isProposalStale`: now past either the configured staleness window or the
\* proposal's own TTL. Empty/rejected slots are not active proposals.
IsStale(i) ==
  slotStatus[i] \in {"pending", "approved"} /\
    (clock > slotProposedAt[i] + StaleMs \/ clock > slotProposedAt[i] + TTL)

IsActive(i) ==
  slotStatus[i] \in {"pending", "approved"} /\ ~IsStale(i)

SlotFree(i) ==
  slotStatus[i] \in {"empty", "rejected"} \/ IsStale(i)

Other(i) == IF i = 1 THEN 2 ELSE 1

WriteSlot(i, pool, action, orig) ==
  /\ slotStatus' = [slotStatus EXCEPT ![i] = "pending"]
  /\ slotPool' = [slotPool EXCEPT ![i] = pool]
  /\ slotAction' = [slotAction EXCEPT ![i] = action]
  /\ slotOrig' = [slotOrig EXCEPT ![i] = orig]
  /\ slotProposedAt' = [slotProposedAt EXCEPT ![i] = clock]

ClearSlot(i) ==
  /\ slotStatus' = [slotStatus EXCEPT ![i] = "empty"]
  /\ slotPool' = [slotPool EXCEPT ![i] = "A"]
  /\ slotAction' = [slotAction EXCEPT ![i] = "HOLD"]
  /\ slotOrig' = [slotOrig EXCEPT ![i] = "NONE"]
  /\ slotProposedAt' = [slotProposedAt EXCEPT ![i] = 0]

Stutter == UNCHANGED vars

\* Clock advance; staleness is derived from clock and stays observable until
\* Propose/Prune cleans it up (matching the DB read-order validation).
Tick ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<mode, slotStatus, slotPool, slotAction, slotOrig,
                 slotProposedAt, staleApproved, approvedReplaced, queueOverflow,
                 exitDowngraded, nonEnterPromoted, autonomousApplied>>

\* Fresh proposal when the other slot is not active. Reuses an empty,
\* rejected, or stale slot (stale pending rows are deleted by insertProposal;
\* stale approved rows are no longer active in the capacity query).
ProposeFresh(i, pool, action, orig) ==
  /\ SlotFree(i)
  /\ ~IsActive(Other(i))
  /\ WriteSlot(i, pool, action, orig)
  /\ UNCHANGED <<clock, mode, staleApproved, approvedReplaced, queueOverflow,
                 exitDowngraded, nonEnterPromoted, autonomousApplied>>

\* Re-proposing the same pool replaces the active PENDING row only.
ReplacePending(i, pool, action, orig) ==
  /\ SlotFree(i)
  /\ slotStatus[Other(i)] = "pending"
  /\ IsActive(Other(i))
  /\ slotPool[Other(i)] = pool
  /\ slotStatus' = [slotStatus EXCEPT ![i] = "pending", ![Other(i)] = "empty"]
  /\ slotPool' = [slotPool EXCEPT ![i] = pool, ![Other(i)] = "A"]
  /\ slotAction' = [slotAction EXCEPT ![i] = action, ![Other(i)] = "HOLD"]
  /\ slotOrig' = [slotOrig EXCEPT ![i] = orig, ![Other(i)] = "NONE"]
  /\ slotProposedAt' = [slotProposedAt EXCEPT ![i] = clock, ![Other(i)] = 0]
  /\ UNCHANGED <<clock, mode, staleApproved, approvedReplaced, queueOverflow,
                 exitDowngraded, nonEnterPromoted, autonomousApplied>>

\* Defect control: re-proposing replaces an active APPROVED row (the fixed
\* build returns approved_exists and preserves the approved row).
ReplaceApprovedBug(i, pool, action, orig) ==
  /\ AllowReplaceApproved
  /\ SlotFree(i)
  /\ slotStatus[Other(i)] = "approved"
  /\ IsActive(Other(i))
  /\ slotPool[Other(i)] = pool
  /\ slotStatus' = [slotStatus EXCEPT ![i] = "pending", ![Other(i)] = "empty"]
  /\ slotPool' = [slotPool EXCEPT ![i] = pool, ![Other(i)] = "A"]
  /\ slotAction' = [slotAction EXCEPT ![i] = action, ![Other(i)] = "HOLD"]
  /\ slotOrig' = [slotOrig EXCEPT ![i] = orig, ![Other(i)] = "NONE"]
  /\ slotProposedAt' = [slotProposedAt EXCEPT ![i] = clock, ![Other(i)] = 0]
  /\ approvedReplaced' = TRUE
  /\ UNCHANGED <<clock, mode, staleApproved, queueOverflow, exitDowngraded,
                 nonEnterPromoted, autonomousApplied>>

\* A proposal for a different pool while the queue is at capacity: fixed
\* rejects queue_full (no transition); the defect inserts past the cap.
ProposeQueueFullBug(i, pool, action, orig) ==
  /\ IgnoreQueueFull
  /\ SlotFree(i)
  /\ slotStatus[Other(i)] \in {"pending", "approved"}
  /\ IsActive(Other(i))
  /\ slotPool[Other(i)] /= pool
  /\ WriteSlot(i, pool, action, orig)
  /\ queueOverflow' = TRUE
  /\ UNCHANGED <<clock, mode, staleApproved, approvedReplaced, exitDowngraded,
                 nonEnterPromoted, autonomousApplied>>

\* pending -> approved, only for a non-stale proposal.
ApproveFresh(i) ==
  /\ slotStatus[i] = "pending"
  /\ ~IsStale(i)
  /\ slotStatus' = [slotStatus EXCEPT ![i] = "approved"]
  /\ UNCHANGED <<clock, mode, slotPool, slotAction, slotOrig, slotProposedAt,
                 staleApproved, approvedReplaced, queueOverflow, exitDowngraded,
                 nonEnterPromoted, autonomousApplied>>

\* Defect control: approve a stale pending proposal.
ApproveStaleBug(i) ==
  /\ AllowStaleApprove
  /\ slotStatus[i] = "pending"
  /\ IsStale(i)
  /\ slotStatus' = [slotStatus EXCEPT ![i] = "approved"]
  /\ staleApproved' = TRUE
  /\ UNCHANGED <<clock, mode, slotPool, slotAction, slotOrig, slotProposedAt,
                 approvedReplaced, queueOverflow, exitDowngraded,
                 nonEnterPromoted, autonomousApplied>>

\* pending -> rejected (reject is allowed even on a stale row, per CLI).
Reject(i) ==
  /\ slotStatus[i] = "pending"
  /\ slotStatus' = [slotStatus EXCEPT ![i] = "rejected"]
  /\ UNCHANGED <<clock, mode, slotPool, slotAction, slotOrig, slotProposedAt,
                 staleApproved, approvedReplaced, queueOverflow, exitDowngraded,
                 nonEnterPromoted, autonomousApplied>>

\* Prune stale rows: pending stale is deleted; approved stale becomes rejected.
PruneProposals(i) ==
  /\ slotStatus[i] \in {"pending", "approved"}
  /\ IsStale(i)
  /\ slotStatus' = [slotStatus EXCEPT ![i] =
        IF slotStatus[i] = "pending" THEN "empty" ELSE "rejected"]
  /\ UNCHANGED <<clock, mode, slotPool, slotAction, slotOrig, slotProposedAt,
                 staleApproved, approvedReplaced, queueOverflow, exitDowngraded,
                 nonEnterPromoted, autonomousApplied>>

StructuralViolation(i) ==
  /\ (
       (slotOrig[i] = "EXIT" /\ slotAction[i] /= "EXIT")
       \/
       (slotOrig[i] /= "NONE" /\ slotOrig[i] /= "ENTER" /\ slotAction[i] = "ENTER")
     )

\* Supervised apply: an approved, non-stale proposal with a structural
\* violation is rejected (evaluateAgentProposal gates 1-4).
ApplyRejectInvalid(i) ==
  /\ mode = "supervised"
  /\ slotStatus[i] = "approved"
  /\ ~IsStale(i)
  /\ StructuralViolation(i)
  /\ slotStatus' = [slotStatus EXCEPT ![i] = "rejected"]
  /\ UNCHANGED <<clock, mode, slotPool, slotAction, slotOrig, slotProposedAt,
                 staleApproved, approvedReplaced, queueOverflow, exitDowngraded,
                 nonEnterPromoted, autonomousApplied>>

\* Defect controls: accept a structural violation and apply it.
ApplyDowngradeBug(i) ==
  /\ AllowExitDowngrade
  /\ mode = "supervised"
  /\ slotStatus[i] = "approved"
  /\ ~IsStale(i)
  /\ slotOrig[i] = "EXIT"
  /\ slotAction[i] /= "EXIT"
  /\ exitDowngraded' = TRUE
  /\ UNCHANGED <<clock, mode, slotStatus, slotPool, slotAction, slotOrig,
                 slotProposedAt, staleApproved, approvedReplaced, queueOverflow,
                 nonEnterPromoted, autonomousApplied>>

ApplyPromotionBug(i) ==
  /\ AllowNonEnterPromotion
  /\ mode = "supervised"
  /\ slotStatus[i] = "approved"
  /\ ~IsStale(i)
  /\ slotOrig[i] /= "NONE"
  /\ slotOrig[i] /= "ENTER"
  /\ slotAction[i] = "ENTER"
  /\ nonEnterPromoted' = TRUE
  /\ UNCHANGED <<clock, mode, slotStatus, slotPool, slotAction, slotOrig,
                 slotProposedAt, staleApproved, approvedReplaced, queueOverflow,
                 exitDowngraded, autonomousApplied>>

\* Defect control: apply an approved proposal in autonomous mode.
ApplyAutonomousBug(i) ==
  /\ AllowAutonomousApply
  /\ mode = "autonomous"
  /\ slotStatus[i] = "approved"
  /\ ~IsStale(i)
  /\ autonomousApplied' = TRUE
  /\ UNCHANGED <<clock, mode, slotStatus, slotPool, slotAction, slotOrig,
                 slotProposedAt, staleApproved, approvedReplaced, queueOverflow,
                 exitDowngraded, nonEnterPromoted>>

Next ==
  \/ \E i \in Slots, pool \in Pools, action \in Actions, orig \in OrigActions:
       ProposeFresh(i, pool, action, orig)
  \/ \E i \in Slots, pool \in Pools, action \in Actions, orig \in OrigActions:
       ReplacePending(i, pool, action, orig)
  \/ \E i \in Slots, pool \in Pools, action \in Actions, orig \in OrigActions:
       ReplaceApprovedBug(i, pool, action, orig)
  \/ \E i \in Slots, pool \in Pools, action \in Actions, orig \in OrigActions:
       ProposeQueueFullBug(i, pool, action, orig)
  \/ \E i \in Slots: ApproveFresh(i)
  \/ \E i \in Slots: ApproveStaleBug(i)
  \/ \E i \in Slots: Reject(i)
  \/ \E i \in Slots: PruneProposals(i)
  \/ \E i \in Slots: ApplyRejectInvalid(i)
  \/ \E i \in Slots: ApplyDowngradeBug(i)
  \/ \E i \in Slots: ApplyPromotionBug(i)
  \/ \E i \in Slots: ApplyAutonomousBug(i)
  \/ Tick
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ clock \in 0..MaxClock
  /\ mode \in {"autonomous", "supervised"}
  /\ \A i \in Slots:
       /\ slotStatus[i] \in Statuses
       /\ slotPool[i] \in Pools
       /\ slotAction[i] \in Actions
       /\ slotOrig[i] \in OrigActions
       /\ slotProposedAt[i] \in 0..MaxClock
  /\ staleApproved \in BOOLEAN
  /\ approvedReplaced \in BOOLEAN
  /\ queueOverflow \in BOOLEAN
  /\ exitDowngraded \in BOOLEAN
  /\ nonEnterPromoted \in BOOLEAN
  /\ autonomousApplied \in BOOLEAN

\* Approve refuses stale proposals: no stale pending row ever becomes approved.
StaleProposalNeverApproved == staleApproved = FALSE

\* Proposing replaces pending rows only; an active approved row is never
\* replaced/cancelled by a proposer.
ApprovedProposalNeverReplaced == approvedReplaced = FALSE

\* The queue capacity is enforced for active rows (stale rows excluded).
QueueFullRejectsInsert == queueOverflow = FALSE

\* A safety EXIT proposal is never downgraded to a non-EXIT action.
ExitNeverDowngraded == exitDowngraded = FALSE

\* A non-ENTER proposal is never promoted to ENTER.
NonEnterNeverPromoted == nonEnterPromoted = FALSE

\* Autonomous mode never applies any proposal.
AutonomousNeverApplies == autonomousApplied = FALSE

====
