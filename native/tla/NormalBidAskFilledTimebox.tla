---- MODULE NormalBidAskFilledTimebox ----
\* Formal model of the normal-lane below-spot BidAsk FILLED-position time stop
\* (`NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS`, default 0 = off):
\*   engine/normal-bidask-lifecycle.ts
\*     filledTimeboxExitFires / evaluateNormalBidAskLifecycleExit
\*   Lean twin `filled_timebox_exit` + laws in
\*     native/lean/PrismFormal/Kernels.lean / Laws.lean
\*   Blood twin `normal_bidask_kernels.filled_timebox_exit`
\*
\* The decision is a pure function of (age, maxHold, filled, recovered), so the
\* model enumerates every state × verdict pair — an exhaustive proof over the
\* decision table, not a sampled test. Invariants:
\*
\*   1. DefaultOffInert            maxHold = 0 never exits (fully inert).
\*   2. UnfilledNeverExits         an unfilled bid never exits through this
\*                                 stop (the unfilled timebox owns it).
\*   3. RecoveredNeverExits        a bid recovered into/above its entry band
\*                                 never exits, however old.
\*   4. ExitAfterThreshold         an EXIT needs age ≥ maxHold.
\*   5. FilledTimeboxAgeMonotone   an older unrecovered filled bid never
\*                                 relaxes EXIT back to HOLD.
\*   6. DecisionMatchesTable       the state carries exactly the kernel verdict.
\*
\* Defect constants (each isolates exactly one invariant):
\*   AllowZeroMaxHoldBug  -> a 0 limit still exits (DefaultOffInert)
\*   AllowUnfilledBug     -> an unfilled bid exits (UnfilledNeverExits)
\*   AllowRecoveredBug    -> a recovered bid exits (RecoveredNeverExits)
\*   ExitWindowBug        -> only a narrow age window exits, so an older
\*                           unrecovered bid reverts to HOLD
\*                           (FilledTimeboxAgeMonotone)
\*
\* Run:
\*   bunx everystate -config NormalBidAskFilledTimeboxFixed.cfg NormalBidAskFilledTimebox.tla
\*   bunx everystate -config NormalBidAskFilledTimeboxOnFixed.cfg NormalBidAskFilledTimebox.tla
\*   ... (every .cfg under native/tla is registered in scripts/tla-verify.sh)

EXTENDS Naturals, TLC

CONSTANTS
  MaxAge,               \* modeled age horizon (cycles)
  MaxHold,              \* configured stop in cycles (0 = off)
  WindowSlack,          \* defect-only EXIT window width
  AllowZeroMaxHoldBug,  \* defect: a 0 limit still exits
  AllowUnfilledBug,     \* defect: an unfilled bid exits
  AllowRecoveredBug,    \* defect: a recovered bid exits
  ExitWindowBug         \* defect: EXIT relaxes to HOLD after a narrow window

VARIABLES
  age,                  \* deterministic position age
  filled,               \* persisted/observed fill evidence
  recovered,            \* active bin back in/above the entry band
  decision,             \* kernel verdict ("exit" | "hold")
  ageMonotone           \* the bounded age table is monotone for this config

vars == <<age, filled, recovered, decision, ageMonotone>>

Armed(maxHold) == maxHold > 0 \/ AllowZeroMaxHoldBug
FilledAllowed(isFilled) == isFilled \/ AllowUnfilledBug
RecoveredAllowed(isRecovered) == ~isRecovered \/ AllowRecoveredBug
WithinWindow(a, maxHold) == ~ExitWindowBug \/ a < maxHold + WindowSlack

\* The exact kernel gate: armed AND filled AND not recovered AND age reached
\* the limit (plus the defect-only age window).
Decide(a, maxHold, isFilled, isRecovered) ==
  IF Armed(maxHold) /\ FilledAllowed(isFilled) /\ RecoveredAllowed(isRecovered)
      /\ a >= maxHold /\ WithinWindow(a, maxHold)
  THEN "exit"
  ELSE "hold"

\* The whole bounded age table, quantified once per state so the negative
\* control can surface as a normal invariant violation.
MonotoneTable ==
  \A f \in BOOLEAN :
    \A r \in BOOLEAN :
      \A i \in 0..MaxAge :
        \A j \in 0..MaxAge :
          (i <= j /\ Decide(i, MaxHold, f, r) = "exit") =>
            Decide(j, MaxHold, f, r) = "exit"

Init ==
  /\ age \in 0..MaxAge
  /\ filled \in BOOLEAN
  /\ recovered \in BOOLEAN
  /\ decision = Decide(age, MaxHold, filled, recovered)
  /\ ageMonotone = MonotoneTable

Next == UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ age \in 0..MaxAge
  /\ filled \in BOOLEAN
  /\ recovered \in BOOLEAN
  /\ decision \in {"hold", "exit"}
  /\ ageMonotone \in BOOLEAN

\* 6. The state carries exactly the kernel verdict.
DecisionMatchesTable == decision = Decide(age, MaxHold, filled, recovered)

\* 1. Default-off inert: a 0 hold limit never exits.
DefaultOffInert == MaxHold = 0 => decision = "hold"

\* 2. An unfilled bid never exits through the filled stop.
UnfilledNeverExits == ~filled => decision = "hold"

\* 3. A bid that recovered into/above its band never exits.
RecoveredNeverExits == recovered => decision = "hold"

\* 4. An EXIT needs the age to reach the configured limit.
ExitAfterThreshold == decision = "exit" => age >= MaxHold

\* 5. Monotone in age: an older unrecovered filled bid never relaxes EXIT to
\*    HOLD, quantified over the whole bounded input table.
FilledTimeboxAgeMonotone == ageMonotone

====
