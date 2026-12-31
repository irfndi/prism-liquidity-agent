---- MODULE WinAwareChurnCap ----
\* Formal model of the win-aware per-pool daily churn cap (PR #1312), 1:1
\* with `engine/churn-guard.ts:resolveEffectiveDailyChurnCap`:
\*
\*   resolveEffectiveDailyChurnCap({ baseCap, winCap, latestClose }):
\*     - baseCap <= 0 (gate disabled): returns baseCap unchanged;
\*     - winCap <= baseCap (incl. default 0 = off): returns baseCap unchanged;
\*     - winCap > baseCap and latestClose.realizedPnlUsd is a measured finite
\*       win (> 0): returns winCap (win-aware bonus);
\*     - missing/unpriced NULL PnL, breakeven, or loss: fails closed to baseCap.
\*
\* The model follows a multi-trade daily lifecycle:
\*   ~open -> ENTER (open' = TRUE, entriesToday + 1) -> EXIT (open' = FALSE)
\*   plus a new close outcome (win/loss/breakeven/unpriced), dayReset (entriesToday = 0),
\*   and an open position needing EXIT while entriesToday >= effectiveCap.
\* EXIT is never restricted by the churn cap; only new capital is rationed.
\*
\* Switches (all FALSE = fixed production cap; each TRUE isolates exactly one
\* negative control):
\*   AllowBonusOnLoss       TRUE = loss close still elevates to winCap
\*                                 (LossNeverGetsWinBonus fails)
\*   AllowBonusOnUnpriced   TRUE = unpriced/none close elevates to winCap
\*                                 (UnpricedNeverGetsWinBonus fails)
\*   IgnoreEffectiveCap     TRUE = ENTER ignores entriesToday >= effectiveCap
\*                                 (EntriesNeverExceedEffectiveCap fails)
\*   BlockExitOnChurnCap    TRUE = churn cap blocks a due EXIT
\*                                 (ExitNeverBlockedByChurnCap fails)
\*
\* Run:
\*   bunx everystate -config WinAwareChurnCapFixed.cfg WinAwareChurnCap.tla
\*   bunx everystate -config WinAwareChurnCapLossBonusBuggy.cfg WinAwareChurnCap.tla
\*   bunx everystate -config WinAwareChurnCapUnpricedBonusBuggy.cfg WinAwareChurnCap.tla
\*   bunx everystate -config WinAwareChurnCapExceedBuggy.cfg WinAwareChurnCap.tla
\*   bunx everystate -config WinAwareChurnCapExitBlockedBuggy.cfg WinAwareChurnCap.tla

EXTENDS Integers, TLC

CONSTANTS
  BaseCap,                \* CHURN_MAX_ENTRIES_PER_POOL_PER_DAY
  WinCap,                 \* CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY
  MaxEntries,             \* bounded entriesToday range
  MaxSteps,               \* bounded action steps
  AllowBonusOnLoss,       \* defect: loss close receives win bonus
  AllowBonusOnUnpriced,   \* defect: unpriced/none close receives win bonus
  IgnoreEffectiveCap,     \* defect: ENTER ignores effectiveCap
  BlockExitOnChurnCap     \* defect: churn cap suppresses a due EXIT

LatestCloses == {"none", "win", "loss", "breakeven", "unpriced"}

CloseOutcomes == {"win", "loss", "breakeven", "unpriced"}

MaxInt(a, b) == IF a >= b THEN a ELSE b

MaxCap == MaxInt(BaseCap, WinCap)

\* Exact model of resolveEffectiveDailyChurnCap. Fail-closed by construction:
\* only a measured win (> 0) elevates to winCap; loss, unpriced/NULL and none
\* keep baseCap unless the matching defect switch is on.
ResolveCap(latest) ==
  IF BaseCap <= 0 THEN BaseCap
  ELSE IF WinCap <= BaseCap THEN BaseCap
  ELSE IF latest = "win" THEN WinCap
  ELSE IF ((latest = "loss" \/ latest = "breakeven") /\ AllowBonusOnLoss)
       \/ ((latest = "unpriced" \/ latest = "none") /\ AllowBonusOnUnpriced)
       THEN WinCap
  ELSE BaseCap

VARIABLES
  entriesToday,           \* ENTERs on this pool within the UTC day
  open,                   \* a position is currently open
  exitNeeded,             \* the open position needs EXIT
  latestClose,            \* newest closed row PnL class
  effectiveCap,           \* resolved daily churn cap for this pool
  overCapEnter,           \* ghost: ENTER admitted while entriesToday >= effectiveCap
  exitBlocked,            \* ghost: due EXIT suppressed by the churn cap
  steps                   \* bounded step counter

vars ==
  <<entriesToday, open, exitNeeded, latestClose, effectiveCap, overCapEnter,
    exitBlocked, steps>>

Init ==
  /\ entriesToday = 0
  /\ open = FALSE
  /\ exitNeeded = FALSE
  /\ latestClose = "none"
  /\ effectiveCap = BaseCap
  /\ overCapEnter = FALSE
  /\ exitBlocked = FALSE
  /\ steps = 0

\* ENTER a new position while entriesToday < effectiveCap (or under defect).
\* A capped pool rejects ENTER; only new capital is rationed.
Enter ==
  /\ steps < MaxSteps
  /\ ~open
  /\ entriesToday < MaxEntries
  /\ (entriesToday < effectiveCap \/ IgnoreEffectiveCap)
  /\ open' = TRUE
  /\ entriesToday' = entriesToday + 1
  /\ exitNeeded' = FALSE
  /\ overCapEnter' = (overCapEnter \/ (entriesToday >= effectiveCap))
  /\ steps' = steps + 1
  /\ UNCHANGED <<latestClose, effectiveCap, exitBlocked>>

\* The open position develops a due EXIT (capital protection).
NeedExit ==
  /\ steps < MaxSteps
  /\ open
  /\ ~exitNeeded
  /\ exitNeeded' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED
       <<entriesToday, open, latestClose, effectiveCap, overCapEnter,
         exitBlocked>>

\* EXIT evaluation: EXIT is never blocked by the daily churn cap, even when
\* entriesToday >= effectiveCap. BlockExitOnChurnCap models the defect.
ExitPosition ==
  /\ steps < MaxSteps
  /\ open
  /\ exitNeeded
  /\ LET blocked == BlockExitOnChurnCap /\ entriesToday >= effectiveCap
         allowed == ~blocked
     IN /\ exitBlocked' = (exitBlocked \/ blocked)
        /\ open' = (IF allowed THEN FALSE ELSE open)
        /\ exitNeeded' = (IF allowed THEN FALSE ELSE exitNeeded)
  /\ steps' = steps + 1
  /\ UNCHANGED <<entriesToday, latestClose, effectiveCap, overCapEnter>>

\* A closed position records the newest close PnL class and re-resolves the
\* effective daily churn cap (only a measured win gets the win bonus).
RecordClose(outcome) ==
  /\ steps < MaxSteps
  /\ ~open
  /\ outcome \in CloseOutcomes
  /\ latestClose' = outcome
  /\ effectiveCap' = ResolveCap(outcome)
  /\ steps' = steps + 1
  /\ UNCHANGED <<entriesToday, open, exitNeeded, overCapEnter, exitBlocked>>

\* UTC day reset: today's entry count returns to 0 while the newest closed row
\* (latestClose) and its resolved effectiveCap are preserved across the day
\* boundary (matching engine/cycle/live-entry-gates.ts reading the latest
\* closed row regardless of day).
DayReset ==
  /\ steps < MaxSteps
  /\ entriesToday' = 0
  /\ steps' = steps + 1
  /\ UNCHANGED <<open, exitNeeded, latestClose, effectiveCap, overCapEnter,
                 exitBlocked>>

Stutter == UNCHANGED vars

Next ==
  \/ Enter
  \/ NeedExit
  \/ ExitPosition
  \/ (\E outcome \in CloseOutcomes: RecordClose(outcome))
  \/ DayReset
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ entriesToday \in 0..MaxEntries
  /\ open \in BOOLEAN
  /\ exitNeeded \in BOOLEAN
  /\ latestClose \in LatestCloses
  /\ effectiveCap \in 0..MaxCap
  /\ overCapEnter \in BOOLEAN
  /\ exitBlocked \in BOOLEAN
  /\ steps \in 0..MaxSteps

\* A losing or breakeven close never earns the win bonus: the effective cap
\* stays strictly baseCap. Violated by AllowBonusOnLoss = TRUE.
LossNeverGetsWinBonus ==
  ((latestClose = "loss") \/ (latestClose = "breakeven")) =>
    (effectiveCap = BaseCap)

\* An unpriced/NULL/missing close never earns the win bonus: fail closed to
\* baseCap. Violated by AllowBonusOnUnpriced = TRUE.
UnpricedNeverGetsWinBonus ==
  ((latestClose = "unpriced") \/ (latestClose = "none")) =>
    (effectiveCap = BaseCap)

\* No ENTER is admitted while entriesToday >= effectiveCap, and the daily count
\* never exceeds Max(BaseCap, WinCap) even on a winning streak.
\* Violated by IgnoreEffectiveCap = TRUE.
EntriesNeverExceedEffectiveCap ==
  /\ overCapEnter = FALSE
  /\ entriesToday <= MaxCap

\* A due EXIT on an open position is never blocked by the daily churn cap,
\* even when entriesToday >= effectiveCap. Violated by BlockExitOnChurnCap = TRUE.
ExitNeverBlockedByChurnCap ==
  exitBlocked = FALSE

====
