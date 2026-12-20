---- MODULE ProposalConsumption ----
\* Formal model of the PR #523 proposal-consumption protocol:
\* `engine/execution-helpers.ts` proposalConsumedState
\* (3-valued consumed/not_consumed/unknown), markProposalConsumed +
\* `engine/cycle/proposal-dispatch.ts` finalizeAppliedProposal, and
\* `engine/db/proposals.ts` retireConsumedProposals.
\*
\* Contract:
\*   - a dispatched proposal is consumed exactly once: the row is deleted, or
\*     rejected, or (when both writes fail) carries a durable consumed marker;
\*   - a marker READ FAILURE is `unknown`, never `not_consumed`: the row may be
\*     the only evidence that an unresolved ENTER/EXIT already executed, so a
\*     failed read can never authorize a second dispatch (fail closed);
\*   - the marker survives the row (retireConsumedProposals only rejects the
\*     approved row and keeps the replay evidence);
\*   - an unresolved (pendingVerification) dispatch blocks any re-dispatch
\*     until the finalizer consumes the row.
\*
\* LIMITATION (explicit): the last-resort marker write can itself fail (the
\* runtime logs "a replay is possible" and returns normally). When delete,
\* reject and marker write all fail, the surviving approved row reads as
\* not_consumed next cycle and CAN dispatch again. The fixed config sets
\* MarkerWriteCanFail = FALSE — successful marker persistence is a stated
\* precondition of the AtMostOnceExecution guarantee, not a theorem about the
\* failure path. ProposalConsumptionMarkerWriteBuggy.cfg enables the failure
\* and is the must-fail negative control.
\*
\* Defect constants:
\*   UnknownIsReplayable -> a failed marker read is treated as not_consumed,
\*     so a consumed row that survived both writes can dispatch again
\*     (AtMostOnceExecution).
\*   MarkerWriteCanFail -> all three finalizer writes fail, leaving an
\*     approved row with no marker (AtMostOnceExecution).
\*
\* Run:
\*   bunx everystate -config ProposalConsumptionFixed.cfg ProposalConsumption.tla
\*   bunx everystate -config ProposalConsumptionUnknownBuggy.cfg ProposalConsumption.tla
\*   bunx everystate -config ProposalConsumptionMarkerWriteBuggy.cfg ProposalConsumption.tla

EXTENDS Naturals, TLC

CONSTANTS
  UnknownIsReplayable,     \* defect
  MarkerWriteCanFail       \* precondition: the last-resort marker write can fail

ReadOutcomes == {"ok", "fail"}
Statuses == {"pending", "approved", "rejected"}
Markers == {"none", "set"}

VARIABLES
  status,              \* proposal row status
  marker,              \* durable "consumed" metadata marker
  markerRead,          \* outcome of the most recent marker read
  pendingVerification, \* dispatch submitted, landing still unresolved
  dispatchCount,       \* executions dispatched for this proposal id
  markerEverSet,       \* ghost: the durable marker was written at least once
  markerWriteFailed    \* ghost: every finalizer write failed (no marker)

vars == <<status, marker, markerRead, pendingVerification, dispatchCount,
          markerEverSet, markerWriteFailed>>

Init ==
  /\ status = "pending"
  /\ marker = "none"
  /\ markerRead = "ok"
  /\ pendingVerification = FALSE
  /\ dispatchCount = 0
  /\ markerEverSet = FALSE
  /\ markerWriteFailed = FALSE

\* The human approval boundary: pending -> approved.
Approve ==
  /\ status = "pending"
  /\ status' = "approved"
  /\ UNCHANGED <<marker, markerRead, pendingVerification, dispatchCount,
                 markerEverSet, markerWriteFailed>>

\* Dispatch is allowed only when the marker read is OK and no marker exists.
\* A failed read is UNKNOWN: fixed skips (fail closed). The defect treats the
\* failed read as not_consumed, so a surviving consumed row dispatches again.
\* An unresolved dispatch (pendingVerification) always blocks another one.
Dispatch(read) ==
  /\ status = "approved"
  /\ pendingVerification = FALSE
  /\ read \in ReadOutcomes
  /\ (
       (marker = "none" /\ read = "ok")
       \/ (UnknownIsReplayable /\ read = "fail")
     )
  /\ markerRead' = read
  /\ pendingVerification' = TRUE
  /\ dispatchCount' = dispatchCount + 1
  /\ UNCHANGED <<status, marker, markerEverSet, markerWriteFailed>>

\* Finalization after an UNRESOLVED dispatch (pendingVerification hold gate):
\* the delete and the status write both failed, but the durable consumed
\* marker IS written as the last-resort non-replayable evidence.
FinalizeHold ==
  /\ pendingVerification = TRUE
  /\ status = "approved"
  /\ marker' = "set"
  /\ markerEverSet' = TRUE
  /\ pendingVerification' = FALSE
  /\ UNCHANGED <<status, markerRead, dispatchCount, markerWriteFailed>>

\* All three writes failed (delete, reject, marker). The approved row
\* survives with NO marker; the next cycle's empty read reports
\* not_consumed and can dispatch again. This is the honest failure arm the
\* fixed config excludes by MarkerWriteCanFail = FALSE.
FinalizeHoldLostMarker ==
  /\ MarkerWriteCanFail
  /\ pendingVerification = TRUE
  /\ status = "approved"
  /\ markerWriteFailed' = TRUE
  /\ pendingVerification' = FALSE
  /\ UNCHANGED <<status, marker, markerRead, dispatchCount, markerEverSet>>

\* Finalization succeeds: the row is deleted/rejected and cannot be listed.
FinalizeClean ==
  /\ pendingVerification = TRUE
  /\ status = "approved"
  /\ status' = "rejected"
  /\ pendingVerification' = FALSE
  /\ UNCHANGED <<marker, markerRead, dispatchCount, markerEverSet, markerWriteFailed>>

\* retireConsumedProposals: a consumed approved row becomes rejected so it can
\* neither block a same-pool enqueue nor occupy queue capacity. The marker is
\* deliberately retained (durable replay evidence).
RetireConsumed ==
  /\ status = "approved"
  /\ marker = "set"
  /\ status' = "rejected"
  /\ UNCHANGED <<marker, markerRead, pendingVerification, dispatchCount,
                 markerEverSet, markerWriteFailed>>

Stutter == UNCHANGED vars

Next ==
  \/ Approve
  \/ \E read \in ReadOutcomes: Dispatch(read)
  \/ FinalizeHold
  \/ FinalizeHoldLostMarker
  \/ FinalizeClean
  \/ RetireConsumed
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ status \in Statuses
  /\ marker \in Markers
  /\ markerRead \in ReadOutcomes
  /\ pendingVerification \in BOOLEAN
  /\ dispatchCount \in Nat
  /\ markerEverSet \in BOOLEAN
  /\ markerWriteFailed \in BOOLEAN

\* One proposal id is dispatched AT MOST ONCE across the whole run, including
\* after an unknown marker read — while durable consumption evidence is
\* writable (MarkerWriteCanFail = FALSE in the fixed config).
AtMostOnceExecution == dispatchCount <= 1

\* A written consumed marker is never cleared, so replay evidence survives
\* retirement of the approved row.
ConsumedMarkerDurable == markerEverSet => marker = "set"

====
