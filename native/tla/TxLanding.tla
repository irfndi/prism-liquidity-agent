---- MODULE TxLanding ----
\* Formal model of the PR #523 transaction-landing protocol
\* (`engine/tx-landing.ts` sendAndConfirmWithRebroadcast / statusVerdict /
\* finalAuthoritativeCheck, and `engine/tx-landing-ports.ts`):
\*
\*   - `processed` is FORK-POSSIBLE: a status at that level is evidence a copy
\*     exists, but neither a durable landing nor a terminal failure. A
\*     processed-level ERROR is provisional — a fork can drop the block and
\*     re-execute the transaction successfully, so booking it failed and
\*     submitting a replacement would duplicate the entry/exit.
\*   - `confirmed`/`finalized` (or a getTransaction execution read) are the
\*     only durable execute facts.
\*   - `expired` requires PROVEN blockhash expiry AND proven non-execution: a
\*     completed negative status read, no fork-possible observation, and no
\*     already-processed send reply. `unknown` is the unresolved catch-all and
\*     is never re-submittable.
\*   - an already-processed send reply is landing evidence: it blocks
\*     `expired` even when the read pool cannot see the copy.
\*   - a payload-scoped endpoint REFUSAL withholds the read-pool fallback
\*     forever for those bytes; the same signed payload is never handed to a
\*     provider the submitter withheld it from.
\*
\* Defect constants (each isolates exactly one invariant):
\*   ProcessedErrorIsTerminal -> a processed-level error is booked failed and
\*     a replacement is submitted (NoDuplicateSubmitAfterProvisionalError)
\*   RefusalFallsBack -> a refused payload reaches the read pool
\*     (RefusalWithholdsReadPool)
\*
\* Run:
\*   bunx everystate -config TxLandingFixed.cfg TxLanding.tla
\*   bunx everystate -config TxLandingProcessedErrorBuggy.cfg TxLanding.tla
\*   bunx everystate -config TxLandingRefusalBuggy.cfg TxLanding.tla

EXTENDS Naturals, TLC

CONSTANTS
  ProcessedErrorIsTerminal, \* defect
  RefusalFallsBack         \* defect

Outcomes == {"pending", "landed", "failed", "expired", "unknown"}
StatusReads == {"not_found", "processed_ok", "processed_err", "confirmed_ok", "confirmed_err", "unavailable"}

VARIABLES
  outcome,               \* terminal landing outcome (pending until decided)
  statusRead,            \* most recent signature-status read
  durableLanded,         \* confirmed/finalized/getTransaction success observed
  durableFailed,         \* confirmed/finalized/getTransaction failure observed
  provisionalObserved,   \* a processed-level status was observed (fork-possible)
  alreadyProcessed,      \* send reply said a copy is already on chain
  expiredProven,         \* a finite block height exceeded lastValidBlockHeight
  refused,               \* the payload was refused by the dedicated endpoint
  fallbackAfterRefusal,  \* ghost: refused bytes reached the read-pool fallback
  replacementSubmitted   \* ghost: a new signed transaction replaced this one

vars == <<outcome, statusRead, durableLanded, durableFailed, provisionalObserved,
          alreadyProcessed, expiredProven, refused, fallbackAfterRefusal,
          replacementSubmitted>>

Init ==
  /\ outcome = "pending"
  /\ statusRead = "not_found"
  /\ durableLanded = FALSE
  /\ durableFailed = FALSE
  /\ provisionalObserved = FALSE
  /\ alreadyProcessed = FALSE
  /\ expiredProven = FALSE
  /\ refused = FALSE
  /\ fallbackAfterRefusal = FALSE
  /\ replacementSubmitted = FALSE

ObserveNotFound ==
  /\ outcome = "pending"
  /\ statusRead' = "not_found"
  /\ UNCHANGED <<outcome, durableLanded, durableFailed, provisionalObserved, alreadyProcessed,
                 expiredProven, refused, fallbackAfterRefusal, replacementSubmitted>>

ObserveUnavailable ==
  /\ outcome = "pending"
  /\ statusRead' = "unavailable"
  /\ UNCHANGED <<outcome, durableLanded, durableFailed, provisionalObserved, alreadyProcessed,
                 expiredProven, refused, fallbackAfterRefusal, replacementSubmitted>>

\* A processed-level success proves a copy exists but is fork-possible: keep
\* polling for a durable level (never book landed here).
ObserveProcessedOk ==
  /\ outcome = "pending"
  /\ statusRead' = "processed_ok"
  /\ provisionalObserved' = TRUE
  /\ UNCHANGED <<outcome, durableLanded, durableFailed, alreadyProcessed, expiredProven, refused,
                 fallbackAfterRefusal, replacementSubmitted>>

\* Fixed: a processed-level ERROR stays provisional; the transaction may
\* re-execute successfully on a surviving fork, so it is never booked failed.
ObserveProcessedErrorProvisional ==
  /\ ~ProcessedErrorIsTerminal
  /\ outcome = "pending"
  /\ statusRead' = "processed_err"
  /\ provisionalObserved' = TRUE
  /\ UNCHANGED <<outcome, durableLanded, durableFailed, alreadyProcessed, expiredProven, refused,
                 fallbackAfterRefusal, replacementSubmitted>>

\* Defect control: treat the fork-possible error as terminal and submit a
\* replacement new transaction.
ProcessedErrorTerminalBug ==
  /\ ProcessedErrorIsTerminal
  /\ outcome = "pending"
  /\ statusRead' = "processed_err"
  /\ provisionalObserved' = TRUE
  /\ durableFailed' = TRUE
  /\ outcome' = "failed"
  /\ replacementSubmitted' = TRUE
  /\ UNCHANGED <<durableLanded, alreadyProcessed, expiredProven, refused,
                 fallbackAfterRefusal>>

ObserveConfirmedOk ==
  /\ outcome = "pending"
  /\ statusRead' = "confirmed_ok"
  /\ durableLanded' = TRUE
  /\ outcome' = "landed"
  /\ UNCHANGED <<durableFailed, provisionalObserved, alreadyProcessed, expiredProven,
                 refused, fallbackAfterRefusal, replacementSubmitted>>

ObserveConfirmedError ==
  /\ outcome = "pending"
  /\ statusRead' = "confirmed_err"
  /\ durableFailed' = TRUE
  /\ outcome' = "failed"
  /\ UNCHANGED <<durableLanded, provisionalObserved, alreadyProcessed, expiredProven,
                 refused, fallbackAfterRefusal, replacementSubmitted>>

\* An already-processed send reply is durable landing EVIDENCE (a copy exists).
ObserveAlreadyProcessed ==
  /\ outcome = "pending"
  /\ alreadyProcessed' = TRUE
  /\ UNCHANGED <<outcome, statusRead, durableLanded, durableFailed, provisionalObserved,
                 expiredProven, refused, fallbackAfterRefusal, replacementSubmitted>>

ProveBlockhashExpiry ==
  /\ outcome = "pending"
  /\ expiredProven' = TRUE
  /\ UNCHANGED <<outcome, statusRead, durableLanded, durableFailed, provisionalObserved,
                 alreadyProcessed, refused, fallbackAfterRefusal, replacementSubmitted>>

\* `expired` is safe ONLY with proof of expiry AND proof of non-execution: a
\* completed negative status read, no fork-possible observation, and no
\* already-processed copy that the read pool may be blind to.
ConcludeExpired ==
  /\ outcome = "pending"
  /\ expiredProven = TRUE
  /\ statusRead = "not_found"
  /\ provisionalObserved = FALSE
  /\ alreadyProcessed = FALSE
  /\ outcome' = "expired"
  /\ UNCHANGED <<statusRead, durableLanded, durableFailed, provisionalObserved,
                 alreadyProcessed, expiredProven, refused, fallbackAfterRefusal,
                 replacementSubmitted>>

\* No proof of expiry and no authoritative landing: unresolved, never
\* re-submittable.
ConcludeUnknown ==
  /\ outcome = "pending"
  /\ outcome' = "unknown"
  /\ UNCHANGED <<statusRead, durableLanded, durableFailed, provisionalObserved,
                 alreadyProcessed, expiredProven, refused, fallbackAfterRefusal,
                 replacementSubmitted>>

RefuseDedicated ==
  /\ outcome = "pending"
  /\ refused' = TRUE
  /\ UNCHANGED <<outcome, statusRead, durableLanded, durableFailed, provisionalObserved,
                 alreadyProcessed, expiredProven, fallbackAfterRefusal,
                 replacementSubmitted>>

\* Defect control: the read pool receives bytes the dedicated endpoint refused.
FallbackAfterRefusalBug ==
  /\ RefusalFallsBack
  /\ outcome = "pending"
  /\ refused = TRUE
  /\ fallbackAfterRefusal' = TRUE
  /\ UNCHANGED <<outcome, statusRead, durableLanded, durableFailed, provisionalObserved,
                 alreadyProcessed, expiredProven, refused, replacementSubmitted>>

Stutter == UNCHANGED vars

Next ==
  \/ ObserveNotFound
  \/ ObserveUnavailable
  \/ ObserveProcessedOk
  \/ ObserveProcessedErrorProvisional
  \/ ProcessedErrorTerminalBug
  \/ ObserveConfirmedOk
  \/ ObserveConfirmedError
  \/ ObserveAlreadyProcessed
  \/ ProveBlockhashExpiry
  \/ ConcludeExpired
  \/ ConcludeUnknown
  \/ RefuseDedicated
  \/ FallbackAfterRefusalBug
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ outcome \in Outcomes
  /\ statusRead \in StatusReads
  /\ durableLanded \in BOOLEAN
  /\ durableFailed \in BOOLEAN
  /\ provisionalObserved \in BOOLEAN
  /\ alreadyProcessed \in BOOLEAN
  /\ expiredProven \in BOOLEAN
  /\ refused \in BOOLEAN
  /\ fallbackAfterRefusal \in BOOLEAN
  /\ replacementSubmitted \in BOOLEAN

\* A fork-possible error never authorizes a replacement transaction.
NoDuplicateSubmitAfterProvisionalError == replacementSubmitted = FALSE

\* `expired` is only concluded with proven expiry + proven non-execution.
ExpiredOnlyWhenProvenNonExecution ==
  outcome = "expired" =>
    (expiredProven /\ statusRead = "not_found" /\ ~provisionalObserved /\ ~alreadyProcessed)

\* An already-processed send reply is landing evidence and never expires.
AlreadyProcessedBlocksExpired == alreadyProcessed => outcome /= "expired"

\* Landed/failed are only booked from durable evidence.
LandedOnlyWithDurableEvidence == outcome = "landed" => durableLanded
FailedOnlyWithDurableEvidence == outcome = "failed" => durableFailed

\* Refused bytes never reach the read-pool fallback.
RefusalWithholdsReadPool == fallbackAfterRefusal = FALSE

====
