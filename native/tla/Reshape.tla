---- MODULE Reshape ----
\* Formal model of the position RESHAPE trigger, independent of pricing:
\* when the active bin has drifted at least TRIGGER bins from the position
\* anchor while the position is still in range, the engine reshapes
\* (re-centers the anchor on the current bin; the position bounds — here
\* abstracted away — are unchanged by a reshape).
\*
\* Kernel (`reshapeDue` in native/lean/PrismFormal/Kernels.lean):
\*   reshapeDue drift trigger inRange
\*     == inRange /\ trigger > 0 /\ drift >= trigger
\* The temporal contract carried here:
\*   (I1) a reshape only ever fires with drift >= TRIGGER (encoded in the
\*        Reshape action guard and made state-checkable through the
\*        lastReshapeDrift history variable);
\*   (I2) a reshape only ever fires while in range (guard + the
\*        lastReshapeInRange history variable);
\*   (I3) trigger = 0 disables reshaping entirely (no reshape at all).
\*
\* IgnoreTrigger models the regression in which the trigger guard was
\* dropped (reshape whenever in range, i.e. at drift >= 0): ReshapeBuggy.cfg
\* sets it TRUE and must violate ReshapeOnlyAtTrigger.
\*
\* Run:
\*   bunx everystate -config ReshapeFixed.cfg Reshape.tla
\*   bunx everystate -config ReshapeBuggy.cfg Reshape.tla

EXTENDS Naturals, Integers, TLC

CONSTANTS
  Trigger,        \* bins of drift that make a reshape due (0 = disabled)
  IgnoreTrigger   \* TRUE = buggy build: the trigger guard is dropped

\* Model bounds (bins). DRIFT 5..6 is out of range (positions stop earning
\* there); EDGE is where the deposit shape flips center -> edge.
MaxDrift == 6
RangeMax == 4
EdgeDrift == 4

VARIABLES
  drift,              \* active bin offset from the origin bin, 0..MaxDrift
  anchor,             \* bin the position is anchored at (last reshape/flip)
  inRange,            \* the active bin is inside the position range
  shape,              \* "center" | "edge" (deposit distribution)
  lastReshapeDrift,   \* history: drift at the last reshape, -1 = never
  lastReshapeInRange  \* history: inRange at the last reshape

vars == <<drift, anchor, inRange, shape, lastReshapeDrift, lastReshapeInRange>>

Init ==
  /\ drift \in 0..MaxDrift
  /\ anchor \in 0..MaxDrift
  /\ inRange = (drift <= RangeMax)
  /\ shape \in {"center", "edge"}
  /\ lastReshapeDrift = -1
  /\ lastReshapeInRange = TRUE

\* The market walks the active bin one bin per tick; drifting past
\* RangeMax leaves the range (and stops earning).
TickUp ==
  /\ drift < MaxDrift
  /\ drift' = drift + 1
  /\ inRange' = (drift' <= RangeMax)
  /\ UNCHANGED <<anchor, shape, lastReshapeDrift, lastReshapeInRange>>

TickDown ==
  /\ 0 < drift
  /\ drift' = drift - 1
  /\ inRange' = (drift' <= RangeMax)
  /\ UNCHANGED <<anchor, shape, lastReshapeDrift, lastReshapeInRange>>

\* The reshape itself: only in range, only with a configured trigger, and
\* (unless IgnoreTrigger models the dropped-guard regression) only once
\* the drift has reached the trigger. Re-centers the anchor on the
\* current bin; drift (the absolute bin) and the range are unchanged.
Reshape ==
  /\ inRange
  /\ 0 < Trigger
  /\ (IgnoreTrigger \/ Trigger <= drift)
  /\ anchor' = drift
  /\ lastReshapeDrift' = drift
  /\ lastReshapeInRange' = inRange
  /\ UNCHANGED <<drift, inRange, shape>>

\* Near the edge the deposit shape flips (and the anchor resets on it):
\* center -> edge at the edge, edge -> center back near the middle.
FlipToEdge ==
  /\ shape = "center"
  /\ EdgeDrift <= drift
  /\ shape' = "edge"
  /\ anchor' = drift
  /\ UNCHANGED <<drift, inRange, lastReshapeDrift, lastReshapeInRange>>

FlipToCenter ==
  /\ shape = "edge"
  /\ drift <= 1
  /\ shape' = "center"
  /\ anchor' = drift
  /\ UNCHANGED <<drift, inRange, lastReshapeDrift, lastReshapeInRange>>

Next == TickUp \/ TickDown \/ Reshape \/ FlipToEdge \/ FlipToCenter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ drift \in 0..MaxDrift
  /\ anchor \in 0..MaxDrift
  /\ inRange \in BOOLEAN
  /\ shape \in {"center", "edge"}
  /\ lastReshapeDrift \in -1..MaxDrift
  /\ lastReshapeInRange \in BOOLEAN

\* Range membership is derived from the drift, never free-floating.
InRangeConsistent == inRange = (drift <= RangeMax)

\* I1. A reshape only fires once the drift has reached the trigger.
ReshapeOnlyAtTrigger == lastReshapeDrift = -1 \/ Trigger <= lastReshapeDrift

\* I2. A reshape only fires while the position is in range.
ReshapeOnlyInRange == lastReshapeDrift = -1 \/ lastReshapeInRange

\* I3. Trigger 0 disables reshaping: no reshape ever happens.
TriggerZeroNeverReshapes == Trigger = 0 => lastReshapeDrift = -1

====
