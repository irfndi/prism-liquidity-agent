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
\*     until the finalizer consumes the row;
\*   - when delete, reject AND the marker write all fail, consumption is NOT
\*     durable: the finalizer fails closed and the proposal enters the
\*     blocked state (consumptionBlocked). No dispatch is allowed while
\*     blocked; a later cycle retries consumption (RetryBlockedConsumption)
\*     and only a durable marker/delete/reject clears the block. The
\*     execution is never replayed — at-most-once holds even when the marker
\*     write itself fails (MarkerWriteCanFail = TRUE in the fixed config).
\*
\* Defect constants:
\*   UnknownIsReplayable -> a failed marker read is treated as not_consumed,
\*     so a consumed row that survived both writes can dispatch again
\*     (AtMostOnceExecution).
\*   MarkerWriteCanFail -> all three finalizer writes fail on that attempt
\*     (delete, reject and the last-resort marker write).
\*   MarkerFailureIgnored -> the finalizer ignores the marker-write failure
\*     (logs "a replay is possible" and returns normally, clearing
\*     pendingVerification with NO block): the approved row reads as
\*     not_consumed next cycle and dispatches again (AtMostOnceExecution).
\*     This is the pre-fix production behavior; the fixed protocol blocks
\*     instead (MarkerFailureIgnored = FALSE).
\*
\* Run:
\*   bunx everystate -config ProposalConsumptionFixed.cfg ProposalConsumption.tla
\*   bunx everystate -config ProposalConsumptionUnknownBuggy.cfg ProposalConsumption.tla
\*   bunx everystate -config ProposalConsumptionMarkerWriteBuggy.cfg ProposalConsumption.tla

EXTENDS Naturals, TLC

CONSTANTS
  UnknownIsReplayable,     \* defect: failed marker read treated as not_consumed
  MarkerWriteCanFail,      \* all finalizer writes fail on that attempt
  MarkerFailureIgnored     \* defect: marker-write failure ignored (no block)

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
  markerWriteFailed,   \* ghost: every finalizer write failed (no marker)
  consumptionBlocked   \* failed-closed block: consumption not yet durable

vars == <<status, marker, markerRead, pendingVerification, dispatchCount,
          markerEverSet, markerWriteFailed, consumptionBlocked>>

Init ==
  /\ status = "pending"
  /\ marker = "none"
  /\ markerRead = "ok"
  /\ pendingVerification = FALSE
  /\ dispatchCount = 0
  /\ markerEverSet = FALSE
  /\ markerWriteFailed = FALSE
  /\ consumptionBlocked = FALSE

\* The human approval boundary: pending -> approved.
Approve ==
  /\ status = "pending"
  /\ status' = "approved"
  /\ UNCHANGED <<marker, markerRead, pendingVerification, dispatchCount,
                 markerEverSet, markerWriteFailed, consumptionBlocked>>

\* Dispatch is allowed only when the marker read is OK and no marker exists.
\* A failed read is UNKNOWN: fixed skips (fail closed). The defect treats the
\* failed read as not_consumed, so a surviving consumed row dispatches again.
\* An unresolved dispatch (pendingVerification) always blocks another one.
Dispatch(read) ==
  /\ status = "approved"
  /\ pendingVerification = FALSE
  /\ consumptionBlocked = FALSE
  /\ read \in ReadOutcomes
  /\ (
       (marker = "none" /\ read = "ok")
       \/ (UnknownIsReplayable /\ read = "fail")
     )
  /\ markerRead' = read
  /\ pendingVerification' = TRUE
  /\ dispatchCount' = dispatchCount + 1
  /\ UNCHANGED <<status, marker, markerEverSet, markerWriteFailed,
                 consumptionBlocked>>

\* Finalization after an UNRESOLVED dispatch (pendingVerification hold gate):
\* the delete and the status write both failed, but the durable consumed
\* marker IS written as the last-resort non-replayable evidence.
FinalizeHold ==
  /\ pendingVerification = TRUE
  /\ status = "approved"
  /\ marker' = "set"
  /\ markerEverSet' = TRUE
  /\ pendingVerification' = FALSE
  /\ UNCHANGED <<status, markerRead, dispatchCount, markerWriteFailed,
                 consumptionBlocked>>

\* All three writes failed (delete, reject, marker). The approved row
\* survives with NO marker, so durable consumption evidence does not exist.
\* Fixed protocol (MarkerFailureIgnored = FALSE): the finalizer fails closed
\* and the proposal is BLOCKED — Dispatch is disabled while consumptionBlocked
\* holds, and a later cycle retries consumption (RetryBlockedConsumption).
\* The defect (MarkerFailureIgnored = TRUE) clears pendingVerification with
\* no block: the next cycle's empty read reports not_consumed and the
\* proposal dispatches a second time.
FinalizeHoldLostMarker ==
  /\ MarkerWriteCanFail
  /\ pendingVerification = TRUE
  /\ status = "approved"
  /\ markerWriteFailed' = TRUE
  /\ pendingVerification' = FALSE
  /\ IF MarkerFailureIgnored
       THEN consumptionBlocked' = consumptionBlocked
       ELSE consumptionBlocked' = TRUE
  /\ UNCHANGED <<status, marker, markerRead, dispatchCount, markerEverSet>>

\* Resolver retry for a blocked proposal: consumption is retried WITHOUT
\* re-dispatching. When the marker write (or delete/reject) finally succeeds
\* the durable marker exists and the block clears; the already-dispatched
\* execution is never replayed.
RetryBlockedConsumption ==
  /\ consumptionBlocked = TRUE
  /\ marker' = "set"
  /\ markerEverSet' = TRUE
  /\ consumptionBlocked' = FALSE
  /\ UNCHANGED <<status, markerRead, pendingVerification, dispatchCount,
                 markerWriteFailed>>

\* Finalization succeeds: the row is deleted/rejected and cannot be listed.
FinalizeClean ==
  /\ pendingVerification = TRUE
  /\ status = "approved"
  /\ status' = "rejected"
  /\ pendingVerification' = FALSE
  /\ UNCHANGED <<marker, markerRead, dispatchCount, markerEverSet, markerWriteFailed,
                 consumptionBlocked>>

\* retireConsumedProposals: a consumed approved row becomes rejected so it can
\* neither block a same-pool enqueue nor occupy queue capacity. The marker is
\* deliberately retained (durable replay evidence).
RetireConsumed ==
  /\ status = "approved"
  /\ marker = "set"
  /\ status' = "rejected"
  /\ UNCHANGED <<marker, markerRead, pendingVerification, dispatchCount,
                 markerEverSet, markerWriteFailed, consumptionBlocked>>

Stutter == UNCHANGED vars

Next ==
  \/ Approve
  \/ \E read \in ReadOutcomes: Dispatch(read)
  \/ FinalizeHold
  \/ FinalizeHoldLostMarker
  \/ RetryBlockedConsumption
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
  /\ consumptionBlocked \in BOOLEAN

\* One proposal id is dispatched AT MOST ONCE across the whole run, including
\* after an unknown marker read AND after a failed marker write
\* (MarkerWriteCanFail = TRUE in the fixed config): a lost marker write
\* blocks re-dispatch until consumption is retried durably, so no second
\* execution is authorized by the surviving approved row.
AtMostOnceExecution == dispatchCount <= 1

\* A written consumed marker is never cleared, so replay evidence survives
\* retirement of the approved row.
ConsumedMarkerDurable == markerEverSet => marker = "set"

====
