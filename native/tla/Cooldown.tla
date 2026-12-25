---- MODULE Cooldown ----
\* Formal model of the pool cooldown + breaker state machine
\* (`engine/cooldown.ts` computeCooldownForExit/nextOorExitCount,
\* `engine/pool-pnl-kill-switch.ts` findConsecutiveLossTrips /
\* findPoolPnlKillSwitchTrips, `engine/cycle/program-policy.ts`
\* buildKillSwitchCooldown / armTrailingPnlCooldowns / armConsecutiveLossCooldowns,
\* `engine/cycle/live-entry-gates.ts` checkEnterCooldownGate / EXIT precedence):
\*
\*   - OOR exits escalate the persisted counter (`nextOorExitCount("oor")`)
\*     and switch from OorMs to RepeatOorMs once count+1 reaches
\*     MaxOorExits. Low-yield exits PRESERVE the OOR count
\*     (`nextOorExitCount("low-yield")`), so a low-yield exit between OOR
\*     exits never demotes escalation.
\*   - Low-yield exits scale the static duration by fee density: low density
\*     -> StaticMs, mid -> midpoint of [FloorMs, StaticMs], high -> FloorMs
\*     (`computeLowYieldCooldownMs`, monotone in density).
\*   - Every persisted cooldown write merges its horizon by MAX with the
\*     existing row (`mergePoolCooldown` in engine/cooldown.ts): exit writes
\*     (OOR, low-yield, churn-throttle) and the consecutive-loss breaker /
\*     trailing-sum kill switch (`buildKillSwitchCooldown`) can never shrink
\*     an active cooldown. The OOR escalation count is monotonic by max too.
\*     When the existing-row read FAILS at an arm site, no merge is possible:
\*     the arm defers and leaves the persisted row untouched (ENTER is
\*     latched fail-closed in-process, modeled there by TS tests) instead of
\*     treating the unreadable row as empty and writing the desired horizon.
\*   - Cooldown blocks ENTER; EXIT is always allowed while cooling
\*     (capital protection precedes every gate). Unknown priced closes (0)
\*     neither count toward the streak nor break it. Immaterial negative
\*     scratch closes also arrive as code 0 (the materiality floor projects
\*     them to unknown/ignored), matching `findConsecutiveLossTrips` and the
\*     Lean `consec_streak` code-0 rule.
\*   - Stale-close arm guard: the breaker horizon is anchored to the newest
\*     material losing close (`min(now + cooldownMs, latestLossAt + cooldownMs)`),
\*     and a close older than the cooldown skips the arm entirely, so widening
\*     the breaker/limit can never retroactively ban a pool from stale
\*     historical closes (StaleCloseNeverArms).
\*
\* Defect constants (each isolates exactly one invariant):
\*   IgnoreOorEscalation      -> OOR repeats never escalate
\*                               (OorEscalationEscalates)
\*   ResetOorCountOnLowYield  -> low-yield exit wipes the OOR counter
\*                               (LowYieldPreservesOorCount)
\*   InvertedDensityBand      -> density band direction swapped (floor/static)
\*                               (FeeDensityBandMonotone)
\*   ReplaceHorizonBug        -> kill-switch arms desired instead of max horizon
\*                               (HorizonMergeIsMax)
\*   ReplaceExitHorizonBug    -> OOR/low-yield exits replace the existing
\*                               horizon instead of merging by max
\*                               (HorizonMergeIsMax)
\*   CooldownAllowsEnter      -> ENTER allowed while the pool is cooling down
\*                               (CooldownBlocksEnter)
\*   CooldownBlocksExit       -> EXIT refused while the pool is cooling down
\*                               (CooldownNeverBlocksExit)
\*   ArmOnReadErrorBug        -> (with CooldownReadError) an arm whose
\*                               existing-row read failed merges against a
\*                               presumed-empty row and writes the desired
\*                               horizon, shrinking a longer persisted one
\*                               (ArmNeverShrinksOnReadError). The fixed
\*                               model defers the arm: the persisted row is
\*                               untouched until a readable merge persists.
\*   IgnoreStaleCloseGuard    -> the breaker anchors its horizon to `clock`
\*                               instead of the newest material loss and
\*                               arms even when that close already aged past
\*                               the cooldown (StaleCloseNeverArms).
\*
\* Run:
\*   bunx everystate -config CooldownFixed.cfg Cooldown.tla
\*   bunx everystate -config CooldownOorEscalationBuggy.cfg Cooldown.tla
\*   bunx everystate -config CooldownLowYieldResetBuggy.cfg Cooldown.tla
\*   bunx everystate -config CooldownDensityBandBuggy.cfg Cooldown.tla
\*   bunx everystate -config CooldownHorizonBuggy.cfg Cooldown.tla
\*   bunx everystate -config CooldownExitHorizonBuggy.cfg Cooldown.tla
\*   bunx everystate -config CooldownEnterBuggy.cfg Cooldown.tla
\*   bunx everystate -config CooldownExitBuggy.cfg Cooldown.tla
\*   bunx everystate -config CooldownReadFailFixed.cfg Cooldown.tla
\*   bunx everystate -config CooldownReadFailBuggy.cfg Cooldown.tla

EXTENDS Naturals, TLC

CONSTANTS
  OorMs,                  \* base OOR cooldown (ms)
  RepeatOorMs,            \* escalated repeat OOR cooldown (ms)
  MaxOorExits,            \* escalation threshold (count + 1 >= this)
  StaticMs,               \* static low-yield duration (ms)
  FloorMs,                \* fee-density floor duration (ms), < StaticMs
  BreakerCooldownMs,      \* consecutive-loss breaker cooldown (ms)
  KillSwitchCooldownMs,   \* trailing-sum kill-switch cooldown (ms)
  RealLoss,               \* priced loss magnitude (cents)
  RealWin,                \* priced win magnitude (cents)
  MaxConsecLosses,        \* POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES
  TrailingThreshold,      \* trailing-sum trip threshold (cents, negative)
  MaxCloses,              \* bounded close observations
  MaxClock,               \* bounded clock
  IgnoreOorEscalation,    \* defect
  ResetOorCountOnLowYield,\* defect
  InvertedDensityBand,    \* defect
  ReplaceHorizonBug,      \* defect
  ReplaceExitHorizonBug,  \* defect: exit-path horizon replace
  CooldownAllowsEnter,    \* defect
  CooldownBlocksExit,     \* defect
  LedgerReadError,        \* the closed-position ledger read failed
  LedgerErrorAllowsEnter, \* defect: read error treated as "no cooldown"
  CooldownReadError,      \* the existing-cooldown read at an arm site failed
  ArmOnReadErrorBug,      \* defect: arm writes desired despite the failed read
  IgnoreStaleCloseGuard   \* defect: stale close still arms from current clock

VARIABLES
  clock,                  \* logical now 0..MaxClock
  oorCount,               \* persisted consecutive_oor_exits
  cooldownUntil,          \* persisted pool cooldown horizon (ms)
  closes,                 \* number of priced-close observations
  lossStreak,             \* newest-first consecutive priced-loss streak
  latestLossAt,           \* clock of the newest material loss close
  trailingSum,            \* trailing realized PnL sum (cents)
  hasPosition,            \* a position is open on the pool
  lastDensityClass,       \* last low-yield density class observed
  lastDensityDuration,    \* last low-yield duration applied
  oorEscalationBroken,    \* ghost: OOR repeat duration wrong
  lowYieldResetOor,       \* ghost: low-yield exit changed the OOR counter
  armRecorded,            \* ghost: an arm/horizon merge was recorded
  lastExisting,           \* ghost: cooldown horizon before merge
  lastDesired,            \* ghost: desired horizon
  lastHorizon,            \* ghost: horizon after merge
  enteredDuringCooldown,  \* ghost: ENTER succeeded while cooling
  exitBlockedByCooldown,  \* ghost: EXIT refused while cooling
  enteredWithUnreadableLedger, \* ghost: ENTER succeeded after a failed read
  lastArmReadKnown,       \* ghost: last recorded arm merged a known row
  readErrorArmRecorded,   \* ghost: an arm was attempted on a failed read
  readErrorExisting,      \* ghost: persisted horizon before that arm
  readErrorHorizon,       \* ghost: horizon after that arm
  staleCloseArmed         \* ghost: breaker armed from a stale close (defect)

vars == <<clock, oorCount, cooldownUntil, closes, lossStreak, latestLossAt,
          trailingSum, hasPosition, lastDensityClass, lastDensityDuration,
          oorEscalationBroken, lowYieldResetOor, armRecorded, lastExisting,
          lastDesired, lastHorizon, enteredDuringCooldown,
          exitBlockedByCooldown, enteredWithUnreadableLedger,
          lastArmReadKnown, readErrorArmRecorded, readErrorExisting,
          readErrorHorizon, staleCloseArmed>>

MaxNat(a, b) == IF a >= b THEN a ELSE b
CoolingDown == clock < cooldownUntil

\* Normal fee-density duration: high density is shortest, low density static.
DensityDuration(class) ==
  IF InvertedDensityBand
  THEN IF class = "low" THEN FloorMs
       ELSE IF class = "mid" THEN (FloorMs + StaticMs) \div 2
       ELSE StaticMs
  ELSE IF class = "high" THEN FloorMs
       ELSE IF class = "mid" THEN (FloorMs + StaticMs) \div 2
       ELSE StaticMs

\* Expected normal duration, used by the monotonicity invariant.
ExpectedDensityDuration(class) ==
  IF class = "high" THEN FloorMs
  ELSE IF class = "mid" THEN (FloorMs + StaticMs) \div 2
  ELSE StaticMs

Init ==
  /\ clock = 0
  /\ oorCount = 0
  /\ cooldownUntil = 0
  /\ closes = 0
  /\ lossStreak = 0
  /\ latestLossAt = 0
  /\ trailingSum = 0
  /\ hasPosition = FALSE
  /\ lastDensityClass = "low"
  /\ lastDensityDuration = StaticMs
  /\ oorEscalationBroken = FALSE
  /\ lowYieldResetOor = FALSE
  /\ armRecorded = FALSE
  /\ lastExisting = 0
  /\ lastDesired = 0
  /\ lastHorizon = 0
  /\ enteredDuringCooldown = FALSE
  /\ exitBlockedByCooldown = FALSE
  /\ enteredWithUnreadableLedger = FALSE
  /\ lastArmReadKnown = TRUE
  /\ readErrorArmRecorded = FALSE
  /\ readErrorExisting = 0
  /\ readErrorHorizon = 0
  /\ staleCloseArmed = FALSE

Tick ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<oorCount, cooldownUntil, closes, lossStreak, latestLossAt,
                 trailingSum, hasPosition, lastDensityClass, lastDensityDuration,
                 oorEscalationBroken, lowYieldResetOor, armRecorded,
                 lastExisting, lastDesired, lastHorizon,
                 enteredDuringCooldown, exitBlockedByCooldown, enteredWithUnreadableLedger,
                 lastArmReadKnown, readErrorArmRecorded, readErrorExisting,
                 readErrorHorizon, staleCloseArmed>>

\* OOR exit: increment the persisted counter, choose the escalated repeat
\* duration once existing + 1 reaches MaxOorExits, and merge the horizon by
\* MAX with the existing persisted cooldown (mergePoolCooldown).
RecordOorExit ==
  LET newCount == oorCount + 1
      expected == IF newCount >= MaxOorExits THEN RepeatOorMs ELSE OorMs
      actual == IF IgnoreOorEscalation THEN OorMs ELSE expected
      existing == cooldownUntil
      desired == clock + actual
      merged == IF ReplaceExitHorizonBug THEN desired ELSE MaxNat(existing, desired)
  IN /\ ~CooldownReadError
     /\ oorCount < MaxCloses
     /\ oorCount' = newCount
     /\ cooldownUntil' = merged
     /\ armRecorded' = TRUE
     /\ lastArmReadKnown' = TRUE
     /\ lastExisting' = existing
     /\ lastDesired' = desired
     /\ lastHorizon' = merged
     /\ oorEscalationBroken' = (oorEscalationBroken \/ (actual /= expected))
     /\ UNCHANGED <<clock, closes, lossStreak, latestLossAt, trailingSum, hasPosition,
                    lastDensityClass, lastDensityDuration, lowYieldResetOor,
                    enteredDuringCooldown, exitBlockedByCooldown, enteredWithUnreadableLedger,
                    readErrorArmRecorded, readErrorExisting, readErrorHorizon,
                    staleCloseArmed>>

\* Low-yield exit: scale duration by fee density; preserve the OOR counter;
\* merge the horizon by MAX with the existing persisted cooldown.
LowYieldExit(class) ==
  LET duration == DensityDuration(class)
      existing == cooldownUntil
      desired == clock + duration
      merged == IF ReplaceExitHorizonBug THEN desired ELSE MaxNat(existing, desired)
  IN /\ ~CooldownReadError
     /\ lastDensityClass' = class
     /\ lastDensityDuration' = duration
     /\ cooldownUntil' = merged
     /\ armRecorded' = TRUE
     /\ lastArmReadKnown' = TRUE
     /\ lastExisting' = existing
     /\ lastDesired' = desired
     /\ lastHorizon' = merged
     /\ oorCount' = IF ResetOorCountOnLowYield THEN 0 ELSE oorCount
     /\ lowYieldResetOor' = (lowYieldResetOor \/ (oorCount' /= oorCount))
     /\ UNCHANGED <<clock, closes, lossStreak, latestLossAt, trailingSum, hasPosition,
                    oorEscalationBroken, enteredDuringCooldown,
                    exitBlockedByCooldown, enteredWithUnreadableLedger,
                    readErrorArmRecorded, readErrorExisting, readErrorHorizon,
                    staleCloseArmed>>

\* One priced-close observation: code 0 = unknown/non-finite OR immaterial
\* negative scratch close (neither counts nor breaks the streak), 1 =
\* material priced loss (records its close clock for the stale-close guard),
\* 2 = priced win/flat (resets).
RecordPricedClose(code) ==
  /\ closes < MaxCloses
  /\ closes' = closes + 1
  /\ lossStreak' = IF code = 1 THEN lossStreak + 1
                   ELSE IF code = 2 THEN 0
                   ELSE lossStreak
  /\ latestLossAt' = IF code = 1 THEN clock ELSE latestLossAt
  /\ trailingSum' = IF code = 1 THEN trailingSum - RealLoss
                    ELSE IF code = 2 THEN trailingSum + RealWin
                    ELSE trailingSum
  /\ UNCHANGED <<clock, oorCount, cooldownUntil, hasPosition,
                 lastDensityClass, lastDensityDuration, oorEscalationBroken,
                 lowYieldResetOor, armRecorded, lastExisting, lastDesired,
                 lastHorizon, enteredDuringCooldown, exitBlockedByCooldown, enteredWithUnreadableLedger,
                 lastArmReadKnown, readErrorArmRecorded, readErrorExisting, readErrorHorizon,
                 staleCloseArmed>>

\* Shared persisted cooldown arm with horizon merge by MAX. On a failed
\* existing-row read the readable arm is unreachable (see the *OnReadError
\* actions below): no merge can be computed against an unknown row.
ArmCooldown(desiredUntil) ==
  LET existing == cooldownUntil
      merged == IF ReplaceHorizonBug THEN desiredUntil
                ELSE MaxNat(existing, desiredUntil)
  IN /\ ~CooldownReadError
     /\ cooldownUntil' = merged
     /\ armRecorded' = TRUE
     /\ lastArmReadKnown' = TRUE
     /\ lastExisting' = existing
     /\ lastDesired' = desiredUntil
     /\ lastHorizon' = merged
     /\ UNCHANGED <<clock, oorCount, closes, lossStreak, latestLossAt, trailingSum,
                    hasPosition, lastDensityClass, lastDensityDuration,
                    oorEscalationBroken, lowYieldResetOor,
                    enteredDuringCooldown, exitBlockedByCooldown, enteredWithUnreadableLedger,
                    readErrorArmRecorded, readErrorExisting, readErrorHorizon,
                    staleCloseArmed>>

\* Pre-existing persisted horizon, seeded once before the read outage: the
\* row was written by an earlier readable arm, so it is a real horizon the
\* read-error arms must never shrink. Seed-only modeling device, enabled
\* only in CooldownReadError configs.
SeedExistingCooldown(value) ==
  /\ CooldownReadError
  /\ cooldownUntil = 0
  /\ value \in {StaticMs, KillSwitchCooldownMs, RepeatOorMs}
  /\ cooldownUntil' = value
  /\ armRecorded' = TRUE
  /\ lastArmReadKnown' = TRUE
  /\ lastExisting' = value
  /\ lastDesired' = value
  /\ lastHorizon' = value
  /\ UNCHANGED <<clock, oorCount, closes, lossStreak, latestLossAt, trailingSum,
                 hasPosition, lastDensityClass, lastDensityDuration,
                 oorEscalationBroken, lowYieldResetOor,
                 enteredDuringCooldown, exitBlockedByCooldown, enteredWithUnreadableLedger,
                 readErrorArmRecorded, readErrorExisting, readErrorHorizon,
                 staleCloseArmed>>

\* Read-failure breaker/kill-switch arm: the existing row is unreadable, so
\* no max can be computed. Fixed: defer (persisted horizon untouched).
\* ArmOnReadErrorBug: merge against a presumed-empty row and write the
\* desired horizon (setPoolCooldown INSERT OR REPLACE), shrinking any
\* longer persisted horizon.
ArmCooldownOnReadError(desiredUntil) ==
  LET existing == cooldownUntil
      merged == IF ArmOnReadErrorBug THEN desiredUntil ELSE existing
  IN /\ CooldownReadError
     /\ cooldownUntil' = merged
     /\ armRecorded' = TRUE
     /\ lastArmReadKnown' = FALSE
     /\ lastExisting' = existing
     /\ lastDesired' = desiredUntil
     /\ lastHorizon' = merged
     /\ readErrorArmRecorded' = TRUE
     /\ readErrorExisting' = existing
     /\ readErrorHorizon' = merged
     /\ UNCHANGED <<clock, oorCount, closes, lossStreak, latestLossAt, trailingSum,
                    hasPosition, lastDensityClass, lastDensityDuration,
                    oorEscalationBroken, lowYieldResetOor,
                    enteredDuringCooldown, exitBlockedByCooldown, enteredWithUnreadableLedger,
                    staleCloseArmed>>

\* Read-failure OOR-exit arm: same defer-or-shrink choice; the fixed model
\* also leaves the persisted OOR counter untouched (nothing is written).
OorExitOnReadError ==
  LET newCount == oorCount + 1
      expected == IF newCount >= MaxOorExits THEN RepeatOorMs ELSE OorMs
      actual == IF IgnoreOorEscalation THEN OorMs ELSE expected
      existing == cooldownUntil
      desired == clock + actual
      merged == IF ArmOnReadErrorBug THEN desired ELSE existing
  IN /\ CooldownReadError
     /\ oorCount < MaxCloses
     /\ oorCount' = IF ArmOnReadErrorBug THEN newCount ELSE oorCount
     /\ cooldownUntil' = merged
     /\ armRecorded' = TRUE
     /\ lastArmReadKnown' = FALSE
     /\ lastExisting' = existing
     /\ lastDesired' = desired
     /\ lastHorizon' = merged
     /\ readErrorArmRecorded' = TRUE
     /\ readErrorExisting' = existing
     /\ readErrorHorizon' = merged
     /\ oorEscalationBroken' = (oorEscalationBroken \/ (actual /= expected))
     /\ UNCHANGED <<clock, closes, lossStreak, latestLossAt, trailingSum, hasPosition,
                    lastDensityClass, lastDensityDuration, lowYieldResetOor,
                    enteredDuringCooldown, exitBlockedByCooldown, enteredWithUnreadableLedger,
                    staleCloseArmed>>

\* Read-failure low-yield arm: same defer-or-shrink choice; the OOR counter
\* is preserved on both paths (the defect here is horizon replacement).
LowYieldExitOnReadError(class) ==
  LET duration == DensityDuration(class)
      existing == cooldownUntil
      desired == clock + duration
      merged == IF ArmOnReadErrorBug THEN desired ELSE existing
  IN /\ CooldownReadError
     /\ lastDensityClass' = class
     /\ lastDensityDuration' = duration
     /\ cooldownUntil' = merged
     /\ armRecorded' = TRUE
     /\ lastArmReadKnown' = FALSE
     /\ lastExisting' = existing
     /\ lastDesired' = desired
     /\ lastHorizon' = merged
     /\ readErrorArmRecorded' = TRUE
     /\ readErrorExisting' = existing
     /\ readErrorHorizon' = merged
     /\ oorCount' = oorCount
     /\ lowYieldResetOor' = lowYieldResetOor
     /\ UNCHANGED <<clock, closes, lossStreak, latestLossAt, trailingSum, hasPosition,
                    oorEscalationBroken, enteredDuringCooldown,
                    exitBlockedByCooldown, enteredWithUnreadableLedger,
                    staleCloseArmed>>

\* Consecutive-loss breaker arm (findConsecutiveLossTrips). Disabled at 0.
\* The horizon is anchored to the newest material losing close: fixed model
\* caps desired at `latestLossAt + BreakerCooldownMs` (capped to now + cooldown)
\* and skips the arm entirely when that close already aged past the cooldown;
\* IgnoreStaleCloseGuard anchors to `clock` and arms anyway (retroactive ban).
BreakerScan ==
  LET existing == cooldownUntil
      staleLossUntil == latestLossAt + BreakerCooldownMs
      staleClose == staleLossUntil <= clock
      anchor == IF IgnoreStaleCloseGuard THEN clock ELSE latestLossAt
      desired == anchor + BreakerCooldownMs
      capped == IF desired < clock + BreakerCooldownMs THEN desired
                ELSE clock + BreakerCooldownMs
      merged == IF ReplaceHorizonBug THEN capped
                ELSE MaxNat(existing, capped)
  IN /\ 0 < MaxConsecLosses
     /\ lossStreak >= MaxConsecLosses
     /\ ~CooldownReadError
     /\ (IgnoreStaleCloseGuard \/ desired > clock)
     /\ cooldownUntil' = merged
     /\ armRecorded' = TRUE
     /\ lastArmReadKnown' = TRUE
     /\ lastExisting' = existing
     /\ lastDesired' = capped
     /\ lastHorizon' = merged
     /\ staleCloseArmed' = (staleCloseArmed \/ (staleClose /\ IgnoreStaleCloseGuard))
     /\ UNCHANGED <<clock, oorCount, closes, lossStreak, latestLossAt, trailingSum,
                    hasPosition, lastDensityClass, lastDensityDuration,
                    oorEscalationBroken, lowYieldResetOor,
                    enteredDuringCooldown, exitBlockedByCooldown, enteredWithUnreadableLedger,
                    readErrorArmRecorded, readErrorExisting, readErrorHorizon>>

\* Trailing-sum kill-switch arm (findPoolPnlKillSwitchTrips).
KillSwitchScan ==
  /\ trailingSum < TrailingThreshold
  /\ ArmCooldown(clock + KillSwitchCooldownMs)

\* ENTER: blocked while cooling down OR when the closed-ledger read failed;
\* the defects let it through and record the matching violation ghost.
\* A readable empty ledger is LedgerReadError = FALSE and does not block.
AttemptEnter ==
  LET ledgerBlocked == LedgerReadError /\ ~LedgerErrorAllowsEnter
      allowed == (IF CooldownAllowsEnter THEN TRUE ELSE ~CoolingDown) /\ ~ledgerBlocked
  IN /\ allowed => hasPosition' = TRUE
     /\ (~allowed) => hasPosition' = hasPosition
     /\ enteredDuringCooldown' =
          (enteredDuringCooldown \/ (allowed /\ CoolingDown))
     /\ enteredWithUnreadableLedger' =
          (enteredWithUnreadableLedger \/ (allowed /\ LedgerReadError))
     /\ UNCHANGED <<clock, oorCount, cooldownUntil, closes, lossStreak,
                    latestLossAt, trailingSum, lastDensityClass, lastDensityDuration,
                    oorEscalationBroken, lowYieldResetOor, armRecorded,
                    lastExisting, lastDesired, lastHorizon,
                    exitBlockedByCooldown, lastArmReadKnown,
                    readErrorArmRecorded, readErrorExisting, readErrorHorizon,
                    staleCloseArmed>>

\* EXIT: always allowed while a position exists, even during cooldown
\* (capital protection precedes every gate); the defect blocks it and records.
AttemptExit ==
  LET allowed == IF CooldownBlocksExit THEN hasPosition /\ ~CoolingDown
                 ELSE hasPosition
  IN /\ hasPosition
     /\ allowed => hasPosition' = FALSE
     /\ (~allowed) => hasPosition' = hasPosition
     /\ exitBlockedByCooldown' =
          (exitBlockedByCooldown \/ (hasPosition /\ CoolingDown /\ ~allowed))
     /\ UNCHANGED <<clock, oorCount, cooldownUntil, closes, lossStreak,
                    latestLossAt, trailingSum, lastDensityClass, lastDensityDuration,
                    oorEscalationBroken, lowYieldResetOor, armRecorded,
                    lastExisting, lastDesired, lastHorizon,
                    enteredDuringCooldown, enteredWithUnreadableLedger,
                    lastArmReadKnown, readErrorArmRecorded, readErrorExisting,
                    readErrorHorizon, staleCloseArmed>>

Next ==
  \/ RecordOorExit
  \/ \E class \in {"low", "mid", "high"}: LowYieldExit(class)
  \/ \E code \in {0, 1, 2}: RecordPricedClose(code)
  \/ BreakerScan
  \/ KillSwitchScan
  \/ \E value \in {StaticMs, KillSwitchCooldownMs, RepeatOorMs}: SeedExistingCooldown(value)
  \/ OorExitOnReadError
  \/ \E class \in {"low", "mid", "high"}: LowYieldExitOnReadError(class)
  \/ \E desired \in {clock + BreakerCooldownMs, clock + KillSwitchCooldownMs,
                      clock + FloorMs, clock + StaticMs}: ArmCooldownOnReadError(desired)
  \/ AttemptEnter
  \/ AttemptExit
  \/ Tick
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ clock \in 0..MaxClock
  /\ oorCount \in 0..MaxCloses
  /\ cooldownUntil \in 0..MaxClock + MaxNat(OorMs, MaxNat(RepeatOorMs, MaxNat(StaticMs, MaxNat(BreakerCooldownMs, KillSwitchCooldownMs))))
  /\ closes \in 0..MaxCloses
  /\ lossStreak \in 0..MaxCloses
  /\ latestLossAt \in 0..MaxClock
  /\ trailingSum \in (0 - MaxCloses * RealLoss)..(MaxCloses * RealWin)
  /\ hasPosition \in BOOLEAN
  /\ lastDensityClass \in {"low", "mid", "high"}
  /\ lastDensityDuration \in 0..StaticMs
  /\ oorEscalationBroken \in BOOLEAN
  /\ lowYieldResetOor \in BOOLEAN
  /\ armRecorded \in BOOLEAN
  /\ lastExisting \in Nat
  /\ lastDesired \in Nat
  /\ lastHorizon \in Nat
  /\ enteredDuringCooldown \in BOOLEAN
  /\ exitBlockedByCooldown \in BOOLEAN
  /\ enteredWithUnreadableLedger \in BOOLEAN
  /\ lastArmReadKnown \in BOOLEAN
  /\ readErrorArmRecorded \in BOOLEAN
  /\ readErrorExisting \in Nat
  /\ readErrorHorizon \in Nat
  /\ staleCloseArmed \in BOOLEAN

\* OOR escalation: at the threshold the repeat duration is used.
OorEscalationEscalates == oorEscalationBroken = FALSE

\* Low-yield exits never reset/demote the persisted OOR escalation count.
LowYieldPreservesOorCount == lowYieldResetOor = FALSE

\* Fee-density band: high density gives the floor, low density static, mid
\* the midpoint (monotone non-increasing as density rises).
FeeDensityBandMonotone ==
  lastDensityDuration = ExpectedDensityDuration(lastDensityClass)

\* Readable kill-switch/breaker/exit horizon merge is max(existing, desired).
\* A read-failure arm records lastArmReadKnown = FALSE instead: no merge was
\* computed against a known row, so max-merging is vacuous for that record
\* and ArmNeverShrinksOnReadError below carries the property.
HorizonMergeIsMax ==
  (~armRecorded) \/ (~lastArmReadKnown) \/ lastHorizon = MaxNat(lastExisting, lastDesired)

\* An arm attempted on a failed existing-row read never shrinks the
\* persisted horizon: the fixed model defers (horizon unchanged); writing
\* the desired horizon against a presumed-empty row can only shrink it.
ArmNeverShrinksOnReadError ==
  (~readErrorArmRecorded) \/ (readErrorHorizon >= readErrorExisting)

\* Cooldown blocks ENTER only.
CooldownBlocksEnter == enteredDuringCooldown = FALSE

\* Cooldown never blocks EXIT while a position exists.
CooldownNeverBlocksExit == exitBlockedByCooldown = FALSE

\* A failed closed-ledger read rejects ENTER (cooldown policy input), while a
\* readable empty ledger (LedgerReadError = FALSE) permits it.
UnreadableLedgerBlocksEnter ==
  (LedgerReadError = TRUE) => enteredWithUnreadableLedger = FALSE

\* Stale-close guard: a breaker close whose newest material loss is already
\* older than the cooldown never arms a fresh now-anchored cooldown (fixed:
\* skipped; IgnoreStaleCloseGuard anchors to clock and arms anyway).
StaleCloseNeverArms == staleCloseArmed = FALSE

====
