---- MODULE WaveRidingExit ----
\* Formal model of the wave-riding exit state machine (Issue #554):
\*   engine/wave-riding-exit.ts  createWaveRidingState / advanceState / exitVerdict / stepWaveRidingExit
\*   engine/cycle/wave-riding-exit-gate.ts  evaluateWaveRidingExitGate
\*
\* State machine for one open position, initialized from createWaveRidingState:
\*   open = TRUE, peakBps = 0, armed (waveArmed) = FALSE,
\*   floorBps = -HardStopBps, holdTicks = 0.
\*
\* Real state transitions (advanceState), computed before exitVerdict:
\*   - peakBps = Max(prevPeakBps, pnlBps) (non-decreasing while open);
\*   - armed latches true once pnlBps >= ArmBps (one-way while open);
\*   - the trailing floor ratchets monotonically once armed or peak > 0:
\*     candidate = peakBps - Giveback(peakBps), with Giveback tightening from
\*     SoftGivebackBps to TightGivebackBps once peakBps >= SurgeBps;
\*     floorBps' = Max(prevFloorBps, candidate).
\*
\* Exit priority (hardest first), matching exitVerdict:
\*   0. upstream cycle-level security breach -> EXIT always (the separate
\*      SecurityExit action above stepWaveRidingExit; sovereign, never
\*      suppressed by wave/hold/trailing state);
\*   1. hard-loss-cap   pnlBps <= -HardStopBps (always, never gated by hold/armed);
\*   2. wave-exhaustion holdTicks >= MinHoldTicks /\ (armed \/ pnlBps <= 0)
\*                      /\ exhausted (flow/volume breach);
\*   3. wave-trailing-floor armed /\ pnlBps <= ratcheted floorBps;
\*   4. max-hold        holdTicks >= MaxHoldTicks;
\*   5. HOLD            with the updated state.
\*
\* Fail-closed contract: an unknown observation (obsKnown = FALSE) returns
\* hold-unknown with the ratchet state (peakBps, armed, floorBps) untouched
\* and leaves the position open (unless the separate upstream security exit
\* closes it).
\*
\* Switches (all FALSE = fixed production machine; each TRUE isolates exactly
\* one negative control):
\*   SuppressSecurityExit TRUE = security breach suppressed when armed or
\*                        before MinHoldTicks (SecurityBreachAlwaysExits fails)
\*   SuppressHardStop     TRUE = hard loss cap gated behind MinHoldTicks
\*                        (HardStopAlwaysExits fails)
\*   AllowPeakRegress     TRUE = peakBps follows pnlBps instead of Max
\*                        (PeakMonotonic fails)
\*   AllowFloorLoosen     TRUE = floor recomputed from current pnlBps instead
\*                        of ratcheted from peakBps (FloorNeverLoosens fails)
\*   AllowUnknownMutate   TRUE = unknown observation treated as pnl=0 and
\*                        advanced/exited instead of fail-closed hold-unknown
\*                        (UnknownObsPreservesState fails)
\*
\* Run:
\*   bunx everystate -config WaveRidingExitFixed.cfg WaveRidingExit.tla
\*   bunx everystate -config WaveRidingExitSecurityBuggy.cfg WaveRidingExit.tla
\*   bunx everystate -config WaveRidingExitHardStopBuggy.cfg WaveRidingExit.tla
\*   bunx everystate -config WaveRidingExitPeakRegressBuggy.cfg WaveRidingExit.tla
\*   bunx everystate -config WaveRidingExitFloorLoosenBuggy.cfg WaveRidingExit.tla
\*   bunx everystate -config WaveRidingExitUnknownMutateBuggy.cfg WaveRidingExit.tla

EXTENDS Integers, TLC

CONSTANTS
  HardStopBps,                 \* hard loss-cap magnitude in bps (1200 = -12%)
  ArmBps,                      \* profit bps at which the wave arms (1500 = +15%)
  SurgeBps,                    \* peak profit bps at which giveback tightens (3000)
  SoftGivebackBps,             \* giveback before surge (1000)
  TightGivebackBps,            \* giveback at/after surge (500)
  MinHoldTicks,                \* minimum hold ticks before wave-exhaustion
  MaxHoldTicks,                \* max-hold timeout in ticks
  SuppressSecurityExit,        \* defect: security breach ignored when armed/pre-minHold
  SuppressHardStop,            \* defect: hard loss cap gated behind minHold
  AllowPeakRegress,            \* defect: peak regresses to current pnl
  AllowFloorLoosen,            \* defect: armed floor recomputed from current pnl
  AllowUnknownMutate           \* defect: unknown observation mutates/exits

\* Observation PnL domain: hard-stop loss, flat, the unarmed positive pullback,
\* the post-arm pullback (ArmBps - 1) that exercises the ratchet, the arm
\* level and the surge level.
PnlValues == {
  0 - HardStopBps,
  0,
  ArmBps - SoftGivebackBps,
  ArmBps - 1,
  ArmBps,
  SurgeBps
}

VARIABLES
  open,                \* position open/closed
  holdTicks,           \* elapsed hold ticks since createWaveRidingState
  peakBps,             \* highest observed PnL bps (monotonic while open)
  armed,               \* waveArmed latch
  floorBps,            \* ratcheting trailing profit floor bps
  lastObsKnown,        \* latest observation was well-formed
  lastPnlBps,          \* latest known PnL bps (0 on unknown)
  lastSecurityBreach,  \* latest cycle carried an upstream security breach
  peakRegressed,       \* ghost: peak decreased on an open-to-open step
  floorLoosened,       \* ghost: armed floor dropped on an open-to-open step
  unknownMutated       \* ghost: unknown observation mutated ratchet/exited

vars ==
  <<open, holdTicks, peakBps, armed, floorBps, lastObsKnown, lastPnlBps,
    lastSecurityBreach, peakRegressed, floorLoosened, unknownMutated>>

MaxInt(a, b) == IF a >= b THEN a ELSE b

Giveback(peak) ==
  IF peak >= SurgeBps THEN TightGivebackBps ELSE SoftGivebackBps

\* Single realistic initial state from createWaveRidingState.
Init ==
  /\ open = TRUE
  /\ holdTicks = 0
  /\ peakBps = 0
  /\ armed = FALSE
  /\ floorBps = 0 - HardStopBps
  /\ lastObsKnown = FALSE
  /\ lastPnlBps = 0
  /\ lastSecurityBreach = FALSE
  /\ peakRegressed = FALSE
  /\ floorLoosened = FALSE
  /\ unknownMutated = FALSE

\* One wave-riding step (stepWaveRidingExit): the observation may be known or
\* unknown (fail-closed hold-unknown); advance the ratchet; then apply the
\* priority exit rules. The clock is bounded at MaxHoldTicks + 1. An unknown
\* observation (obsKnown = FALSE) records the unknown flag and leaves the
\* ratchet AND the open state untouched unless AllowUnknownMutate models the
\* defect that treats unknown as pnl = 0 and advances/exits.
Step(obsKnown, pnl, exhaustionBreach) ==
  LET effectiveKnown == obsKnown \/ AllowUnknownMutate
      effPnl == IF obsKnown THEN pnl ELSE 0
      effExhausted == IF obsKnown THEN exhaustionBreach ELSE FALSE
      nextHold == holdTicks + 1
      newPeak ==
        IF ~effectiveKnown THEN peakBps
        ELSE IF AllowPeakRegress THEN effPnl
        ELSE MaxInt(peakBps, effPnl)
      newArmed ==
        IF ~effectiveKnown THEN armed
        ELSE (armed \/ effPnl >= ArmBps)
      shouldRatchet == newArmed \/ newPeak > 0
      given == Giveback(newPeak)
      candidateFloor == newPeak - given
      defectFloor == effPnl - Giveback(effPnl)
      nextFloor ==
        IF ~effectiveKnown THEN floorBps
        ELSE IF ~shouldRatchet THEN floorBps
        ELSE IF AllowFloorLoosen THEN defectFloor
        ELSE MaxInt(floorBps, candidateFloor)
      hardSuppressed == SuppressHardStop /\ nextHold < MinHoldTicks
      hardExit ==
        effectiveKnown /\ ~hardSuppressed /\ effPnl <= 0 - HardStopBps
      exhExit ==
        effectiveKnown /\ ~hardExit /\ nextHold >= MinHoldTicks
          /\ (newArmed \/ effPnl <= 0) /\ effExhausted
      trailExit ==
        effectiveKnown /\ ~hardExit /\ ~exhExit /\ newArmed /\ effPnl <= nextFloor
      maxExit ==
        effectiveKnown /\ ~hardExit /\ ~exhExit /\ ~trailExit
          /\ nextHold >= MaxHoldTicks
      anyExit == hardExit \/ exhExit \/ trailExit \/ maxExit
      nextOpen == ~anyExit
  IN
    /\ open
    /\ holdTicks < MaxHoldTicks + 1
    /\ holdTicks' = nextHold
    /\ peakBps' = newPeak
    /\ armed' = newArmed
    /\ floorBps' = nextFloor
    /\ open' = nextOpen
    /\ lastObsKnown' = obsKnown
    /\ lastPnlBps' = IF obsKnown THEN pnl ELSE 0
    /\ lastSecurityBreach' = FALSE
    /\ peakRegressed' = (peakRegressed \/ (open /\ nextOpen /\ newPeak < peakBps))
    /\ floorLoosened' = (floorLoosened \/
          (open /\ nextOpen /\ (armed \/ newArmed) /\ nextFloor < floorBps))
    \* Fail-closed unknown: ratchet state AND open must be untouched unless the
    \* defect switch mutates them.
    /\ unknownMutated' = (unknownMutated \/
          (~obsKnown /\
             (newPeak /= peakBps \/ newArmed /= armed \/ nextFloor /= floorBps
                \/ nextOpen /= open)))

\* Upstream cycle-level post-entry security exit above stepWaveRidingExit:
\* sovereign, unconditional, independent of observation validity. Defect
\* SuppressSecurityExit models suppressing it once armed or before MinHoldTicks.
SecurityExit ==
  /\ open
  /\ LET secSuppressed ==
           SuppressSecurityExit /\ (armed \/ holdTicks < MinHoldTicks)
     IN /\ lastSecurityBreach' = TRUE
        /\ open' = secSuppressed
  /\ UNCHANGED
       <<holdTicks, peakBps, armed, floorBps, lastObsKnown, lastPnlBps,
         peakRegressed, floorLoosened, unknownMutated>>

Stutter == UNCHANGED vars

Next ==
  \/ \E obsKnown \in BOOLEAN:
       \E pnl \in PnlValues:
         \E exhaustionBreach \in BOOLEAN:
           Step(obsKnown, pnl, exhaustionBreach)
  \/ SecurityExit
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ open \in BOOLEAN
  /\ holdTicks \in 0..MaxHoldTicks + 1
  /\ peakBps \in PnlValues
  /\ armed \in BOOLEAN
  /\ floorBps \in -10000..10000
  /\ lastObsKnown \in BOOLEAN
  /\ lastPnlBps \in PnlValues
  /\ lastSecurityBreach \in BOOLEAN
  /\ peakRegressed \in BOOLEAN
  /\ floorLoosened \in BOOLEAN
  /\ unknownMutated \in BOOLEAN

\* Upstream security exit is never suppressed by wave state/hold/trailing.
\* (Separate cycle-level action above stepWaveRidingExit.)
\* Violated by SuppressSecurityExit = TRUE.
SecurityBreachAlwaysExits ==
  lastSecurityBreach => ~open

\* Hard loss cap (pnlBps <= -HardStopBps) always exits, never gated behind
\* minHold/armed/trailing. Violated by SuppressHardStop = TRUE.
HardStopAlwaysExits ==
  (lastObsKnown /\ lastPnlBps <= 0 - HardStopBps) => ~open

\* While open, peak bps never decreases (open-to-open transitions).
\* Violated by AllowPeakRegress = TRUE.
PeakMonotonic ==
  peakRegressed = FALSE

\* Once armed, the trailing floor never drops (open-to-open transitions).
\* Violated by AllowFloorLoosen = TRUE.
FloorNeverLoosens ==
  floorLoosened = FALSE

\* A fail-closed unknown observation leaves the ratchet state and open state
\* untouched. Violated by AllowUnknownMutate = TRUE.
UnknownObsPreservesState ==
  unknownMutated = FALSE

====
