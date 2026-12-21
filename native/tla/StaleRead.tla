---- MODULE StaleRead ----
\* Formal model of the stale-position-read guard:
\*   engine/stale-position-read.ts  (effectiveStaleExitMs,
\*     StalePositionReadTracker.recordFailure / recordSuccess / status)
\*   engine/cycle/live-pool-valuation.ts (recordChainReadOutcome,
\*     refreshPositionValue valueMarkKnown), live-evaluate-pool.ts (stale set
\*     derived each cycle via status()), live-exit-evaluation.ts (mark-dependent
\*     EXIT legs suppressed while stale, forced EXIT at confidence 1,
\*     launch/support-range lifecycle legs, valueMarkKnown provenance gates),
\*     live-rebalance-evaluation.ts / live-entry-gates.ts (adds/repositions
\*     blocked, stale ENTER gate).
\*
\* The 2026-12-14 field incident (CLAUDIA/USDC): the live position-value read
\* failed cycle after cycle, the decision loop kept the HODL-anchored blind
\* fallback mark, and mark-projection exits (TA-exhaustion, trailing stop,
\* loss cap) voted on it while the real executable value was far lower.
\*
\* Modeled tracker semantics (`StalePositionReadTracker`):
\*   - the FIRST observed failure anchors the grace window at `now` (since = 0),
\*     so a position opened long ago does not exit en masse at boot;
\*     `AnchorAtAge = TRUE` models the old position-age anchor defect;
\*   - `status()`/`recordFailure()` recompute
\*       since = now - anchor
\*       stale = staleMs > 0 /\ since >= staleMs
\*       forcedExit = stale /\ effectiveExitMs > 0 /\ since >= effectiveExitMs
\*     with effectiveExitMs = 0 when either threshold is <= 0, else
\*     max(staleExitMs, staleMs) (`effectiveStaleExitMs`);
\*   - `recordSuccess()` resets the anchor to now (since 0, stale/forced
\*     false, warn-once state cleared);
\*   - while stale: mark-dependent EXIT legs are suppressed and adds are
\*     blocked (`IgnoreSuppression` / `AllowStaleAdds` are the defective
\*     builds); the forced EXIT at confidence 1 is driven by `forced`.
\*
\* Mark provenance (`markKnown`, the model's `valueMarkKnown` abstraction):
\*   - `markKnown` is NOT `~stale`: a single failed live read already makes
\*     the fallback mark unknown (live-pool-valuation sets
\*     `valueMarkKnown = realMark !== null || (paper && markInputsFresh)`),
\*     while `stale` only flips after the grace window (and `Tick`, a pure
\*     `status()` recompute between observations, can make a previously
\*     verified mark stale without any new read verdict). `Fail` therefore
\*     clears `markKnown`, `Success` sets it, `Tick` leaves it unchanged.
\*   - Only a verified mark may raise the trailing-equity peak
\*     (`advanceEquityPeak` in engine/pnl.ts returns the peak unchanged for
\*     an unknown mark) — `PeakOnUnknown` models dropping that check.
\*   - Paper fee accrual (and its compounding) runs only on fresh mark
\*     inputs (`accruePaperPositionFees(markInputsFresh)` early-returns
\*     otherwise), and the live auto-compound pre-check likewise skips the
\*     claim while `valueMarkKnown === false` (live-claim-fees.ts) —
\*     `AccrueOnUnknown` models dropping those gates. This does NOT model
\*     the live on-chain `claimFees` sweep itself (real fees move on-chain
\*     and are credited at exit regardless); the gate modeled here is the
\*     notional paper accrual / compounding decision.
\*   - Launch take-profit (`evaluateLaunchTpExit`) requires `markKnown`;
\*     launch drawdown additionally requires `~stale` (a stale or unknown
\*     mark nulls `peakValueUsd`, disabling only that leg) —
\*     `LaunchTpOnUnknown` / `LaunchDrawdownOnUnknown` model dropping those
\*     guards. `AdvancePeak`/`AccrueFees`/`LaunchTpExit`/
\*     `LaunchDrawdownExit` are the evaluation attempts; their
\*     `*WhileUnknown` counters record a firing on bad provenance.
\*   - The launch timebox is mark-INDEPENDENT (age only) and keeps firing
\*     while stale/unknown (`launchPositionExit` timebox leg; the
\*     support-range age timebox and max-position-age legs are modeled in
\*     W15FastExit.tla) — `SuppressTimeboxOnStale` models wrongly gating it
\*     on the stale flag.
\*   - Forced exit liveness: once `forced` is observed, the phase-1 forced
\*     branch runs in that cycle's evaluation before any later read
\*     observation, so `Tick`/`Fail`/`Success` are disabled while
\*     `forced /\ ~exitAttempted` (`ForcedPending`) and `WF(ForcedExit)`
\*     forces the attempt — `ForcedEventuallyExitAttempted ==
\*     [](forced => <>exitAttempted)`. `SuppressForcedExit` models the
\*     forced branch being dropped (recorded by `forcedBlocked`).
\*     `exitAttempted` is sticky (a bounded-run counter in the style of the
\*     other `*WhileStale` counters), not a per-episode flag.
\*
\* This is a temporal model: the market clock advances (Tick), live reads
\* fail (Fail) or succeed (Success), and the decision loop may attempt a
\* mark-dependent exit (MarkExit), an add (AttemptAdd), a peak advance
\* (AdvancePeak), a fee accrual (AccrueFees), a launch TP / drawdown exit,
\* the mark-independent timebox, or the forced exit at any state.
\*
\* Not modeled (TS-only boundaries, kept honest in
\* `.opencode/skills/verify-stale-read-guard/SKILL.md`): exact equity/fee
\* arithmetic, pooled `poolStateFresh` nuances beyond the `markKnown`
\* abstraction, multi-position isolation, per-leg guard lists in
\* engine/cycle/ beyond the modeled shapes, and the on-chain exit/claim paths
\* that re-read fresh state.
\*
\* Run:
\*   bunx everystate -config StaleReadFixed.cfg StaleRead.tla
\*   bunx everystate -config StaleReadBuggy.cfg StaleRead.tla
\*   bunx everystate -config StaleReadBootBuggy.cfg StaleRead.tla
\*   bunx everystate -config StaleReadAddBuggy.cfg StaleRead.tla
\*   bunx everystate -config StaleReadPeakBuggy.cfg StaleRead.tla
\*   bunx everystate -config StaleReadAccrualBuggy.cfg StaleRead.tla
\*   bunx everystate -config StaleReadLaunchTpBuggy.cfg StaleRead.tla
\*   bunx everystate -config StaleReadLaunchDrawdownBuggy.cfg StaleRead.tla
\*   bunx everystate -config StaleReadTimeboxBuggy.cfg StaleRead.tla
\*   bunx everystate -config StaleReadForcedBuggy.cfg StaleRead.tla

EXTENDS Naturals, TLC

CONSTANTS
  StaleMs,           \* POSITION_STALE_READ_MS (0 disables the guard)
  ExitMs,            \* POSITION_STALE_EXIT_MS (0 disables forced exit)
  MaxClock,          \* bounded observation clock
  MaxFails,          \* bounded failure observations
  MarkArmed,         \* a mark-dependent EXIT trigger is present
  IgnoreSuppression, \* defect: mark-dependent exits fire on a blind mark
  AnchorAtAge,       \* defect: boot grace anchored at position age 0
  AllowStaleAdds,    \* defect: adds/repositions allowed on a blind mark
  PeakArmed,         \* a candidate equity value above the peak is present
  PeakOnUnknown,     \* defect: peak advances on an unknown mark
  AccrualArmed,      \* a paper fee accrual (or compound) is due this cycle
  AccrueOnUnknown,   \* defect: fees accrue/compound on an unknown mark
  LaunchArmed,       \* a launch TP and/or drawdown trigger is present
  LaunchTpOnUnknown, \* defect: launch TP fires on an unknown mark
  LaunchDrawdownOnUnknown, \* defect: launch drawdown fires on stale/unknown
  TimeboxArmed,      \* the (mark-independent) launch timebox is due
  SuppressTimeboxOnStale, \* defect: timebox suppressed while stale
  SuppressForcedExit \* defect: the forced-EXIT branch is dropped

NONE == MaxClock + 1

\* `effectiveStaleExitMs`: 0 when either threshold disables the guard, else
\* the clamped max so forced exit never precedes the stale threshold.
EffectiveExitMs ==
  IF StaleMs <= 0 \/ ExitMs <= 0 THEN 0
  ELSE IF ExitMs >= StaleMs THEN ExitMs ELSE StaleMs

VARIABLES
  clock,            \* current observation time (cycles)
  anchored,         \* tracker has a lastSuccessAtMs entry
  anchor,           \* lastSuccessAtMs (or first-failure anchor when unset)
  since,            \* now - anchor as of the last observation
  stale,            \* last observed stale flag
  forced,           \* last observed forcedExit flag
  warned,           \* warn-once episode flag
  failures,         \* recordFailure observations so far
  everSucceeded,    \* recordSuccess has run at least once
  firstFailAt,      \* clock of the first-ever failure (NONE = none yet)
  markExitWhileStale, \* counter: mark-dependent EXIT fired on a blind mark
  addWhileStale,    \* counter: add fired on a blind mark
  markKnown,        \* valueMarkKnown: the current mark is verified/fresh
  peak,             \* trailing-equity peak (0 = seeded baseline, 2 = raised)
  peakRaisedOnUnknown, \* counter: peak raised by an unknown mark
  accruedFees,      \* a paper fee accrual/compounding has booked (0/1)
  accrualWhileUnknown, \* counter: fees accrued on an unknown mark
  launchTpExited,   \* launch take-profit EXIT has fired
  tpWhileUnknown,   \* counter: launch TP fired on an unknown mark
  launchDrawdownExited, \* launch drawdown EXIT has fired
  drawdownWhileUnknown, \* counter: launch drawdown fired on stale/unknown
  timeboxExitAttempted, \* mark-independent timebox EXIT has fired
  timeboxBlockedWhileStale, \* counter: timebox suppressed while stale
  exitAttempted,    \* forced EXIT has been attempted (sticky, bounded run)
  forcedBlocked     \* counter: forced EXIT evaluation blocked the attempt

vars == <<clock, anchored, anchor, since, stale, forced, warned, failures,
          everSucceeded, firstFailAt, markExitWhileStale, addWhileStale,
          markKnown, peak, peakRaisedOnUnknown, accruedFees,
          accrualWhileUnknown, launchTpExited, tpWhileUnknown,
          launchDrawdownExited, drawdownWhileUnknown, timeboxExitAttempted,
          timeboxBlockedWhileStale, exitAttempted, forcedBlocked>>

\* A forced exit is pending evaluation: no later read observation may clear
\* `forced` before the phase-1 forced branch has run this cycle.
ForcedPending == forced /\ ~exitAttempted

Init ==
  /\ clock = 0
  /\ anchored = FALSE
  /\ anchor = 0
  /\ since = 0
  /\ stale = FALSE
  /\ forced = FALSE
  /\ warned = FALSE
  /\ failures = 0
  /\ everSucceeded = FALSE
  /\ firstFailAt = NONE
  /\ markExitWhileStale = 0
  /\ addWhileStale = 0
  /\ markKnown = FALSE
  /\ peak = 0
  /\ peakRaisedOnUnknown = 0
  /\ accruedFees = 0
  /\ accrualWhileUnknown = 0
  /\ launchTpExited = FALSE
  /\ tpWhileUnknown = 0
  /\ launchDrawdownExited = FALSE
  /\ drawdownWhileUnknown = 0
  /\ timeboxExitAttempted = FALSE
  /\ timeboxBlockedWhileStale = 0
  /\ exitAttempted = FALSE
  /\ forcedBlocked = 0

\* One cycle passes. `status()` recomputes since/stale/forced from the
\* stored anchor; before any read attempt (anchored = FALSE) it is FRESH.
\* Time alone neither verifies nor invalidates the mark (`markKnown`
\* unchanged), and a pending forced exit is evaluated before the next cycle.
Tick ==
  /\ clock < MaxClock
  /\ ~ForcedPending
  /\ LET newClock == clock + 1
         newSince == IF anchored THEN newClock - anchor ELSE 0
         newStale == anchored /\ (StaleMs > 0) /\ newSince >= StaleMs
         newForced == newStale /\ EffectiveExitMs > 0 /\ newSince >= EffectiveExitMs
     IN /\ clock' = newClock
        /\ since' = newSince
        /\ stale' = newStale
        /\ forced' = newForced
        /\ UNCHANGED <<anchored, anchor, warned, failures, everSucceeded,
                       firstFailAt, markExitWhileStale, addWhileStale,
                       markKnown, peak, peakRaisedOnUnknown, accruedFees,
                       accrualWhileUnknown, launchTpExited, tpWhileUnknown,
                       launchDrawdownExited, drawdownWhileUnknown,
                       timeboxExitAttempted, timeboxBlockedWhileStale,
                       exitAttempted, forcedBlocked>>

\* `recordFailure(now)`: the first observed failure anchors the grace window
\* at now (since = 0). AnchorAtAge models the old boot defect (anchor = 0).
\* A failed read also makes the fallback mark unknown (`markKnown' = FALSE`)
\* immediately, long before the stale threshold flips.
Fail ==
  /\ failures < MaxFails
  /\ ~ForcedPending
  /\ LET newAnchor == IF anchored THEN anchor
                     ELSE IF AnchorAtAge THEN 0 ELSE clock
         newSince == clock - newAnchor
         newStale == (StaleMs > 0) /\ newSince >= StaleMs
         newForced == newStale /\ EffectiveExitMs > 0 /\ newSince >= EffectiveExitMs
     IN /\ anchored' = TRUE
        /\ anchor' = newAnchor
        /\ since' = newSince
        /\ stale' = newStale
        /\ forced' = newForced
        /\ warned' = (warned \/ newStale)
        /\ failures' = failures + 1
        /\ firstFailAt' = IF firstFailAt = NONE THEN clock ELSE firstFailAt
        /\ markKnown' = FALSE
        /\ UNCHANGED <<clock, everSucceeded, markExitWhileStale, addWhileStale,
                       peak, peakRaisedOnUnknown, accruedFees,
                       accrualWhileUnknown, launchTpExited, tpWhileUnknown,
                       launchDrawdownExited, drawdownWhileUnknown,
                       timeboxExitAttempted, timeboxBlockedWhileStale,
                       exitAttempted, forcedBlocked>>

\* `recordSuccess(now)`: anchor = now, grace window restarts, stale/forced
\* clear, the warn-once episode flag resets, and the mark is verified.
Success ==
  /\ ~ForcedPending
  /\ anchored' = TRUE
  /\ anchor' = clock
  /\ since' = 0
  /\ stale' = FALSE
  /\ forced' = FALSE
  /\ warned' = FALSE
  /\ everSucceeded' = TRUE
  /\ markKnown' = TRUE
  /\ UNCHANGED <<clock, failures, firstFailAt, markExitWhileStale, addWhileStale,
                 peak, peakRaisedOnUnknown, accruedFees, accrualWhileUnknown,
                 launchTpExited, tpWhileUnknown, launchDrawdownExited,
                 drawdownWhileUnknown, timeboxExitAttempted,
                 timeboxBlockedWhileStale, exitAttempted, forcedBlocked>>

\* A mark-dependent EXIT leg (TA-exhaustion, loss cap, dust, launch drawdown,
\* equity trailing stop) may vote only while the mark is fresh. IgnoreSuppression
\* models dropping the `isStaleRead(pos)` guards.
MarkExit ==
  /\ MarkArmed
  /\ (~stale \/ IgnoreSuppression)
  /\ markExitWhileStale = 0
  /\ markExitWhileStale' = IF stale THEN 1 ELSE markExitWhileStale
  /\ UNCHANGED <<clock, anchored, anchor, since, stale, forced, warned, failures,
                 everSucceeded, firstFailAt, addWhileStale, markKnown, peak,
                 peakRaisedOnUnknown, accruedFees, accrualWhileUnknown,
                 launchTpExited, tpWhileUnknown, launchDrawdownExited,
                 drawdownWhileUnknown, timeboxExitAttempted,
                 timeboxBlockedWhileStale, exitAttempted, forcedBlocked>>

\* Adds / repositioning are blocked on a blind mark; AllowStaleAdds models
\* dropping those guards.
AttemptAdd ==
  /\ (~stale \/ AllowStaleAdds)
  /\ addWhileStale = 0
  /\ addWhileStale' = IF stale THEN 1 ELSE addWhileStale
  /\ UNCHANGED <<clock, anchored, anchor, since, stale, forced, warned, failures,
                 everSucceeded, firstFailAt, markExitWhileStale, markKnown, peak,
                 peakRaisedOnUnknown, accruedFees, accrualWhileUnknown,
                 launchTpExited, tpWhileUnknown, launchDrawdownExited,
                 drawdownWhileUnknown, timeboxExitAttempted,
                 timeboxBlockedWhileStale, exitAttempted, forcedBlocked>>

\* `advanceEquityPeak`: only a verified mark raises the peak. The candidate
\* equity (2) exceeds the seeded baseline (0); PeakOnUnknown models dropping
\* the `valueMarkKnown` check in engine/pnl.ts.
AdvancePeak ==
  /\ PeakArmed
  /\ peakRaisedOnUnknown = 0
  /\ peak' = IF markKnown \/ PeakOnUnknown THEN 2 ELSE peak
  /\ peakRaisedOnUnknown' =
       IF ~markKnown /\ PeakOnUnknown THEN 1 ELSE peakRaisedOnUnknown
  /\ UNCHANGED <<clock, anchored, anchor, since, stale, forced, warned, failures,
                 everSucceeded, firstFailAt, markExitWhileStale, addWhileStale,
                 markKnown, accruedFees, accrualWhileUnknown, launchTpExited,
                 tpWhileUnknown, launchDrawdownExited, drawdownWhileUnknown,
                 timeboxExitAttempted, timeboxBlockedWhileStale, exitAttempted,
                 forcedBlocked>>

\* Paper fee accrual / live compound pre-check: books only on verified mark
\* inputs. AccrueOnUnknown models dropping `markInputsFresh` /
\* `valueMarkKnown === false` gates.
AccrueFees ==
  /\ AccrualArmed
  /\ accrualWhileUnknown = 0
  /\ accruedFees' = IF markKnown \/ AccrueOnUnknown THEN 1 ELSE accruedFees
  /\ accrualWhileUnknown' =
       IF ~markKnown /\ AccrueOnUnknown THEN 1 ELSE accrualWhileUnknown
  /\ UNCHANGED <<clock, anchored, anchor, since, stale, forced, warned, failures,
                 everSucceeded, firstFailAt, markExitWhileStale, addWhileStale,
                 markKnown, peak, peakRaisedOnUnknown, launchTpExited,
                 tpWhileUnknown, launchDrawdownExited, drawdownWhileUnknown,
                 timeboxExitAttempted, timeboxBlockedWhileStale, exitAttempted,
                 forcedBlocked>>

\* Launch take-profit: mark-dependent on `valueMarkKnown` alone.
LaunchTpExit ==
  /\ LaunchArmed
  /\ tpWhileUnknown = 0
  /\ launchTpExited' = IF markKnown \/ LaunchTpOnUnknown THEN TRUE ELSE launchTpExited
  /\ tpWhileUnknown' =
       IF ~markKnown /\ LaunchTpOnUnknown THEN 1 ELSE tpWhileUnknown
  /\ UNCHANGED <<clock, anchored, anchor, since, stale, forced, warned, failures,
                 everSucceeded, firstFailAt, markExitWhileStale, addWhileStale,
                 markKnown, peak, peakRaisedOnUnknown, accruedFees,
                 accrualWhileUnknown, launchDrawdownExited, drawdownWhileUnknown,
                 timeboxExitAttempted, timeboxBlockedWhileStale, exitAttempted,
                 forcedBlocked>>

\* Launch drawdown: disabled when the mark is stale OR unknown (the peak
\* input is nulled), so a legitimate firing requires `markKnown /\ ~stale`.
LaunchDrawdownExit ==
  /\ LaunchArmed
  /\ drawdownWhileUnknown = 0
  /\ launchDrawdownExited' =
       IF (markKnown /\ ~stale) \/ LaunchDrawdownOnUnknown
       THEN TRUE ELSE launchDrawdownExited
  /\ drawdownWhileUnknown' =
       IF LaunchDrawdownOnUnknown /\ ~(markKnown /\ ~stale)
       THEN 1 ELSE drawdownWhileUnknown
  /\ UNCHANGED <<clock, anchored, anchor, since, stale, forced, warned, failures,
                 everSucceeded, firstFailAt, markExitWhileStale, addWhileStale,
                 markKnown, peak, peakRaisedOnUnknown, accruedFees,
                 accrualWhileUnknown, launchTpExited, tpWhileUnknown,
                 timeboxExitAttempted, timeboxBlockedWhileStale, exitAttempted,
                 forcedBlocked>>

\* Launch timebox: age-based and mark-INDEPENDENT — fires while stale and
\* while the mark is unknown. SuppressTimeboxOnStale models gating it on
\* the stale flag (the drawdown-leg defect applied to the whole lifecycle).
TimeboxExit ==
  /\ TimeboxArmed
  /\ timeboxBlockedWhileStale = 0
  /\ timeboxExitAttempted' =
       IF ~stale \/ ~SuppressTimeboxOnStale THEN TRUE ELSE timeboxExitAttempted
  /\ timeboxBlockedWhileStale' =
       IF stale /\ SuppressTimeboxOnStale THEN 1 ELSE timeboxBlockedWhileStale
  /\ UNCHANGED <<clock, anchored, anchor, since, stale, forced, warned, failures,
                 everSucceeded, firstFailAt, markExitWhileStale, addWhileStale,
                 markKnown, peak, peakRaisedOnUnknown, accruedFees,
                 accrualWhileUnknown, launchTpExited, tpWhileUnknown,
                 launchDrawdownExited, drawdownWhileUnknown, exitAttempted,
                 forcedBlocked>>

\* Phase-1 forced EXIT (confidence 1): evaluated in the cycle that observes
\* `forced`, before any later read can clear it. SuppressForcedExit models
\* dropping the branch, recorded by `forcedBlocked`.
ForcedExit ==
  /\ forced
  /\ ~exitAttempted
  /\ forcedBlocked = 0
  /\ exitAttempted' = ~SuppressForcedExit
  /\ forcedBlocked' = IF SuppressForcedExit THEN 1 ELSE forcedBlocked
  /\ UNCHANGED <<clock, anchored, anchor, since, stale, forced, warned, failures,
                 everSucceeded, firstFailAt, markExitWhileStale, addWhileStale,
                 markKnown, peak, peakRaisedOnUnknown, accruedFees,
                 accrualWhileUnknown, launchTpExited, tpWhileUnknown,
                 launchDrawdownExited, drawdownWhileUnknown,
                 timeboxExitAttempted, timeboxBlockedWhileStale>>

Stutter == UNCHANGED vars

Next == Tick \/ Fail \/ Success \/ MarkExit \/ AttemptAdd \/ AdvancePeak
          \/ AccrueFees \/ LaunchTpExit \/ LaunchDrawdownExit \/ TimeboxExit
          \/ ForcedExit \/ Stutter

\* Weak fairness on the forced branch: a continuously pending forced EXIT
\* must eventually be attempted in the same cycle evaluation.
Spec == Init /\ [][Next]_vars /\ WF_vars(ForcedExit)

TypeInvariant ==
  /\ clock \in 0..MaxClock
  /\ anchored \in BOOLEAN
  /\ anchor \in 0..MaxClock
  /\ since \in 0..MaxClock
  /\ stale \in BOOLEAN
  /\ forced \in BOOLEAN
  /\ warned \in BOOLEAN
  /\ failures \in 0..MaxFails
  /\ everSucceeded \in BOOLEAN
  /\ firstFailAt \in 0..NONE
  /\ markExitWhileStale \in 0..1
  /\ addWhileStale \in 0..1
  /\ markKnown \in BOOLEAN
  /\ peak \in 0..2
  /\ peakRaisedOnUnknown \in 0..1
  /\ accruedFees \in 0..1
  /\ accrualWhileUnknown \in 0..1
  /\ launchTpExited \in BOOLEAN
  /\ tpWhileUnknown \in 0..1
  /\ launchDrawdownExited \in BOOLEAN
  /\ drawdownWhileUnknown \in 0..1
  /\ timeboxExitAttempted \in BOOLEAN
  /\ timeboxBlockedWhileStale \in 0..1
  /\ exitAttempted \in BOOLEAN
  /\ forcedBlocked \in 0..1

\* The tracker's since/stale/forced recomputation agrees with the stored
\* anchor after every action.
SinceConsistent ==
  IF anchored
  THEN since = clock - anchor
  ELSE since = 0
StaleRequiresSince == stale => StaleMs > 0 /\ since >= StaleMs
ForcedImpliesStale == forced => stale
ForcedOnlyAtEffectiveExit ==
  forced => EffectiveExitMs > 0 /\ since >= EffectiveExitMs
WarnedOnlyWhileStale == warned => stale

\* Boot grace: before any successful read, the first observed failure anchors
\* the grace window at its own observation clock (since = 0), never at the
\* position's age. Violated by AnchorAtAge = TRUE.
BootGraceAnchorsAtFirstFailure ==
  ( (~everSucceeded) /\ (firstFailAt /= NONE) ) => anchor = firstFailAt

\* No mark-dependent EXIT leg votes on a blind (stale) mark. Violated by
\* IgnoreSuppression = TRUE.
BlindMarkExitNeverFires == markExitWhileStale = 0

\* No add / reposition executes on a blind (stale) mark. Violated by
\* AllowStaleAdds = TRUE.
NoStaleAdds == addWhileStale = 0

\* The trailing-equity peak is raised only by a verified mark. Violated by
\* PeakOnUnknown = TRUE (`advanceEquityPeak` without its provenance check).
UnknownMarkNeverRaisesPeak == peakRaisedOnUnknown = 0

\* No fee accrues/compounds on an unknown mark (`markKnown` = verified
\* current inputs). Violated by AccrueOnUnknown = TRUE.
StaleNeverAccrues == accrualWhileUnknown = 0

\* Launch take-profit requires a verified mark. Violated by
\* LaunchTpOnUnknown = TRUE.
LaunchTpNeverOnUnknownMark == tpWhileUnknown = 0

\* Launch drawdown requires a verified, non-stale mark. Violated by
\* LaunchDrawdownOnUnknown = TRUE.
LaunchDrawdownNeverOnUnknownMark == drawdownWhileUnknown = 0

\* The mark-independent timebox is never suppressed by a stale mark.
\* Violated by SuppressTimeboxOnStale = TRUE.
TimeboxNeverSuppressedWhileStale == timeboxBlockedWhileStale = 0

\* A forced EXIT evaluation is never blocked. Violated by
\* SuppressForcedExit = TRUE.
NoForcedExitBlocked == forcedBlocked = 0

\* Liveness: every observed forced state eventually attempts the EXIT
\* (phase-1 forced branch, weak fairness, no later read clearing `forced`
\* first). Checked as a PROPERTY in StaleReadFixed.cfg only.
ForcedEventuallyExitAttempted == [](forced => <>exitAttempted)

====
