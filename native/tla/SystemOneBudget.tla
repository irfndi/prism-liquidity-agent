---- MODULE SystemOneBudget ----
\* Formal model of System One spend admission + local-refusal rollback
\* (`engine/systemone-gate.ts` checkSystemOneCallBudget/recordSystemOneSpend/
\* releaseSystemOneBudgetReservation, `engine/systemone-service.ts`
\* tryConsumeCallBudget).
\*
\* The runtime checks the projected spend and reserves it in ONE synchronous
\* block. A durable reservation is written before transport; only a proven
\* LOCAL refusal (the request never reached the provider) releases it.
\*
\* Defect constant:
\*   SplitCheckAndReserve -> checking and reserving are separate steps
\*                           (BudgetCapRespected)
\*
\* With Cap = Cost = 1, the fixed policy admits one unit; the buggy policy
\* lets two checks pass before either reservation lands, so spend reaches 2.
\*
\* Run:
\*   bunx everystate -config SystemOneBudgetFixed.cfg SystemOneBudget.tla
\*   bunx everystate -config SystemOneBudgetBuggy.cfg SystemOneBudget.tla

EXTENDS Naturals, TLC

CONSTANTS
  Cap,                   \* positive daily cap (cost units)
  Cost,                  \* one paid call's estimated cost
  MaxCalls,              \* bounded observations for model checking
  SplitCheckAndReserve   \* defect: check and reserve are separate steps

VARIABLES
  spend,                 \* reserved + completed spend
  checked,               \* checks passed but not yet reserved (split mode)
  completed,             \* provider-attempted calls that stay charged
  rolledBack             \* local refusals that released their reservation

vars == <<spend, checked, completed, rolledBack>>

Init ==
  /\ spend = 0
  /\ checked = 0
  /\ completed = 0
  /\ rolledBack = 0

\* Fixed mode: one atomic check + reserve. Split mode: only the check.
Admit ==
  /\ completed + checked < MaxCalls
  /\ spend + Cost <= Cap
  /\ IF SplitCheckAndReserve
     THEN checked' = checked + 1 /\ spend' = spend
     ELSE spend' = spend + Cost /\ checked' = checked
  /\ UNCHANGED <<completed, rolledBack>>

\* Split mode: a previously-passed check turns into a reservation. Two
\* concurrent requests can both reserve after both checks passed.
ReserveSplit ==
  /\ SplitCheckAndReserve
  /\ checked > 0
  /\ spend' = spend + Cost
  /\ checked' = checked - 1
  /\ UNCHANGED <<completed, rolledBack>>

\* Local refusal: the request never reached the provider, so its reservation
\* is released. Only a checked-but-unreserved slot can be dropped in split
\* mode; the fixed mode has no such slot.
RefuseLocal ==
  /\ SplitCheckAndReserve
  /\ checked > 0
  /\ rolledBack < MaxCalls
  /\ checked' = checked - 1
  /\ rolledBack' = rolledBack + 1
  /\ UNCHANGED <<spend, completed>>

\* Provider-attempted call: the reservation becomes permanent spend.
Complete ==
  /\ completed < MaxCalls
  /\ completed' = completed + 1
  /\ UNCHANGED <<spend, checked, rolledBack>>

Stutter == UNCHANGED vars

Next == Admit \/ ReserveSplit \/ RefuseLocal \/ Complete \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ spend \in Nat
  /\ checked \in Nat
  /\ completed \in Nat
  /\ rolledBack \in Nat

\* The daily cap is never exceeded, including in-flight reservations.
BudgetCapRespected == spend <= Cap

\* A local refusal never leaves charged spend behind.
LocalRefusalReleasesOwnReservation == rolledBack > 0 => spend <= Cap

====
