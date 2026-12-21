---- MODULE CircuitBreakerOwnership ----
\* Formal model of `CircuitBreaker` half-open trial ownership in
\* `engine/adapter-retry.ts` (#738).
\*
\* Concrete executions may overlap: an execution started while CLOSED can
\* finish after the breaker opened and later entered HALF_OPEN. Only the
\* execution that owns the active HALF_OPEN trial may clear it. The defect
\* constant models the old unconditional `Effect.ensuring` that let any
\* finishing execution clear the trial flag (including a stale non-retriable
\* failure that left the breaker HALF_OPEN), allowing a second concurrent
\* HALF_OPEN probe.
\*
\* Variables:
\*   breaker            "closed" | "open" | "half"
\*   strikes            consecutive retriable failures (0..)
\*   activeTrialOwner   0 = no half-open trial, 1..N = owning execution
\*   status[e]          "idle" | "running" | "done"
\*   role[e]            "none" | "closed" | "half" (admission state)
\*
\* Run:
\*   bunx everystate -config CircuitBreakerOwnershipFixed.cfg CircuitBreakerOwnership.tla
\*   bunx everystate -config CircuitBreakerOwnershipBuggy.cfg CircuitBreakerOwnership.tla

EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  N,                              \* number of concurrent executions
  Threshold,                      \* consecutive failures that open the breaker
  StaleCompletionClearsTrial      \* defect: any completion clears the trial flag

Executions == 1..N
BreakerStates == {"closed", "open", "half"}
Statuses == {"idle", "running", "done"}
Roles == {"none", "closed", "half"}
Results == {"success", "retriable", "nonRetriable"}

VARIABLES
  breaker,
  strikes,
  activeTrialOwner,
  status,
  role

vars == <<breaker, strikes, activeTrialOwner, status, role>>

Init ==
  /\ breaker = "closed"
  /\ strikes = 0
  /\ activeTrialOwner = 0
  /\ status = [e \in Executions |-> "idle"]
  /\ role = [e \in Executions |-> "none"]

\* An execution admitted while closed may keep running across OPEN/HALF_OPEN.
StartClosed(e) ==
  /\ status[e] = "idle"
  /\ breaker = "closed"
  /\ status' = [status EXCEPT ![e] = "running"]
  /\ role' = [role EXCEPT ![e] = "closed"]
  /\ UNCHANGED <<breaker, strikes, activeTrialOwner>>

\* Exactly one half-open probe may be admitted while no owner is active.
StartHalf(e) ==
  /\ status[e] = "idle"
  /\ breaker = "half"
  /\ activeTrialOwner = 0
  /\ status' = [status EXCEPT ![e] = "running"]
  /\ role' = [role EXCEPT ![e] = "half"]
  /\ activeTrialOwner' = e
  /\ UNCHANGED <<breaker, strikes>>

\* Completing an execution applies its outcome and releases the half-open trial
\* only when this execution owns it (unless the modeled defect clears it).
Complete(e, result) ==
  /\ status[e] = "running"
  /\ status' = [status EXCEPT ![e] = "done"]
  /\ role' = role
  /\ activeTrialOwner' =
        IF role[e] = "half" \/ StaleCompletionClearsTrial THEN 0 ELSE activeTrialOwner
  /\ breaker' =
        CASE result = "success" -> "closed"
          [] result = "retriable" ->
               IF strikes + 1 >= Threshold THEN "open" ELSE breaker
          [] OTHER -> breaker
  /\ strikes' =
        CASE result = "success" -> 0
          [] result = "retriable" -> strikes + 1
          [] OTHER -> strikes

\* Time elapsed after opening moves the breaker to HALF_OPEN; an existing
\* active trial owner (if any) is preserved until that owner finishes.
TimeoutPass ==
  /\ breaker = "open"
  /\ breaker' = "half"
  /\ UNCHANGED <<strikes, activeTrialOwner, status, role>>

Stutter == UNCHANGED vars

Next ==
  \/ \E e \in Executions: StartClosed(e)
  \/ \E e \in Executions: StartHalf(e)
  \/ \E e \in Executions, r \in Results: Complete(e, r)
  \/ TimeoutPass
  \/ Stutter

Spec == Init /\ [][Next]_vars

HalfOpenRunning ==
  {e \in Executions: status[e] = "running" /\ role[e] = "half"}

TypeInvariant ==
  /\ breaker \in BreakerStates
  /\ strikes \in 0..(N + Threshold)
  /\ activeTrialOwner \in 0..N
  /\ status \in [Executions -> Statuses]
  /\ role \in [Executions -> Roles]

\* At most one HALF_OPEN probe may be in flight at any time. A stale pre-open
\* execution clearing another trial's ownership is the defect that violates it.
HalfOpenSingleProbe == Cardinality(HalfOpenRunning) <= 1

\* The recorded owner always names a running HALF_OPEN execution when non-zero.
ActiveOwnerTracksTrial ==
  activeTrialOwner = 0
  \/ (status[activeTrialOwner] = "running" /\ role[activeTrialOwner] = "half")
====
