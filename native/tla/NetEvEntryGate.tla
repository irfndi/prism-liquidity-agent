---- MODULE NetEvEntryGate ----
\* Formal model of the unified Net-EV entry gate (PR #1319 Wave 5) beside
\* active-position EXIT sovereignty:
\*   engine/net-ev-entry.ts  scoreNetEvEntry
\*   engine/cycle/entry-economic-gates.ts  evaluateNetEvEntryGate
\*   engine/risk-service.ts  evaluateRisk gate 1 (EXIT always approved first)
\*
\* The ENTER gate allows an entry only when ALL of these hold (measured
\* inputs only, fail-closed):
\*   - expected fees, expected IL and round-trip cost are all measured
\*     (unknown inputs fail closed as `unknown-ev`);
\*   - netEvUsd = expectedFeesUsd - expectedIlUsd - roundTripCostUsd >= MinNet;
\*   - fee/cost ratio = expectedFeesUsd / roundTripCostUsd >= MinRatio
\*     (cost > 0 in the model so the ratio check cross-multiplies cleanly).
\*
\* Net-EV is strictly ENTER-only: an open position needing EXIT is never
\* suppressed by an unknown or negative Net-EV verdict (capital protection
\* precedes every ENTER gate).
\*
\* Switches (all FALSE = fixed production gate; each TRUE isolates exactly
\* one negative control):
\*   AllowUnknownEnter      TRUE = unknown fee/IL/cost inputs may ENTER
\*                          (UnknownNeverEnters fails)
\*   AllowNegativeEvEnter   TRUE = negative Net-EV may ENTER
\*                          (NegativeEvNeverEnters fails)
\*   BlockExitOnNetEv       TRUE = unknown/negative Net-EV suppresses a due EXIT
\*                          (ExitNeverBlockedByNetEv fails)
\*
\* Run:
\*   bunx everystate -config NetEvEntryGateFixed.cfg NetEvEntryGate.tla
\*   bunx everystate -config NetEvEntryGateUnknownBuggy.cfg NetEvEntryGate.tla
\*   bunx everystate -config NetEvEntryGateNegativeEvBuggy.cfg NetEvEntryGate.tla
\*   bunx everystate -config NetEvEntryGateExitBlockedBuggy.cfg NetEvEntryGate.tla

EXTENDS Naturals, TLC

CONSTANTS
  MaxVal,                \* bounded fees/IL/cost values
  MinNet,                \* NET_EV_MIN_USD (>= 0 in the modeled configs)
  MinRatio,              \* NET_EV_MIN_FEE_TO_COST_RATIO (positive integer ratio)
  AllowUnknownEnter,     \* defect: unknown inputs may enter
  AllowNegativeEvEnter,  \* defect: negative Net-EV may enter
  BlockExitOnNetEv       \* defect: Net-EV gate suppresses a due EXIT

VARIABLES
  open,                \* a position is currently open
  exitNeeded,          \* the open position needs EXIT
  fees,                \* expected fee capture USD (0..MaxVal)
  il,                  \* expected IL USD (0..MaxVal)
  cost,                \* measured round-trip cost USD (1..MaxVal, cost > 0)
  feesKnown,           \* expected fee capture measured
  ilKnown,             \* expected IL measured
  costKnown,           \* round-trip cost measured
  enteredWithUnknown,  \* ghost: ENTER allowed with unmeasured inputs
  enteredNegativeEv,   \* ghost: ENTER allowed with negative Net-EV (minNet >= 0)
  enteredLowRatio,     \* ghost: ENTER allowed below the fee/cost ratio floor
  exitAttempted,       \* ghost: EXIT emitted and approved
  exitSuppressed       \* ghost: Net-EV suppressed a due EXIT

vars ==
  <<open, exitNeeded, fees, il, cost, feesKnown, ilKnown, costKnown,
    enteredWithUnknown, enteredNegativeEv, enteredLowRatio, exitAttempted,
    exitSuppressed>>

Known == feesKnown /\ ilKnown /\ costKnown

NetEv == fees - il - cost

PassesNet == NetEv >= MinNet

PassesRatio == fees >= cost * MinRatio

KnownGate == IF AllowUnknownEnter THEN TRUE ELSE Known

NetGate == IF AllowNegativeEvEnter THEN TRUE ELSE PassesNet

EnterAllowed == KnownGate /\ NetGate /\ PassesRatio

Init ==
  /\ open \in BOOLEAN
  /\ exitNeeded \in BOOLEAN
  /\ fees \in 0..MaxVal
  /\ il \in 0..MaxVal
  /\ cost \in 1..MaxVal
  /\ feesKnown \in BOOLEAN
  /\ ilKnown \in BOOLEAN
  /\ costKnown \in BOOLEAN
  /\ enteredWithUnknown = FALSE
  /\ enteredNegativeEv = FALSE
  /\ enteredLowRatio = FALSE
  /\ exitAttempted = FALSE
  /\ exitSuppressed = FALSE

\* Evaluate the ENTER candidate under the unified Net-EV gate. Fixed gate
\* fails closed on unknown inputs, rejects negative net EV and low fee/cost
\* ratio; each defect switch isolates one ghost counter.
EvaluateEnter ==
  /\ enteredWithUnknown' =
       (enteredWithUnknown \/ (EnterAllowed /\ ~Known))
  /\ enteredNegativeEv' =
       (enteredNegativeEv \/
          (EnterAllowed /\ Known /\ (MinNet >= 0) /\ (fees < il + cost)))
  /\ enteredLowRatio' =
       (enteredLowRatio \/
          (EnterAllowed /\ Known /\ ~PassesRatio))
  /\ UNCHANGED
       <<open, exitNeeded, fees, il, cost, feesKnown, ilKnown, costKnown,
         exitAttempted, exitSuppressed>>

\* Evaluate a due EXIT on the open position. Fixed: EXIT is always approved
\* regardless of Net-EV being unknown or negative. BlockExitOnNetEv models the
\* defect that lets the ENTER-only Net-EV gate suppress the EXIT.
EvaluateExit ==
  /\ open
  /\ exitNeeded
  /\ LET blockByNetEv == BlockExitOnNetEv /\ (~Known \/ ~PassesNet)
         allowed == ~blockByNetEv
     IN /\ exitAttempted' = (exitAttempted \/ allowed)
        /\ exitSuppressed' = (exitSuppressed \/ blockByNetEv)
        /\ open' = (IF allowed THEN FALSE ELSE open)
  /\ UNCHANGED
       <<exitNeeded, fees, il, cost, feesKnown, ilKnown, costKnown,
         enteredWithUnknown, enteredNegativeEv, enteredLowRatio>>

Stutter == UNCHANGED vars

Next == EvaluateEnter \/ EvaluateExit \/ Stutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ open \in BOOLEAN
  /\ exitNeeded \in BOOLEAN
  /\ fees \in 0..MaxVal
  /\ il \in 0..MaxVal
  /\ cost \in 1..MaxVal
  /\ feesKnown \in BOOLEAN
  /\ ilKnown \in BOOLEAN
  /\ costKnown \in BOOLEAN
  /\ enteredWithUnknown \in BOOLEAN
  /\ enteredNegativeEv \in BOOLEAN
  /\ enteredLowRatio \in BOOLEAN
  /\ exitAttempted \in BOOLEAN
  /\ exitSuppressed \in BOOLEAN

\* Missing/unmeasured fees, IL or cost always fails closed on ENTER.
\* Violated by AllowUnknownEnter = TRUE.
UnknownNeverEnters == enteredWithUnknown = FALSE

\* When MinNet >= 0 and expected fees cannot cover IL plus round-trip cost,
\* ENTER is never allowed. Violated by AllowNegativeEvEnter = TRUE.
NegativeEvNeverEnters == enteredNegativeEv = FALSE

\* When the fee/cost ratio falls below MinRatio, ENTER is never allowed.
LowRatioNeverEnters == enteredLowRatio = FALSE

\* Net-EV is strictly ENTER-only: a due EXIT on an open position is never
\* suppressed by an unknown or negative Net-EV verdict.
\* Violated by BlockExitOnNetEv = TRUE.
ExitNeverBlockedByNetEv == exitSuppressed = FALSE

====
