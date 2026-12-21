---- MODULE FeeDecayExit ----
\* Formal model of the normal-lane 1h fee-decay EXIT (#575)
\*   engine/fee-decay-exit.ts  feeDecayExitFires / updateFeeDecayPeak
\*   engine/cycle/live-exit-evaluation.ts  checkFeeDecayExit
\*
\* The exit fires only when ALL hold:
\*   - enabled, normal lane (launch/hot-window excluded), measured datapi fees;
\*   - minimum age met (clock >= MinAge);
\*   - a strictly positive observed peak (peakFees > 0; zero-fee start-up /
\*     dust windows never fire);
\*   - current 1h fees strictly below DecayPct% of the peak
\*     (currentFees * 100 < peakFees * DecayPct);
\*   - hold-bias does not suppress it (suppression applies only when holdBias
\*     is enabled AND the position is in range AND not materially underwater).
\*
\* Peaks are tracked from post-entry observations only: Observe may raise the
\* peak with a measured current print and preserves it otherwise; there is no
\* historical seed.
\*
\* Exit precedence: capital protection is evaluated before the fee-decay
\* rule. With HonestCapitalPriority, a due capital exit always closes and
\* fee-decay never preempts it; the buggy priority switch lets fee-decay fire
\* while capital is due (FeeDecayNeverPreemptsCapital must fail).
\*
\* Switches (all TRUE = fixed production gate; each FALSE is one negative
\* control):
\*   HonestEnabled          FALSE = disabled gate can fire
\*   HonestMeasured         FALSE = unmeasured fees can fire
\*   HonestNormalLane       FALSE = launch/hot-window lanes can fire
\*   HonestPositivePeak     FALSE = unknown/zero peak can fire
\*   HonestMinAge           FALSE = premature start-up window can fire
\*   HonestDecay            FALSE = non-decayed current fees can fire
\*   HonestHoldBias         FALSE = hold-bias suppression ignored
\*   HonestCapitalPriority  FALSE = fee-decay preempts due capital exit
\*
\* Run:
\*   bunx everystate -config FeeDecayExitFixed.cfg FeeDecayExit.tla
\*   bunx everystate -config FeeDecayExitUnmeasuredBuggy.cfg FeeDecayExit.tla
\*   ... (every .cfg under native/tla is registered in scripts/tla-verify.sh)

EXTENDS Naturals, TLC

CONSTANTS
  MaxClock,
  MinAge,
  MaxFees,
  DecayPct,
  HonestEnabled,
  HonestMeasured,
  HonestNormalLane,
  HonestPositivePeak,
  HonestMinAge,
  HonestDecay,
  HonestHoldBias,
  HonestCapitalPriority

VARIABLES
  clock,
  enabled,
  normalLane,
  measured,
  currentFees,
  peakFees,
  holdBias,
  inRange,
  underwater,
  capitalDue,
  feeDecayClosed,
  capitalClosed

vars ==
  <<clock, enabled, normalLane, measured, currentFees, peakFees,
    holdBias, inRange, underwater, capitalDue, feeDecayClosed, capitalClosed>>

Init ==
  /\ clock = 0
  /\ enabled \in BOOLEAN
  /\ normalLane \in BOOLEAN
  /\ measured \in BOOLEAN
  /\ currentFees \in 0..MaxFees
  /\ peakFees = 0
  /\ holdBias \in BOOLEAN
  /\ inRange \in BOOLEAN
  /\ underwater \in BOOLEAN
  /\ capitalDue \in BOOLEAN
  /\ feeDecayClosed = FALSE
  /\ capitalClosed = FALSE

\* Advance the decision clock and take a new fee observation. A measured
\* reading raises the observed peak monotonically; an unmeasured reading
\* leaves the peak unchanged (fail-closed, no lookahead).
Observe ==
  /\ ~feeDecayClosed
  /\ ~capitalClosed
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ currentFees' \in 0..MaxFees
  /\ measured' \in BOOLEAN
  /\ peakFees' = IF measured' /\ currentFees' > peakFees THEN currentFees' ELSE peakFees
  /\ UNCHANGED
      <<enabled, normalLane, holdBias, inRange, underwater, capitalDue,
        feeDecayClosed, capitalClosed>>

EnabledGate == IF HonestEnabled THEN enabled ELSE TRUE
MeasuredGate == IF HonestMeasured THEN measured ELSE TRUE
NormalLaneGate == IF HonestNormalLane THEN normalLane ELSE TRUE
PeakGate == IF HonestPositivePeak THEN peakFees > 0 ELSE TRUE
MinAgeGate == IF HonestMinAge THEN clock >= MinAge ELSE TRUE
HoldBiasGate ==
  IF HonestHoldBias THEN ~(holdBias /\ inRange /\ ~underwater) ELSE TRUE

\* Strict decay comparison; the buggy positive-peak switch allows a zero
\* peak to close (so the positive-peak invariant is the only one it breaks)
\* while still requiring genuine decay for positive peaks.
DecayComparison ==
  IF HonestDecay THEN
    IF HonestPositivePeak THEN
      currentFees * 100 < peakFees * DecayPct
    ELSE
      peakFees = 0 \/ currentFees * 100 < peakFees * DecayPct
  ELSE TRUE

FeeDecayWouldFire ==
  /\ EnabledGate
  /\ MeasuredGate
  /\ NormalLaneGate
  /\ PeakGate
  /\ MinAgeGate
  /\ DecayComparison
  /\ HoldBiasGate

FeeDecayClose ==
  /\ ~feeDecayClosed
  /\ ~capitalClosed
  /\ FeeDecayWouldFire
  /\ (IF HonestCapitalPriority THEN ~capitalDue ELSE TRUE)
  /\ feeDecayClosed' = TRUE
  /\ UNCHANGED
      <<clock, enabled, normalLane, measured, currentFees, peakFees,
        holdBias, inRange, underwater, capitalDue, capitalClosed>>

\* Capital-protection exit: always available while capital is due; only the
\* buggy priority switch makes it wait for fee-decay's gates.
CapitalClose ==
  /\ capitalDue
  /\ ~capitalClosed
  /\ ~feeDecayClosed
  /\ (IF HonestCapitalPriority THEN TRUE ELSE ~FeeDecayWouldFire)
  /\ capitalClosed' = TRUE
  /\ UNCHANGED
      <<clock, enabled, normalLane, measured, currentFees, peakFees,
        holdBias, inRange, underwater, capitalDue, feeDecayClosed>>

Stutter == UNCHANGED vars

Next == Observe \/ FeeDecayClose \/ CapitalClose \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ clock \in 0..MaxClock
  /\ enabled \in BOOLEAN
  /\ normalLane \in BOOLEAN
  /\ measured \in BOOLEAN
  /\ currentFees \in 0..MaxFees
  /\ peakFees \in 0..MaxFees
  /\ holdBias \in BOOLEAN
  /\ inRange \in BOOLEAN
  /\ underwater \in BOOLEAN
  /\ capitalDue \in BOOLEAN
  /\ feeDecayClosed \in BOOLEAN
  /\ capitalClosed \in BOOLEAN

FeeDecayRequiresEnabled == feeDecayClosed => enabled

FeeDecayRequiresMeasured == feeDecayClosed => measured

FeeDecayNormalLaneOnly == feeDecayClosed => normalLane

FeeDecayRequiresPositivePeak == feeDecayClosed => peakFees > 0

FeeDecayRespectsMinAge == feeDecayClosed => clock >= MinAge

FeeDecayImpliesDecayed ==
  feeDecayClosed => (peakFees = 0 \/ currentFees * 100 < peakFees * DecayPct)

FeeDecayHoldBiasSuppressed ==
  feeDecayClosed => ~(holdBias /\ inRange /\ ~underwater)

FeeDecayNeverPreemptsCapital == feeDecayClosed => ~capitalDue

CapitalExitOnlyWhenDue == capitalClosed => capitalDue

ClosuresExclusive == ~(feeDecayClosed /\ capitalClosed)

====
