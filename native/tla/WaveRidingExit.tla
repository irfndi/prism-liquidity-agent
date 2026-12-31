---- MODULE WaveRidingExit ----
\* Formal model of the wave-riding ladder exit state machine (Issue #554 M1):
\*   engine/wave-riding-exit.ts  stepWaveRidingExit / advanceState / exitVerdict
\*   engine/cycle/wave-riding-exit-gate.ts
\*
\* State machine for one open position:
\*   - `open`: position open/closed;
\*   - `stage` 0..3: ladder stage, monotonic non-decreasing while open;
\*   - `peakBps`: highest observed PnL bps, monotonic non-decreasing while open;
\*   - `armed` / `floorBps`: trailing profit floor latches once armed and
\*     ratchets by max(prevFloor, peak - giveback); the giveback tightens from
\*     SoftGivebackBps to TightGivebackBps once peak >= SurgeBps.
\*
\* Fixed exit priority / sovereignty (hardest first):
\*   1. post-entry security breach -> EXIT, never suppressed by stage/hold/trailing
\*   2. hard invalidation stop     -> EXIT, never suppressed by stage/hold/trailing
\*   3. stagnant time stop         -> EXIT
\*   4. wave trailing floor        -> EXIT when armed and pnl <= floor
\*
\* Switches (all FALSE = fixed production machine; each TRUE isolates exactly
\* one negative control):
\*   SuppressHardAtStage        TRUE = hard stop suppressed once stage>0/armed
\*                              (HardStopAlwaysExits)
\*   SuppressSecurityAfterEntry TRUE = security breach suppressed once
\*                              stage>0/armed (SecurityBreachAlwaysExits)
\*   AllowStageRegress          TRUE = stage may regress while open
\*                              (StageMonotonic)
\*   AllowFloorLoosen           TRUE = armed floor recomputed from current pnl
\*                              instead of ratcheted from peak
\*                              (FloorNeverLoosens)
\*
\* Run:
\*   bunx everystate -config WaveRidingExitFixed.cfg WaveRidingExit.tla
\*   bunx everystate -config WaveRidingExitHardStopBuggy.cfg WaveRidingExit.tla
\*   bunx everystate -config WaveRidingExitSecurityBuggy.cfg WaveRidingExit.tla
\*   bunx everystate -config WaveRidingExitStageRegressBuggy.cfg WaveRidingExit.tla
\*   bunx everystate -config WaveRidingExitFloorLoosenBuggy.cfg WaveRidingExit.tla

EXTENDS Naturals, TLC

CONSTANTS
  HardStopBps,                 \* hard loss-cap magnitude in bps
  ArmBps,                      \* profit bps at which the wave arms
  SurgeBps,                    \* peak profit bps at which giveback tightens
  SoftGivebackBps,             \* giveback before surge
  TightGivebackBps,            \* giveback at/after surge
  MaxClock,                    \* bounded observation clock
  SuppressHardAtStage,         \* defect: hard stop ignored at later stage
  SuppressSecurityAfterEntry,  \* defect: security breach ignored post-entry
  AllowStageRegress,           \* defect: stage regresses while open
  AllowFloorLoosen             \* defect: armed floor drops on a pullback

PnlSet == {0 - HardStopBps, 0, ArmBps, SurgeBps}
PeakSet == {0, ArmBps, SurgeBps}
FloorSet ==
  {0 - HardStopBps, 0 - SoftGivebackBps, 0,
   ArmBps - SoftGivebackBps, SurgeBps - SoftGivebackBps,
   SurgeBps - TightGivebackBps}
Triggers == {"none", "security", "hard", "stagnant"}

VARIABLES
  open,            \* position open/closed
  stage,           \* ladder stage 0..3
  clock,           \* bounded observation clock
  peakBps,         \* highest observed PnL bps (monotonic while open)
  armed,           \* trailing floor armed latch
  floorBps,        \* trailing profit floor bps
  trigger,         \* exit trigger presented this cycle
  stageRegressed,  \* ghost: stage regressed while open
  peakRegressed,   \* ghost: peak decreased while open
  floorLoosened    \* ghost: armed floor dropped

vars ==
  <<open, stage, clock, peakBps, armed, floorBps, trigger,
    stageRegressed, peakRegressed, floorLoosened>>

MaxInt(a, b) == IF a >= b THEN a ELSE b

Giveback(peak) ==
  IF peak >= SurgeBps THEN TightGivebackBps ELSE SoftGivebackBps

Init ==
  /\ open = TRUE
  /\ stage \in 0..3
  /\ clock = 0
  /\ peakBps \in PeakSet
  /\ armed \in BOOLEAN
  /\ (peakBps >= ArmBps) => armed
  /\ floorBps \in FloorSet
  /\ floorBps <= peakBps
  /\ trigger = "none"
  /\ stageRegressed = FALSE
  /\ peakRegressed = FALSE
  /\ floorLoosened = FALSE

\* One cycle: observe next stage/pnl/trigger, advance the ratchet state, then
\* evaluate the priority exit rules.
Cycle(ns, np, trig) ==
  LET newStage == IF AllowStageRegress THEN ns ELSE MaxInt(stage, ns)
      newPeak == IF np >= peakBps THEN np ELSE peakBps
      newArmed == armed \/ (np >= ArmBps)
      given == Giveback(newPeak)
      rawFloor == IF AllowFloorLoosen THEN np - given ELSE newPeak - given
      candidateFloor ==
        IF rawFloor < (0 - HardStopBps) THEN (0 - HardStopBps) ELSE rawFloor
      nextFloor ==
        IF newArmed \/ newPeak > 0
        THEN IF AllowFloorLoosen THEN candidateFloor
             ELSE MaxInt(floorBps, candidateFloor)
        ELSE floorBps
      floorAllowed ==
        IF AllowFloorLoosen
        THEN {0 - HardStopBps, 0, ArmBps - SoftGivebackBps,
                 SurgeBps - TightGivebackBps, candidateFloor}
        ELSE {floorBps, nextFloor}
      sec == (trig = "security")
      hard == (trig = "hard")
      stag == (trig = "stagnant")
      secSuppressedHere ==
        sec /\ SuppressSecurityAfterEntry /\ (newStage > 0 \/ newArmed)
      hardSuppressedHere ==
        hard /\ SuppressHardAtStage /\ (newStage > 0 \/ newArmed)
      exitNow ==
        (sec /\ ~secSuppressedHere) \/
        (hard /\ ~hardSuppressedHere) \/
        stag \/
        (newArmed /\ np <= nextFloor)
  IN /\ open
     /\ clock < MaxClock
     /\ clock' = clock + 1
     /\ stage' = newStage
     /\ peakBps' = newPeak
     /\ armed' = newArmed
     /\ floorBps' \in floorAllowed
     /\ trigger' = trig
     /\ open' = ~exitNow
     /\ stageRegressed' = (stageRegressed \/ (newStage < stage))
     /\ peakRegressed' = (peakRegressed \/ (newPeak < peakBps))
     /\ floorLoosened' =
          (floorLoosened \/ ((armed \/ newArmed) /\ (floorBps' < floorBps)))

Stutter == UNCHANGED vars

Next ==
  \/ \E ns \in 0..3:
       \E np \in PnlSet:
         \E trig \in Triggers:
           Cycle(ns, np, trig)
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ open \in BOOLEAN
  /\ stage \in 0..3
  /\ clock \in 0..MaxClock
  /\ peakBps \in PeakSet
  /\ armed \in BOOLEAN
  /\ floorBps \in FloorSet
  /\ trigger \in Triggers
  /\ stageRegressed \in BOOLEAN
  /\ peakRegressed \in BOOLEAN
  /\ floorLoosened \in BOOLEAN

\* A post-entry security breach is never suppressed by stage/hold/trailing:
\* after the cycle the position cannot remain open with a live breach.
\* Violated by SuppressSecurityAfterEntry = TRUE.
SecurityBreachAlwaysExits ==
  ~(open /\ trigger = "security")

\* The hard invalidation stop is never suppressed by stage/hold/trailing.
\* Violated by SuppressHardAtStage = TRUE.
HardStopAlwaysExits ==
  ~(open /\ trigger = "hard")

\* The stagnant time stop closes the position when due.
StagnantTimeStopExits ==
  ~(open /\ trigger = "stagnant")

\* While open, stage never regresses. Violated by AllowStageRegress = TRUE.
StageMonotonic == stageRegressed = FALSE

\* While open, peak never decreases.
PeakMonotonic == peakRegressed = FALSE

\* Once armed, the trailing floor never drops. Violated by AllowFloorLoosen = TRUE.
FloorNeverLoosens == floorLoosened = FALSE

====
