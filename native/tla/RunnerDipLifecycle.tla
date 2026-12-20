---- MODULE RunnerDipLifecycle ----
\* Formal model of the complete Runner Dip-Entry Lifecycle:
\*   engine/runner-chase-relist.ts  isProvablyUnfilledSingleSidedY /
\*     planChaseUpRange / evaluateRunnerRelist
\*   engine/cycle/launch-helpers.ts isNetBleedCandidate / netBleedFires
\*   engine/cycle/live-rebalance-evaluation.ts evaluateRunnerNetBleed /
\*     maybeChaseUpRunner / maybeRelistRunner
\*   engine/cycle/startup-and-hydration.ts realized time-in-range window floor
\*
\* A runner dip entry opens as a whole-below-market single-sided quote (Y)
\* band. While price stays above the range the position is PROVABLY unfilled:
\* no trade happened (zero fees/rewards booked, quote-only live holdings,
\* never observed in-range). Entering the range (or dipping below it) proves a
\* fill (positive fill evidence: fees/rewards > 0, live X holdings > 0, or an
\* observed in-range scan). The lifecycle then splits:
\*
\*   - chase-up: re-anchor an UNFILLED, ABOVE-range band below market as price
\*     rises away (never a filled position);
\*   - relist: a FILLED position that bounced back ABOVE its range relists the
\*     acquired base token above market (never an unfilled position);
\*   - net-bleed: the runner fee-velocity EXIT fires only on a FILLED,
\*     IN-RANGE position (an unfilled above-range dip bid has no bleed;
\*     entering above-range/in-range unfilled states stays exit-quiet);
\*   - scale-in / timebox / drawdown: the remaining terminal lifecycle actions.
\*
\* Switches (one defect each, all FALSE = fixed production invariants):
\*   AllowUnfilledNetBleed  FALSE = net-bleed may fire on an unfilled in-range row
\*   AllowFilledChaseUp     FALSE = chase-up may re-anchor a filled above-range row
\*   AllowUnfilledRelist    FALSE = relist may sell an unfilled above-range row
\*
\* Run:
\*   bunx everystate -config RunnerDipLifecycleFixed.cfg RunnerDipLifecycle.tla
\*   bunx everystate -config DipNetBleedUnfilledBuggy.cfg RunnerDipLifecycle.tla
\*   bunx everystate -config DipChaseFilledBuggy.cfg RunnerDipLifecycle.tla
\*   bunx everystate -config DipRelistUnfilledBuggy.cfg RunnerDipLifecycle.tla

EXTENDS Naturals, TLC

CONSTANTS
  AllowUnfilledNetBleed,  \* defect: net-bleed ignores the filled requirement
  AllowFilledChaseUp,     \* defect: chase-up ignores provablyUnfilled
  AllowUnfilledRelist     \* defect: relist ignores the filled requirement

Phases == {"above", "in", "below"}
ClosureReasons ==
  {"none", "net-bleed", "chase-up", "relist", "scale-in", "timebox", "drawdown"}

VARIABLES
  phase,            \* active bin relative to the position range
  filled,           \* positive fill evidence (fees/rewards > 0, X > 0, or in-range observed)
  provablyUnfilled, \* ~filled /\ phase = "above"
  closedBy          \* terminal lifecycle action (or "none" while open)

vars == <<phase, filled, provablyUnfilled, closedBy>>

Init ==
  /\ phase \in Phases
  /\ filled \in BOOLEAN
  /\ provablyUnfilled = (~filled /\ phase = "above")
  /\ closedBy = "none"

\* Fill evidence is monotone: once price has traded through the range (or the
\* row started filled), filled stays TRUE forever. Entering "in" or "below"
\* always records positive fill evidence and clears provablyUnfilled.
WasFilled ==
  filled \/ phase \in {"in", "below"}

PriceMove ==
  /\ closedBy = "none"
  /\ phase' \in Phases
  /\ filled' = (WasFilled \/ phase' \in {"in", "below"})
  /\ provablyUnfilled' = (~filled' /\ phase' = "above")
  /\ closedBy' = "none"

NetBleedGate ==
  /\ phase = "in"
  /\ (AllowUnfilledNetBleed \/ filled)

\* The runner `[net-bleed]` EXIT: only a filled, in-range position bleeds.
NetBleedExit ==
  /\ closedBy = "none"
  /\ NetBleedGate
  /\ closedBy' = "net-bleed"
  /\ UNCHANGED <<phase, filled, provablyUnfilled>>

ChaseUpGate ==
  /\ phase = "above"
  /\ (AllowFilledChaseUp \/ provablyUnfilled)

\* Chase-up: re-anchor a provably unfilled above-range dip band.
ChaseUp ==
  /\ closedBy = "none"
  /\ ChaseUpGate
  /\ closedBy' = "chase-up"
  /\ UNCHANGED <<phase, filled, provablyUnfilled>>

RelistGate ==
  /\ phase = "above"
  /\ (AllowUnfilledRelist \/ filled)

\* Relist-above: a filled position that bounced above its range sells into it.
Relist ==
  /\ closedBy = "none"
  /\ RelistGate
  /\ closedBy' = "relist"
  /\ UNCHANGED <<phase, filled, provablyUnfilled>>

ScaleIn ==
  /\ closedBy = "none"
  /\ filled
  /\ closedBy' = "scale-in"
  /\ UNCHANGED <<phase, filled, provablyUnfilled>>

Timebox ==
  /\ closedBy = "none"
  /\ closedBy' = "timebox"
  /\ UNCHANGED <<phase, filled, provablyUnfilled>>

Drawdown ==
  /\ closedBy = "none"
  /\ closedBy' = "drawdown"
  /\ UNCHANGED <<phase, filled, provablyUnfilled>>

Stutter == UNCHANGED vars

Next == PriceMove \/ NetBleedExit \/ ChaseUp \/ Relist \/ ScaleIn \/ Timebox
        \/ Drawdown \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ phase \in Phases
  /\ filled \in BOOLEAN
  /\ provablyUnfilled \in BOOLEAN
  /\ closedBy \in ClosureReasons
  /\ provablyUnfilled = (~filled /\ phase = "above")

\* A fee-velocity `[net-bleed]` close is only ever a filled, in-range position.
UnfilledNeverFeeExited ==
  closedBy = "net-bleed" => filled /\ phase = "in"

\* Chase-up only ever moves a provably unfilled above-range dip band.
ChaseUpOnlyProvablyUnfilled ==
  closedBy = "chase-up" => provablyUnfilled

\* Relist only ever sells a filled above-range position.
RelistOnlyFilled ==
  closedBy = "relist" => filled /\ phase = "above"

\* Above-range positions never close via the fee-velocity gate.
NoExitAboveRangeViaFeeGate ==
  phase = "above" => closedBy /= "net-bleed"

====
