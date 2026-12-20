---- MODULE NetBleed ----
\* Formal model of the Model 1 runner `[net-bleed]` EXIT gate
\* (`engine/cycle/launch-helpers.ts` isNetBleedInRange / netBleedFires +
\* `engine/cycle/live-rebalance-evaluation.ts` evaluateRunnerNetBleed):
\*
\*   The EXIT may fire only when ALL of these hold:
\*   - the position is a mature runner candidate (isNetBleedCandidate with
\*     the 15m-capped minimum age grace) and fees are measured;
\*   - `phase = "in"`: the active bin is inside [lower, upper]. Above-range
\*     (an unfilled dip bid / round-tripped SOL) has no IL/fee bleed; below-
\*     range is directional price risk owned by drawdown/loss-cap/OOR exits;
\*   - `observedInRange`: a genuine realized observation exists (never the
\*     empirical pool fallback) and its observation window has matured
\*     (`clock >= MinObs`);
\*   - `inputsKnown`: the unfloored signed-net inputs are known (null never
\*     fabricates a verdict);
\*   - `signedNetNeg`: the signed net daily yield is strictly negative.
\*     `RUNNER_NET_FLOOR_PCT` only gates ENTER/rotation, never this exit.
\*
\* The 2026-12 live `ETCHY/SOL` incident: an unfilled above-range dip bid
\* (`active=-198 > upper=-206`) was killed at 26.2m by a clamped
\* `0.00%/day < 1%/day` floor — a 15-minute grace alone did not save it.
\*
\* Switches (one defect each, all FALSE = fixed production gate):
\*   RequireInRange  FALSE = grace-only patch ignores phase (ETCHY kill)
\*   HonestObs       FALSE = no observation/grace requirement (2m kill)
\*   HonestNet       FALSE = non-negative/clamped-zero net can close
\*   HonestUnknown   FALSE = unknown inputs vote to close
\*
\* Run:
\*   bunx everystate -config NetBleedFixed.cfg NetBleed.tla
\*   bunx everystate -config NetBleedWin.cfg NetBleed.tla
\*   bunx everystate -config NetBleedGraceOnlyBuggy.cfg NetBleed.tla
\*   bunx everystate -config NetBleedNoGraceBuggy.cfg NetBleed.tla
\*   bunx everystate -config NetBleedClampZeroBuggy.cfg NetBleed.tla
\*   bunx everystate -config NetBleedUnknownVotesBuggy.cfg NetBleed.tla

EXTENDS Naturals, TLC

CONSTANTS
  MaxClock,         \* bounded observation clock (cycles)
  MinObs,           \* minimum realized observation window (cycles)
  RequireInRange,   \* defect: omit in-range requirement
  HonestObs,        \* defect: omit observation + window requirement
  HonestNet,        \* defect: accept non-negative / clamped-zero net
  HonestUnknown     \* defect: accept unknown signed-net inputs

Phases == {"above", "in", "below"}

VARIABLES
  clock,             \* observation clock
  phase,             \* active bin relative to position range
  observedInRange,   \* genuine realized in-range observation (tir > 0)
  inputsKnown,       \* signed-net inputs known/finite
  signedNetNeg,      \* signed net strictly negative
  closedByNetBleed   \* EXIT fired by `[net-bleed]`

vars == <<clock, phase, observedInRange, inputsKnown, signedNetNeg, closedByNetBleed>>

Init ==
  /\ clock = 0
  /\ phase \in Phases
  /\ observedInRange \in BOOLEAN
  /\ inputsKnown \in BOOLEAN
  /\ signedNetNeg \in BOOLEAN
  /\ closedByNetBleed = FALSE

\* Time advances (bounded so the state space is finite).
Tick ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<phase, observedInRange, inputsKnown, signedNetNeg, closedByNetBleed>>

\* The position reaches genuine in-range observation with known signed net.
Ready ==
  /\ ~closedByNetBleed
  /\ ~(phase = "in" /\ observedInRange /\ inputsKnown /\ signedNetNeg)
  /\ phase' = "in"
  /\ observedInRange' = TRUE
  /\ inputsKnown' = TRUE
  /\ signedNetNeg' = TRUE
  /\ UNCHANGED <<clock, closedByNetBleed>>

InRangeGate ==
  IF RequireInRange THEN phase = "in" ELSE TRUE

ObsGate ==
  IF HonestObs THEN observedInRange /\ clock >= MinObs ELSE TRUE

NetGate ==
  IF HonestNet THEN signedNetNeg ELSE TRUE

UnknownGate ==
  IF HonestUnknown THEN inputsKnown ELSE TRUE

\* The `[net-bleed]` EXIT transition. Every gate must pass; in the fixed
\* build this is the conjunction of in-range, observation maturity, known
\* inputs, and strictly negative signed net.
NetBleedClose ==
  /\ ~closedByNetBleed
  /\ InRangeGate
  /\ ObsGate
  /\ NetGate
  /\ UnknownGate
  /\ closedByNetBleed' = TRUE
  /\ UNCHANGED <<clock, phase, observedInRange, inputsKnown, signedNetNeg>>

Stutter == UNCHANGED vars

Next == Tick \/ Ready \/ NetBleedClose \/ Stutter

\* Liveness uses weak fairness on the three progress actions: the bounded
\* clock matures, the position becomes genuinely observed in range, and the
\* enabled `[net-bleed]` close eventually fires.
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(Ready) /\ WF_vars(NetBleedClose)

TypeInvariant ==
  /\ clock \in 0..MaxClock
  /\ phase \in Phases
  /\ observedInRange \in BOOLEAN
  /\ inputsKnown \in BOOLEAN
  /\ signedNetNeg \in BOOLEAN
  /\ closedByNetBleed \in BOOLEAN

\* Above-range and below-range positions never close via `[net-bleed]`.
NetBleedRequiresInRange ==
  closedByNetBleed => phase = "in"

\* A close requires genuine realized in-range observation and a matured
\* observation window (the 2-minute kill never fires).
NetBleedNeedsObservation ==
  closedByNetBleed => observedInRange /\ clock >= MinObs

\* Signed net must be strictly negative (clamped-zero 0 < floor never fires).
NetBleedImpliesNegativeNet ==
  closedByNetBleed => signedNetNeg

\* Unknown inputs stay quiet (never fabricate a verdict).
NetBleedUnknownQuiet ==
  closedByNetBleed => inputsKnown

\* Liveness: a genuine in-range observed runner with known strictly-
\* negative signed carry eventually closes through `[net-bleed]`.
EventuallyNetBleedClose ==
  <>closedByNetBleed

====
