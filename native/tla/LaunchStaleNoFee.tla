---- MODULE LaunchStaleNoFee ----
\* Formal model of the launch-lane stale out-of-range no-fee EXIT
\*   engine/launch-position.ts  launchPositionExit (reason "stale-no-fee")
\*   engine/cycle/live-exit-evaluation.ts  launchExitEvaluation call site
\*
\* The exit fires ONLY when ALL hold:
\*   - enabled: the threshold is positive (`LAUNCH_STALE_EXIT_MINUTES > 0`,
\*     0 disables);
\*   - out-of-range: the position has a continuous `outOfRangeSince` anchor;
\*   - minimum duration: the OOR duration reached the configured threshold;
\*   - measured fees: current 1h fees are known from a measured datapi source;
\*   - fresh state: the pool state was freshly read this cycle (a cached or
\*     degraded zero-fee snapshot must not fire);
\*   - dust fees: measured 1h fees are at or below the $0.01 dust floor;
\*   - priority: no higher-priority launch rule (timebox > volume-decay >
\*     drawdown > fee-IL) already claimed the exit.
\*
\* This is a DELIBERATE time-bounded exit for a stale out-of-range position
\* with measured near-zero fees. It is distinct from the runner `[net-bleed]`
\* rule (NetBleed.tla / RunnerDipLifecycle.tla): those invariants remain
\* unchanged and still forbid unfilled above-range fee-velocity closes.
\*
\* Switches (one defect each, all TRUE = fixed production gate):
\*   HonestEnabled      FALSE = disabled threshold can fire
\*   HonestOutOfRange   FALSE = in-range position can fire
\*   HonestMinDuration  FALSE = within-grace OOR position can fire
\*   HonestMeasured     FALSE = unmeasured/unknown fees can fire
\*   HonestFresh        FALSE = stale/cached pool state can fire
\*   HonestDust         FALSE = healthy non-dust fees can fire
\*   HonestPriority     FALSE = stale-no-fee preempts a higher-priority exit
\*
\* Run:
\*   bunx everystate -config LaunchStaleNoFeeFixed.cfg LaunchStaleNoFee.tla
\*   ... (every .cfg under native/tla is registered in scripts/tla-verify.sh)

EXTENDS Naturals, TLC

CONSTANTS
  MaxClock,
  MinOor,
  HonestEnabled,
  HonestOutOfRange,
  HonestMinDuration,
  HonestMeasured,
  HonestFresh,
  HonestDust,
  HonestPriority

Closures == {"none", "stale-no-fee", "higher-priority"}

VARIABLES
  oorAge,
  enabled,
  outOfRange,
  measured,
  stateFresh,
  feesDust,
  higherPriorityDue,
  closedBy

vars == <<oorAge, enabled, outOfRange, measured, stateFresh, feesDust,
          higherPriorityDue, closedBy>>

Init ==
  /\ oorAge = 0
  /\ enabled \in BOOLEAN
  /\ outOfRange \in BOOLEAN
  /\ measured \in BOOLEAN
  /\ stateFresh \in BOOLEAN
  /\ feesDust \in BOOLEAN
  /\ higherPriorityDue \in BOOLEAN
  /\ closedBy = "none"

\* Time advances (bounded so the state space is finite).
Tick ==
  /\ closedBy = "none"
  /\ oorAge < MaxClock
  /\ oorAge' = oorAge + 1
  /\ UNCHANGED
      <<enabled, outOfRange, measured, stateFresh, feesDust,
        higherPriorityDue, closedBy>>

EnabledGate == IF HonestEnabled THEN enabled ELSE TRUE
OutOfRangeGate == IF HonestOutOfRange THEN outOfRange ELSE TRUE
MinDurationGate == IF HonestMinDuration THEN oorAge >= MinOor ELSE TRUE
MeasuredGate == IF HonestMeasured THEN measured ELSE TRUE
FreshGate == IF HonestFresh THEN stateFresh ELSE TRUE
DustGate == IF HonestDust THEN feesDust ELSE TRUE
PriorityGate == IF HonestPriority THEN ~higherPriorityDue ELSE TRUE

\* The launch `[launch-stale-no-fee]` EXIT transition. Every gate must pass;
\* in the fixed build this is the conjunction of enabled + OOR anchor +
\* matured duration + measured fees + fresh state + dust fees + priority.
StaleNoFeeClose ==
  /\ closedBy = "none"
  /\ EnabledGate
  /\ OutOfRangeGate
  /\ MinDurationGate
  /\ MeasuredGate
  /\ FreshGate
  /\ DustGate
  /\ PriorityGate
  /\ closedBy' = "stale-no-fee"
  /\ UNCHANGED
      <<oorAge, enabled, outOfRange, measured, stateFresh, feesDust,
        higherPriorityDue>>

\* A higher-priority launch lifecycle exit (timebox/volume-decay/drawdown/
\* fee-IL) fires first when due.
HigherPriorityClose ==
  /\ closedBy = "none"
  /\ higherPriorityDue
  /\ closedBy' = "higher-priority"
  /\ UNCHANGED
      <<oorAge, enabled, outOfRange, measured, stateFresh, feesDust,
        higherPriorityDue>>

Stutter == UNCHANGED vars

Next == Tick \/ StaleNoFeeClose \/ HigherPriorityClose \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ oorAge \in 0..MaxClock
  /\ enabled \in BOOLEAN
  /\ outOfRange \in BOOLEAN
  /\ measured \in BOOLEAN
  /\ stateFresh \in BOOLEAN
  /\ feesDust \in BOOLEAN
  /\ higherPriorityDue \in BOOLEAN
  /\ closedBy \in Closures

\* Disabled (threshold 0) never closes via stale-no-fee.
StaleNoFeeRequiresEnabled ==
  closedBy = "stale-no-fee" => enabled

\* In-range positions never close via stale-no-fee.
StaleNoFeeRequiresOutOfRange ==
  closedBy = "stale-no-fee" => outOfRange

\* Within-grace OOR positions never close via stale-no-fee.
StaleNoFeeRespectsMinOorDuration ==
  closedBy = "stale-no-fee" => oorAge >= MinOor

\* Unmeasured/unknown/non-datapi fees never close via stale-no-fee.
StaleNoFeeRequiresMeasuredFees ==
  closedBy = "stale-no-fee" => measured

\* Stale/cached pool state never closes via stale-no-fee.
StaleNoFeeRequiresFreshState ==
  closedBy = "stale-no-fee" => stateFresh

\* Healthy fees above the dust floor never close via stale-no-fee.
StaleNoFeeImpliesDustFees ==
  closedBy = "stale-no-fee" => feesDust

\* Existing launch rules (timebox > decay > drawdown > fee-IL) retain
\* precedence over stale-no-fee.
StaleNoFeeYieldsToHigherPriority ==
  closedBy = "stale-no-fee" => ~higherPriorityDue

====
