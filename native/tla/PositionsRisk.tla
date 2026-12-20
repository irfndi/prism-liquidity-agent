---- MODULE PositionsRisk ----
\* Formal model of the multi-pool × multi-position risk state machine
\* (`engine/risk-service.ts` evaluateRisk + evaluatePerPoolAllocation +
\* `engine/cycle/live-entry-gates.ts` checkEnterCooldownGate / same-cycle
\* exit-re-entry guard, `engine/cycle/live-pool-signals.ts` exit cooldown arm):
\*
\*   - ENTER is gated by every enter-only gate: the hostile gate state
\*     (rolling PnL halt / drawdown / confidence), the per-pool position cap
\*     (`maxPositionsPerPool`), the global open-position cap (`MAX_OPEN_POSITIONS`),
\*     the aggregate per-pool exposure headroom (`Σ currentValue + newDeposit
\*     <= MAX_PER_POOL_ALLOCATION_PCT × portfolio`, modeled as a fixed
\*     ExposureCap), the pool ENTER cooldown, and the same-cycle re-entry ban
\*     (a pool that exited this cycle cannot re-enter until the next cycle).
\*   - EXIT is ALWAYS allowed while a position exists, under every hostile
\*     gate state (capital protection counts first in evaluateRisk).
\*   - REBALANCE is never blocked by ENTER-only gates (halt / hostile /
\*     cooldown / caps); the stop-loss gate is a separate non-enter-only gate
\*     and is outside this model.
\*   - Tick clears the same-cycle re-entry flag and advances the clock;
\*     Exit arms the pool cooldown (cooldownUntil = cycle + CooldownLen).
\*
\* Defect constants (each isolates exactly one invariant):
\*   IgnorePoolCap      = TRUE -> poolCount can exceed MaxPerPool
\*                               (PoolCountWithinCap).
\*   IgnoreTotalCap     = TRUE -> total open count can exceed MaxOpen
\*                               (TotalOpenWithinCap).
\*   IgnoreExposureCap  = TRUE -> newDeposit bypasses the aggregate exposure
\*                               headroom (PoolExposureWithinCap).
\*   ExitGateBug        = TRUE -> hostile gates block EXIT
\*                               (ExitAlwaysAllowed).
\*   RebalanceGateBug   = TRUE -> hostile gates block REBALANCE
\*                               (EnterOnlyGatesNeverBlockRebalance).
\*   CooldownBypass     = TRUE -> ENTER allowed while cooldown active
\*                               (CooldownBlocksEnter).
\*   ReentryBypass      = TRUE -> ENTER allowed on the exit cycle
\*                               (NoSameCycleReentry).
\*
\* Run:
\*   bunx everystate -config PositionsRiskFixed.cfg PositionsRisk.tla
\*   bunx everystate -config PositionsRiskPoolCapBuggy.cfg PositionsRisk.tla
\*   bunx everystate -config PositionsRiskTotalCapBuggy.cfg PositionsRisk.tla
\*   bunx everystate -config PositionsRiskExposureBuggy.cfg PositionsRisk.tla
\*   bunx everystate -config PositionsRiskExitGateBuggy.cfg PositionsRisk.tla
\*   bunx everystate -config PositionsRiskRebalanceGateBuggy.cfg PositionsRisk.tla
\*   bunx everystate -config PositionsRiskCooldownBuggy.cfg PositionsRisk.tla
\*   bunx everystate -config PositionsRiskReentryBuggy.cfg PositionsRisk.tla

EXTENDS Naturals, TLC

CONSTANTS
  NumPools,          \* modeled pools 1..NumPools (configs fix 2)
  MaxPerPool,        \* MAX_POSITIONS_PER_POOL
  MaxOpen,           \* MAX_OPEN_POSITIONS
  ExposureCap,       \* aggregate per-pool exposure ceiling, cents
  CooldownLen,       \* exit cooldown duration in cycles (0 = no cooldown)
  MaxCycle,          \* bounded clock
  IgnorePoolCap,     \* defect: bypass per-pool position cap
  IgnoreTotalCap,    \* defect: bypass global open-position cap
  IgnoreExposureCap, \* defect: bypass aggregate exposure headroom
  ExitGateBug,       \* defect: hostile gate blocks EXIT
  RebalanceGateBug,  \* defect: hostile gate blocks REBALANCE
  CooldownBypass,    \* defect: ENTER allowed during cooldown
  ReentryBypass      \* defect: ENTER allowed same cycle as EXIT

Pools == 1..NumPools

VARIABLES
  cycle,               \* current cycle 0..MaxCycle
  hostile,             \* ENTER-only hostile gates tripped (halt/drawdown)
  poolCount,           \* [Pools -> 0..MaxOpen]
  poolExposure,        \* [Pools -> Nat] aggregate currentValue cents
  cooldownUntil,       \* [Pools -> Nat] cycle when cooldown ends
  exitedThisCycle,     \* [Pools -> BOOLEAN] exited on the current cycle
  exitRejected,        \* ghost: EXIT was rejected while a position existed
  rebalanceRejected,   \* ghost: REBALANCE was rejected with a position
  cooldownBypassed,    \* ghost: ENTER allowed while cooldown active
  reentryBypassed      \* ghost: ENTER allowed on the exit cycle

vars == <<cycle, hostile, poolCount, poolExposure, cooldownUntil,
          exitedThisCycle, exitRejected, rebalanceRejected,
          cooldownBypassed, reentryBypassed>>

TotalOpen == poolCount[1] + poolCount[2]

MaxExposurePossible == ExposureCap + MaxOpen * 600

Init ==
  /\ cycle = 0
  /\ hostile = FALSE
  /\ poolCount = [p \in Pools |-> 0]
  /\ poolExposure = [p \in Pools |-> 0]
  /\ cooldownUntil = [p \in Pools |-> 0]
  /\ exitedThisCycle = [p \in Pools |-> FALSE]
  /\ exitRejected = FALSE
  /\ rebalanceRejected = FALSE
  /\ cooldownBypassed = FALSE
  /\ reentryBypassed = FALSE

\* Cycle advance: clear the same-cycle re-entry flag, keep other state.
Tick ==
  /\ cycle < MaxCycle
  /\ cycle' = cycle + 1
  /\ exitedThisCycle' = [p \in Pools |-> FALSE]
  /\ UNCHANGED <<hostile, poolCount, poolExposure, cooldownUntil,
                 exitRejected, rebalanceRejected, cooldownBypassed,
                 reentryBypassed>>

\* Hostile ENTER-only gate toggles (rolling halt / drawdown / confidence).
SetHostile ==
  /\ hostile' = ~hostile
  /\ UNCHANGED <<cycle, poolCount, poolExposure, cooldownUntil,
                 exitedThisCycle, exitRejected, rebalanceRejected,
                 cooldownBypassed, reentryBypassed>>

\* ENTER attempt with a chosen deposit size. Only the enter-only gates are
\* consulted; allowed entries execute and update the per-pool aggregate.
AttemptEnter(p, deposit) ==
  LET cooldownActive == cycle < cooldownUntil[p]
      sameCycle == exitedThisCycle[p]
      preCount == poolCount[p]
      preExposure == poolExposure[p]
      enterGateOk == ~hostile
      cooldownOk == (~cooldownActive \/ CooldownBypass)
      reentryOk == (~sameCycle \/ ReentryBypass)
      poolCapOk == (preCount < MaxPerPool \/ IgnorePoolCap)
      totalCapOk == (TotalOpen < MaxOpen \/ IgnoreTotalCap)
      exposureOk == (preExposure + deposit <= ExposureCap \/ IgnoreExposureCap)
      allowed == enterGateOk /\ cooldownOk /\ reentryOk /\ poolCapOk
                 /\ totalCapOk /\ exposureOk
  IN /\ \A q \in Pools: TRUE
     /\ IF allowed
        THEN /\ poolCount' = [poolCount EXCEPT ![p] = poolCount[p] + 1]
             /\ poolExposure' = [poolExposure EXCEPT ![p] = poolExposure[p] + deposit]
        ELSE /\ poolCount' = poolCount
             /\ poolExposure' = poolExposure
     /\ cooldownBypassed' = (cooldownBypassed \/ (allowed /\ cooldownActive))
     /\ reentryBypassed' = (reentryBypassed \/ (allowed /\ sameCycle))
     /\ UNCHANGED <<cycle, hostile, cooldownUntil, exitedThisCycle,
                    exitRejected, rebalanceRejected>>

\* EXIT attempt with an existing position; withdrawal stands in for the
\* exited position's currentValue on the aggregate exposure.
AttemptExit(p, withdrawal) ==
  LET hasPos == poolCount[p] > 0
      allowed == hasPos /\ IF ExitGateBug THEN ~hostile ELSE TRUE
      nextExposure == IF poolExposure[p] >= withdrawal
                      THEN poolExposure[p] - withdrawal
                      ELSE 0
  IN /\ hasPos
     /\ IF allowed
        THEN /\ poolCount' = [poolCount EXCEPT ![p] = poolCount[p] - 1]
             /\ poolExposure' = [poolExposure EXCEPT ![p] = nextExposure]
             /\ cooldownUntil' = [cooldownUntil EXCEPT ![p] = cycle + CooldownLen]
             /\ exitedThisCycle' = [exitedThisCycle EXCEPT ![p] = TRUE]
        ELSE /\ poolCount' = poolCount
             /\ poolExposure' = poolExposure
             /\ cooldownUntil' = cooldownUntil
             /\ exitedThisCycle' = exitedThisCycle
     /\ exitRejected' = (exitRejected \/ (~allowed))
     /\ UNCHANGED <<cycle, hostile, cooldownBypassed, reentryBypassed,
                    rebalanceRejected>>

\* REBALANCE attempt with an existing position: never blocked by an
\* ENTER-only gate (halt / hostile / cooldown / caps / same-cycle).
AttemptRebalance(p) ==
  LET hasPos == poolCount[p] > 0
      allowed == hasPos /\ IF RebalanceGateBug THEN ~hostile ELSE TRUE
  IN /\ hasPos
     /\ rebalanceRejected' = (rebalanceRejected \/ (~allowed))
     /\ UNCHANGED <<cycle, hostile, poolCount, poolExposure, cooldownUntil,
                    exitedThisCycle, exitRejected, cooldownBypassed,
                    reentryBypassed>>

\* One next-state relation: entry/exit/rebalance attempts over pools and
\* deposit sizes, plus clock/hostile transitions and a stutter guard.
Next ==
  \/ \E p \in Pools, deposit \in {100, 600}: AttemptEnter(p, deposit)
  \/ \E p \in Pools, withdrawal \in {0, 100}: AttemptExit(p, withdrawal)
  \/ \E p \in Pools: AttemptRebalance(p)
  \/ Tick
  \/ SetHostile
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ cycle \in 0..MaxCycle
  /\ hostile \in BOOLEAN
  /\ \A p \in Pools:
       /\ poolCount[p] \in 0..MaxOpen
       /\ poolExposure[p] \in 0..MaxExposurePossible
       /\ cooldownUntil[p] \in 0..MaxCycle + CooldownLen
       /\ exitedThisCycle[p] \in BOOLEAN
  /\ exitRejected \in BOOLEAN
  /\ rebalanceRejected \in BOOLEAN
  /\ cooldownBypassed \in BOOLEAN
  /\ reentryBypassed \in BOOLEAN

\* Per-pool position count cap (risk gate 3a / evaluatePerPoolAllocation).
PoolCountWithinCap ==
  \A p \in Pools: poolCount[p] <= MaxPerPool

\* Global concurrent open-position cap.
TotalOpenWithinCap == TotalOpen <= MaxOpen

\* Aggregate per-pool exposure never exceeds the pool cap.
PoolExposureWithinCap ==
  \A p \in Pools: poolExposure[p] <= ExposureCap

\* EXIT is approved under every hostile gate state whenever a position exists.
ExitAlwaysAllowed == exitRejected = FALSE

\* ENTER-only gates (halt / drawdown / cooldown / caps) never block REBALANCE.
EnterOnlyGatesNeverBlockRebalance == rebalanceRejected = FALSE

\* A pool cooldown blocks ENTER only; an allowed ENTER during cooldown is a bug.
CooldownBlocksEnter == cooldownBypassed = FALSE

\* A pool that exited this cycle cannot re-enter in the same cycle.
NoSameCycleReentry == reentryBypassed = FALSE

====
