---- MODULE NetEvEntryGate ----
\* Formal model of the unified Net-EV entry gate (PR #1319 Wave 5) beside
\* active-position EXIT sovereignty:
\*   engine/net-ev-entry.ts  scoreNetEvEntry / buildBreakdown / minNetRejection / feeToCostRejection
\*   engine/cycle/entry-economic-gates.ts  evaluateNetEvEntryGate
\*   engine/risk-service.ts  evaluateRisk gate 1 (EXIT always approved first)
\*
\* The ENTER gate allows an entry only when ALL of these hold (measured
\* inputs only, fail-closed):
\*   - expected fees, expected IL and round-trip cost are all measured
\*     (unknown inputs fail closed as `unknown-ev`);
\*   - netEvUsd = expectedFeesUsd - expectedIlUsd - roundTripCostUsd >= MinNet;
\*   - fee/cost ratio = expectedFeesUsd / roundTripCostUsd >= MinRatio.
\*     cost = 0 is a measured zero-cost branch (buildBreakdown): the ratio is
\*     +Infinity when fees > 0 (ratio leg passes, net-EV floor still governs)
\*     and 0 when fees are also zero (ratio leg fails when MinRatio > 0);
\*     for cost > 0 the check cross-multiplies: fees >= cost * MinRatio.
\*
\* ENTER chains into a real open position, which then may need EXIT.
\* Net-EV is strictly ENTER-only: an open position needing EXIT is never
\* suppressed by an unknown, low-ratio or below-min Net-EV verdict (capital
\* protection precedes every ENTER gate).
\*
\* Switches (all FALSE = fixed production gate; each TRUE isolates exactly
\* one negative control):
\*   AllowUnknownEnter      TRUE = unknown fee/IL/cost inputs may ENTER
\*                          (UnknownNeverEnters fails)
\*   AllowBelowMinNetEnter  TRUE = Net-EV under MinNet may ENTER
\*                          (BelowMinNetNeverEnters fails)
\*   AllowLowRatioEnter     TRUE = fee/cost ratio under MinRatio may ENTER
\*                          (LowRatioNeverEnters fails)
\*   BlockExitOnNetEv       TRUE = unknown/below-min/low-ratio Net-EV suppresses
\*                          a due EXIT (ExitNeverBlockedByNetEv fails)
\*
\* Run:
\*   bunx everystate -config NetEvEntryGateFixed.cfg NetEvEntryGate.tla
\*   bunx everystate -config NetEvEntryGateUnknownBuggy.cfg NetEvEntryGate.tla
\*   bunx everystate -config NetEvEntryGateBelowMinNetBuggy.cfg NetEvEntryGate.tla
\*   bunx everystate -config NetEvEntryGateLowRatioBuggy.cfg NetEvEntryGate.tla
\*   bunx everystate -config NetEvEntryGateExitBlockedBuggy.cfg NetEvEntryGate.tla

EXTENDS Integers, TLC

CONSTANTS
  MaxVal,                \* bounded fees/IL/cost values (USD, 0..MaxVal)
  MinNet,                \* NET_EV_MIN_USD
  MinRatio,              \* NET_EV_MIN_FEE_TO_COST_RATIO (> 0)
  AllowUnknownEnter,     \* defect: unknown inputs may enter
  AllowBelowMinNetEnter, \* defect: Net-EV below MinNet may enter
  AllowLowRatioEnter,    \* defect: fee/cost ratio below MinRatio may enter
  BlockExitOnNetEv       \* defect: Net-EV gate suppresses a due EXIT

VARIABLES
  open,                \* a position is currently open
  exitNeeded,          \* the open position needs EXIT
  fees,                \* expected fee capture USD (0..MaxVal)
  il,                  \* expected IL USD (0..MaxVal)
  cost,                \* measured round-trip cost USD (0..MaxVal, 0 = measured zero)
  feesKnown,           \* expected fee capture measured
  ilKnown,             \* expected IL measured
  costKnown,           \* round-trip cost measured
  enteredWithUnknown,  \* ghost: ENTER allowed with unmeasured inputs
  enteredBelowMinNet,  \* ghost: ENTER allowed with Net-EV < MinNet
  enteredLowRatio,     \* ghost: ENTER allowed with fee/cost ratio < MinRatio
  exitSuppressed       \* ghost: Net-EV suppressed a due EXIT

vars ==
  <<open, exitNeeded, fees, il, cost, feesKnown, ilKnown, costKnown,
    enteredWithUnknown, enteredBelowMinNet, enteredLowRatio, exitSuppressed>>

Known == feesKnown /\ ilKnown /\ costKnown

NetEv == fees - il - cost

PassesNet == NetEv >= MinNet

\* Measured zero cost: +Infinity when fees > 0 (passes for any MinRatio), else
\* 0 (passes only when MinRatio <= 0). cost > 0: fees / cost >= MinRatio.
PassesRatio ==
  IF cost = 0
  THEN (fees > 0 \/ MinRatio <= 0)
  ELSE fees >= cost * MinRatio

KnownGate == IF AllowUnknownEnter THEN TRUE ELSE Known

NetGate == IF AllowBelowMinNetEnter THEN TRUE ELSE PassesNet

RatioGate == IF AllowLowRatioEnter THEN TRUE ELSE PassesRatio

EnterAllowed == KnownGate /\ NetGate /\ RatioGate

Init ==
  /\ open = FALSE
  /\ exitNeeded \in BOOLEAN
  /\ fees \in 0..MaxVal
  /\ il \in 0..MaxVal
  /\ cost \in 0..MaxVal
  /\ feesKnown \in BOOLEAN
  /\ ilKnown \in BOOLEAN
  /\ costKnown \in BOOLEAN
  /\ enteredWithUnknown = FALSE
  /\ enteredBelowMinNet = FALSE
  /\ enteredLowRatio = FALSE
  /\ exitSuppressed = FALSE

\* Evaluate the ENTER candidate under the unified Net-EV gate. An allowed
\* ENTER opens the position (open' = TRUE), chaining into EvaluateExit.
\* Fixed gate fails closed on unknown inputs, rejects below-MinNet net EV and
\* low fee/cost ratio; each defect switch isolates one ghost counter.
EvaluateEnter ==
  /\ ~open
  /\ LET allowed == EnterAllowed
     IN /\ open' = allowed
        /\ enteredWithUnknown' =
             (enteredWithUnknown \/ (allowed /\ ~Known))
        /\ enteredBelowMinNet' =
             (enteredBelowMinNet \/ (allowed /\ Known /\ ~PassesNet))
        /\ enteredLowRatio' =
             (enteredLowRatio \/ (allowed /\ Known /\ ~PassesRatio))
  /\ UNCHANGED
       <<exitNeeded, fees, il, cost, feesKnown, ilKnown, costKnown,
         exitSuppressed>>

\* Evaluate a due EXIT on the open position. Fixed: EXIT is always approved
\* regardless of Net-EV being unknown, below MinNet or low ratio.
\* BlockExitOnNetEv models the defect that lets the ENTER-only Net-EV gate
\* suppress the EXIT. (No exit-attempted counter: the fixed invariant is that
\* a suppressed exit never occurs.)
EvaluateExit ==
  /\ open
  /\ exitNeeded
  /\ LET blockByNetEv ==
          BlockExitOnNetEv /\ (~Known \/ ~PassesNet \/ ~PassesRatio)
         allowed == ~blockByNetEv
     IN /\ exitSuppressed' = (exitSuppressed \/ blockByNetEv)
        /\ open' = (IF allowed THEN FALSE ELSE open)
  /\ UNCHANGED
       <<exitNeeded, fees, il, cost, feesKnown, ilKnown, costKnown,
         enteredWithUnknown, enteredBelowMinNet, enteredLowRatio>>

Stutter == UNCHANGED vars

\* While the position is open, a fresh exit-time Net-EV view can be observed
\* with different measured inputs or unknown flags (the exit evaluation reads
\* current values, not the entry-time ones). The fixed gate ignores this view
\* on EXIT; BlockExitOnNetEv wrongly lets it suppress a due EXIT.
Reobserve ==
  /\ open
  /\ fees' \in 0..MaxVal
  /\ il' \in 0..MaxVal
  /\ cost' \in 0..MaxVal
  /\ feesKnown' \in BOOLEAN
  /\ ilKnown' \in BOOLEAN
  /\ costKnown' \in BOOLEAN
  /\ UNCHANGED
       <<open, exitNeeded, enteredWithUnknown, enteredBelowMinNet, enteredLowRatio,
         exitSuppressed>>

Next == EvaluateEnter \/ EvaluateExit \/ Reobserve \/ Stutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ open \in BOOLEAN
  /\ exitNeeded \in BOOLEAN
  /\ fees \in 0..MaxVal
  /\ il \in 0..MaxVal
  /\ cost \in 0..MaxVal
  /\ feesKnown \in BOOLEAN
  /\ ilKnown \in BOOLEAN
  /\ costKnown \in BOOLEAN
  /\ enteredWithUnknown \in BOOLEAN
  /\ enteredBelowMinNet \in BOOLEAN
  /\ enteredLowRatio \in BOOLEAN
  /\ exitSuppressed \in BOOLEAN

\* Missing/unmeasured fees, IL or cost always fails closed on ENTER
\* (`unknown-ev`). Violated by AllowUnknownEnter = TRUE.
UnknownNeverEnters == enteredWithUnknown = FALSE

\* When Net-EV is under MinNet, ENTER is never allowed (scoreNetEvEntry
\* rejects netEvUsd < minNetUsd). Violated by AllowBelowMinNetEnter = TRUE.
BelowMinNetNeverEnters == enteredBelowMinNet = FALSE

\* When the fee/cost ratio falls below MinRatio (including measured zero
\* cost with zero fees), ENTER is never allowed. Violated by AllowLowRatioEnter = TRUE.
LowRatioNeverEnters == enteredLowRatio = FALSE

\* Net-EV is strictly ENTER-only: a due EXIT on an open position is never
\* suppressed by an unknown, below-MinNet or low-ratio Net-EV verdict.
\* Violated by BlockExitOnNetEv = TRUE.
ExitNeverBlockedByNetEv == exitSuppressed = FALSE

====
