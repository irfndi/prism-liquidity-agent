---- MODULE Reshape ----
\* Formal model of the in-range redistribution ("reshape") trigger, matching
\* the live engine code:
\*   engine/rebalance-policy.ts  redistributionDue / planRedistribution /
\*     redistributionAnchorBinId
\*   engine/program.ts           maybeRedistributePosition (REBALANCE with the
\*     SAME lower/upper bounds; runner positions excluded elsewhere)
\*   native/lean/PrismFormal/Kernels.lean  reshapeDue (the inner predicate)
\*
\* The live trigger is ANCHOR-RELATIVE: a position redistributes when it is
\* in range, reshaping is enabled (triggerBins > 0), an anchor exists
\* (redistributionAnchorBinId, else the valuation anchor, else null → quiet),
\* the rebalance interval has elapsed, and
\*   |activeBinId - anchorBinId| >= triggerBins
\* (`redistributionDue`). The range bounds never move; a redistribution
\* re-stamps the anchor at the active bin (`redistributionAnchorBinId:
\* activeBinId` in the rebalance row update), so a second redistribution
\* requires a fresh trigger-sized move away from the NEW anchor.
\*
\* `planRedistribution` additionally flips the redeposit distribution to
\* "bidask" when within `flipBufferBins` of either bound (edge flip); that
\* distribution choice is modeled via lastDistribution/lastEdgeDist.
\*
\* `IgnoreAnchor = TRUE` models the regression this model was re-anchored
\* away from: measuring drift against the ORIGIN bin (the old model's
\* absolute `drift` from bin 0) instead of the anchor. After a redistribution
\* re-anchors at the active bin, the buggy guard still fires with
\* anchor-relative drift 0 and must violate RedistributeOnlyAtTrigger.
\*
\* Run:
\*   bunx everystate -config ReshapeFixed.cfg Reshape.tla
\*   bunx everystate -config ReshapeTriggerZero.cfg Reshape.tla
\*   bunx everystate -config ReshapeBuggy.cfg Reshape.tla

EXTENDS Naturals, Integers, TLC

CONSTANTS
  Trigger,       \* redistributionTriggerBins (0 disables redistribution)
  FlipBuffer,    \* redistributionFlipBufferBins (0 = never flip to bidask)
  IgnoreAnchor   \* defect: measure drift from the origin bin, not the anchor

\* Fixed model geometry (bins). The position range never moves
\* (reshape inside existing bounds); active can walk one bin past the range
\* to exercise the in-range guard.
LoBin == 0
HiBin == 6
MaxActive == 7
OriginBin == 0

Abs(x) == IF x < 0 THEN -x ELSE x

VARIABLES
  active,             \* current active bin
  anchor,             \* redistribution anchor bin (last range-establishing event)
  anchorPresent,      \* false when redistributionAnchorBinId / valuation anchor is null
  intervalSatisfied,  \* time since last rebalance >= redistributionMinIntervalMs
  lastDrift,          \* anchor-relative |active - anchor| at the last redistribution, -1 = never
  lastInRange,        \* active was inside [LoBin, HiBin] at the last redistribution
  lastAnchorPresent,  \* an anchor existed at the last redistribution
  lastEdgeDist,       \* distance to the nearest bound at the last redistribution
  lastDistribution    \* "preserved" | "bidask" chosen by planRedistribution

vars == <<active, anchor, anchorPresent, intervalSatisfied, lastDrift,
          lastInRange, lastAnchorPresent, lastEdgeDist, lastDistribution>>

Init ==
  /\ active \in 0..MaxActive
  /\ anchor \in 0..MaxActive
  /\ anchorPresent \in BOOLEAN
  /\ intervalSatisfied \in BOOLEAN
  /\ lastDrift = -1
  /\ lastInRange = TRUE
  /\ lastAnchorPresent = TRUE
  /\ lastEdgeDist = 0
  /\ lastDistribution = "preserved"

\* The market walks the active bin one bin per tick.
TickUp ==
  /\ active < MaxActive
  /\ active' = active + 1
  /\ UNCHANGED <<anchor, anchorPresent, intervalSatisfied, lastDrift,
                 lastInRange, lastAnchorPresent, lastEdgeDist, lastDistribution>>

TickDown ==
  /\ 0 < active
  /\ active' = active - 1
  /\ UNCHANGED <<anchor, anchorPresent, intervalSatisfied, lastDrift,
                 lastInRange, lastAnchorPresent, lastEdgeDist, lastDistribution>>

\* The rebalance interval elapses (redistributionMinIntervalMs).
IntervalElapses ==
  /\ ~intervalSatisfied
  /\ intervalSatisfied' = TRUE
  /\ UNCHANGED <<active, anchor, anchorPresent, lastDrift, lastInRange,
                 lastAnchorPresent, lastEdgeDist, lastDistribution>>

\* Anchor availability: a row can lose/acquire its redistribution anchor
\* (redistributionAnchorBinId falls back to valuationAnchorBinId else null).
LoseAnchor ==
  /\ anchorPresent
  /\ anchorPresent' = FALSE
  /\ UNCHANGED <<active, anchor, intervalSatisfied, lastDrift, lastInRange,
                 lastAnchorPresent, lastEdgeDist, lastDistribution>>

GainAnchor ==
  /\ ~anchorPresent
  /\ anchorPresent' = TRUE
  /\ anchor' = active
  /\ UNCHANGED <<active, intervalSatisfied, lastDrift, lastInRange,
                 lastAnchorPresent, lastEdgeDist, lastDistribution>>

AnchorDrift == Abs(active - anchor)
OriginDrift == Abs(active - OriginBin)
GuardDrift == IF IgnoreAnchor THEN OriginDrift ELSE AnchorDrift
EdgeDist ==
  IF active - LoBin <= HiBin - active
  THEN active - LoBin
  ELSE HiBin - active

\* Redistribution (`redistributionDue` + `planRedistribution`): interval met,
\* anchor present, trigger enabled, in range, and anchor-relative drift at or
\* above the trigger. Re-stamps the anchor at the active bin (same bounds);
\* flips the distribution to "bidask" within FlipBuffer of an edge.
Redistribute ==
  /\ intervalSatisfied
  /\ anchorPresent
  /\ 0 < Trigger
  /\ LoBin <= active /\ active <= HiBin
  /\ Trigger <= GuardDrift
  /\ anchor' = active
  /\ intervalSatisfied' = FALSE
  /\ lastDrift' = AnchorDrift
  /\ lastInRange' = TRUE
  /\ lastAnchorPresent' = anchorPresent
  /\ lastEdgeDist' = EdgeDist
  /\ lastDistribution' =
       IF FlipBuffer > 0 /\ EdgeDist <= FlipBuffer THEN "bidask" ELSE "preserved"
  /\ UNCHANGED <<active, anchorPresent>>

Next == TickUp \/ TickDown \/ IntervalElapses \/ LoseAnchor \/ GainAnchor
        \/ Redistribute

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ active \in 0..MaxActive
  /\ anchor \in 0..MaxActive
  /\ anchorPresent \in BOOLEAN
  /\ intervalSatisfied \in BOOLEAN
  /\ lastDrift \in -1..MaxActive
  /\ lastInRange \in BOOLEAN
  /\ lastAnchorPresent \in BOOLEAN
  /\ lastEdgeDist \in 0..MaxActive
  /\ lastDistribution \in {"preserved", "bidask"}

\* I1. Anchor-relative trigger: a redistribution only fires once
\* |active - anchor| has reached the trigger. Violated by IgnoreAnchor = TRUE.
RedistributeOnlyAtTrigger ==
  lastDrift = -1 \/ Trigger <= lastDrift

\* I2. In range only (redistributionDue's lower/upper check).
RedistributeOnlyInRange ==
  lastDrift = -1 \/ lastInRange

\* I3. Null anchor stays quiet (redistributionDue's anchorPresent guard).
RedistributionRequiresAnchor ==
  lastDrift = -1 \/ lastAnchorPresent

\* I4. Trigger 0 disables redistribution entirely.
TriggerZeroNeverRedistributes ==
  Trigger = 0 => lastDrift = -1

\* I5. planRedistribution's edge flip: bidask iff within FlipBuffer of a bound.
BidaskOnlyNearEdge ==
  lastDrift = -1 \/
    (lastDistribution = "bidask" => FlipBuffer > 0 /\ lastEdgeDist <= FlipBuffer)

NearEdgeAlwaysBidask ==
  (lastDrift /= -1 /\ FlipBuffer > 0 /\ lastEdgeDist <= FlipBuffer)
    => lastDistribution = "bidask"

====
