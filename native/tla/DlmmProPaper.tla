---- MODULE DlmmProPaper ----
\* Formal model of the paper-only Meteora DLMM Pro policy:
\*   engine/venues/dlmm-pro-readonly.ts  activation / circuit-breaker access
\*     gate (`readEnterEligibility` / `poolEnterEligibility`) + scheduled-fee
\*     metrics
\*   engine/dlmm-pro-paper-service.ts   `isDlmmProPaperCandidate` /
\*     `hasOpenAccessState` / `evaluateDlmmProPaperLane` (fail-closed access,
\*     pre-activation rejection, nowMs fee evaluation)
\*   engine/cycle/scan-universe.ts      `refreshDlmmProPaperLane`:
\*     reset-generation capture before market observations, generation-checked
\*     conditional persistence, and close-failure entry suppression
\*   engine/db/paper.ts                 `resetDlmmProPaperBook` (atomic delete
\*     + generation bump) and `saveDlmmProPaperPositionIfResetGeneration`
\*
\* What is modeled (small bounded integers / booleans, MaxSteps bound):
\*
\*   1. Fail-closed access. The pool access observation is one of AccessStates
\*      ("open", "pre_activation", "unknown_access", "breaker_tripped",
\*      "withdrawals_locked"). Fixed entry admits only when AccessOpen (the
\*      TS gate requires active + known/reached activation + known/clear
\*      circuit breaker + eligible). Enter records a ghost if access was not
\*      open, so NoUnsafeEntry proves unknown access, pre-activation and a
\*      tripped/locked breaker can never enter.
\*
\*   2. Close-failure persistence blocks entry. `CloseFail` simulates a close
\*      whose DB write failed: the old open row remains persisted
\*      (`openRow = 1`) and `closeFailed = TRUE`. Fixed `Enter` requires both
\*      `openRow = 0` and `~closeFailed` (the TS path skips opening new
\*      entries whenever any close persistence failed). `CloseSucceed` is the
\*      only path that clears the row/failure state. FailedCloseBlocksEntry
\*      proves no entry was booked while a close failure was unresolved.
\*
\*   3. Reset race. A refresh captures generation G at refresh start
\*      (`StartRefresh`), awaits observations, then persists. `ResetBook`
\*      atomically deletes rows and bumps the generation to G+1
\*      (`resetDlmmProPaperBook`). Fixed `PersistRefresh` is guarded by
\*      `generation = refreshStartGen` inside the write transaction
\*      (`saveDlmmProPaperPositionIfResetGeneration`), so a stale refresh can
\*      only abort (`AbortRefresh`); the buggy build persists across a
\*      generation mismatch and resurrects the deleted row
\*      (`stalePersist = TRUE`). NoStaleResurrection proves pre-reset
\*      refreshes cannot resurrect deleted positions.
\*
\* Defect builds (each isolates exactly one invariant):
\*   IgnoreAccess = TRUE     TripBypass: access gate bypassed -> NoUnsafeEntry.
\*   CloseFailBug = TRUE     entry allowed while closeFailed -> FailedCloseBlocksEntry.
\*   ResetRaceBug = TRUE     persistence ignores generation mismatch -> NoStaleResurrection.
\*
\* Run:
\*   bunx everystate -config DlmmProPaperFixed.cfg DlmmProPaper.tla
\*   bunx everystate -config DlmmProPaperAccessBuggy.cfg DlmmProPaper.tla
\*   bunx everystate -config DlmmProPaperCloseFailBuggy.cfg DlmmProPaper.tla
\*   bunx everystate -config DlmmProPaperResetRaceBuggy.cfg DlmmProPaper.tla

EXTENDS Naturals, TLC

CONSTANTS
  MaxSteps,        \* bounded actions (state-space bound)
  MaxResets,       \* bounded resets (state-space bound)
  IgnoreAccess,    \* defect: access gate bypassed
  CloseFailBug,    \* defect: entry persisted after failed close
  ResetRaceBug     \* defect: stale refresh persists across reset

AccessStates == {"open", "pre_activation", "unknown_access", "breaker_tripped", "withdrawals_locked"}

AccessOpen(a) == a = "open"

VARIABLES
  access,              \* current observed DLMM Pro pool access state
  enteredUnsafe,       \* ghost: an entry was admitted with access closed
  openRow,             \* persisted position row (0/1; CloseFail leaves 1)
  closeFailed,         \* last close persistence failed and is unresolved
  enteredAfterCloseFail, \* ghost: an entry was persisted while closeFailed
  generation,          \* persisted reset generation
  rowExists,           \* paper book currently has the seeded position row
  refreshInFlight,     \* a paper refresh is awaiting observations / writing
  refreshStartGen,     \* generation captured before awaiting observations
  stalePersist,        \* ghost: a pre-reset refresh persisted after reset
  steps                \* bounded step counter

vars == <<access, enteredUnsafe, openRow, closeFailed, enteredAfterCloseFail,
          generation, rowExists, refreshInFlight, refreshStartGen,
          stalePersist, steps>>

Init ==
  /\ access = "open"
  /\ enteredUnsafe = FALSE
  /\ openRow = 1
  /\ closeFailed = FALSE
  /\ enteredAfterCloseFail = FALSE
  /\ generation = 0
  /\ rowExists = TRUE
  /\ refreshInFlight = FALSE
  /\ refreshStartGen = 0
  /\ stalePersist = FALSE
  /\ steps = 0

\* Pool access observation changes (pre-activation, unknown state, breaker, etc.).
SetAccess(a) ==
  /\ steps < MaxSteps
  /\ a \in AccessStates
  /\ access' = a
  /\ steps' = steps + 1
  /\ UNCHANGED <<enteredUnsafe, openRow, closeFailed, enteredAfterCloseFail,
                 generation, rowExists, refreshInFlight, refreshStartGen,
                 stalePersist>>

\* Close persisted successfully: the old row disappears and clears the failure.
CloseSucceed ==
  /\ steps < MaxSteps
  /\ openRow = 1
  /\ openRow' = 0
  /\ closeFailed' = FALSE
  /\ steps' = steps + 1
  /\ UNCHANGED <<access, enteredUnsafe, enteredAfterCloseFail, generation,
                 rowExists, refreshInFlight, refreshStartGen, stalePersist>>

\* Close persistence FAILED: the old open row stays persisted.
CloseFail ==
  /\ steps < MaxSteps
  /\ openRow = 1
  /\ closeFailed = FALSE
  /\ closeFailed' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<access, enteredUnsafe, openRow, enteredAfterCloseFail,
                 generation, rowExists, refreshInFlight, refreshStartGen,
                 stalePersist>>

\* New paper entry. Fixed build requires an open pool slot AND no unresolved
\* close failure; only CloseFailBug bypasses the close-failure block. Access
\* must be open unless IgnoreAccess bypasses it (and records the ghost).
Enter ==
  /\ steps < MaxSteps
  /\ (IgnoreAccess \/ AccessOpen(access))
  /\ ( \/ (openRow = 0 /\ ~closeFailed)
       \/ (CloseFailBug /\ closeFailed) )
  /\ openRow' = 1
  /\ enteredUnsafe' = (enteredUnsafe \/ (~AccessOpen(access)))
  /\ enteredAfterCloseFail' = (enteredAfterCloseFail \/ closeFailed)
  /\ steps' = steps + 1
  /\ UNCHANGED <<access, closeFailed, generation, rowExists,
                 refreshInFlight, refreshStartGen, stalePersist>>

\* Refresh starts and captures the persisted reset generation BEFORE awaiting
\* market observations.
StartRefresh ==
  /\ steps < MaxSteps
  /\ ~refreshInFlight
  /\ refreshInFlight' = TRUE
  /\ refreshStartGen' = generation
  /\ steps' = steps + 1
  /\ UNCHANGED <<access, enteredUnsafe, openRow, closeFailed,
                 enteredAfterCloseFail, generation, rowExists, stalePersist>>

\* `prism dlmm-pro-paper reset`: atomic delete + generation bump, can land
\* while a refresh is in flight.
ResetBook ==
  /\ steps < MaxSteps
  /\ generation < MaxResets
  /\ generation' = generation + 1
  /\ rowExists' = FALSE
  /\ steps' = steps + 1
  /\ UNCHANGED <<access, enteredUnsafe, openRow, closeFailed,
                 enteredAfterCloseFail, refreshInFlight, refreshStartGen,
                 stalePersist>>

\* Refresh writes its evaluated rows. Fixed build checks the generation inside
\* the write transaction and is disabled when a reset intervened; the buggy
\* build ignores the generation check and resurrects the row.
PersistRefresh ==
  /\ steps < MaxSteps
  /\ refreshInFlight
  /\ (ResetRaceBug \/ generation = refreshStartGen)
  /\ rowExists' = TRUE
  /\ stalePersist' = (stalePersist \/ (generation /= refreshStartGen))
  /\ refreshInFlight' = FALSE
  /\ steps' = steps + 1
  /\ UNCHANGED <<access, enteredUnsafe, openRow, closeFailed,
                 enteredAfterCloseFail, generation, refreshStartGen>>

\* Fixed build aborts the stale refresh after detecting the generation change.
AbortRefresh ==
  /\ steps < MaxSteps
  /\ refreshInFlight
  /\ generation /= refreshStartGen
  /\ refreshInFlight' = FALSE
  /\ steps' = steps + 1
  /\ UNCHANGED <<access, enteredUnsafe, openRow, closeFailed,
                 enteredAfterCloseFail, generation, rowExists,
                 refreshStartGen, stalePersist>>

Stutter == UNCHANGED vars

Next ==
  \/ \E a \in AccessStates: SetAccess(a)
  \/ CloseSucceed
  \/ CloseFail
  \/ Enter
  \/ StartRefresh
  \/ ResetBook
  \/ PersistRefresh
  \/ AbortRefresh
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ access \in AccessStates
  /\ enteredUnsafe \in BOOLEAN
  /\ openRow \in {0, 1}
  /\ closeFailed \in BOOLEAN
  /\ enteredAfterCloseFail \in BOOLEAN
  /\ generation \in Nat
  /\ rowExists \in BOOLEAN
  /\ refreshInFlight \in BOOLEAN
  /\ refreshStartGen \in Nat
  /\ stalePersist \in BOOLEAN
  /\ steps \in Nat

\* Unknown access, pre-activation, a tripped breaker, or locked withdrawals can
\* never enter (fixed build requires AccessOpen unless the access bug bypasses).
NoUnsafeEntry == enteredUnsafe = FALSE

\* A failed close persistence blocks new entries until the close succeeds.
FailedCloseBlocksEntry == enteredAfterCloseFail = FALSE

\* A refresh started before a reset (stale generation) can never persist a row
\* after the reset deleted the book.
NoStaleResurrection == stalePersist = FALSE

====
