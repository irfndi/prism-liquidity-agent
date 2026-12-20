---- MODULE StaleRead ----
\* Formal model of the stale-position-read guard:
\*   engine/stale-position-read.ts  (effectiveStaleExitMs,
\*     StalePositionReadTracker.recordFailure / recordSuccess / status)
\*   engine/cycle/live-pool-valuation.ts (recordChainReadOutcome,
\*     refreshPositionValue valueMarkKnown), live-evaluate-pool.ts (stale set
\*     derived each cycle via status()), live-exit-evaluation.ts / live-rebalance-
\*     evaluation.ts / live-entry-gates.ts (mark-dependent EXIT legs suppressed
\*     while stale, forced EXIT at confidence 1, adds/repositions blocked).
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
\* This is a temporal model: the market clock advances (Tick), live reads
\* fail (Fail) or succeed (Success), and the decision loop may attempt a
\* mark-dependent exit (MarkExit) or an add (AttemptAdd) at any state.
\*
\* Run:
\*   bunx everystate -config StaleReadFixed.cfg StaleRead.tla
\*   bunx everystate -config StaleReadBuggy.cfg StaleRead.tla
\*   bunx everystate -config StaleReadBootBuggy.cfg StaleRead.tla
\*   bunx everystate -config StaleReadAddBuggy.cfg StaleRead.tla

EXTENDS Naturals, TLC

CONSTANTS
  StaleMs,           \* POSITION_STALE_READ_MS (0 disables the guard)
  ExitMs,            \* POSITION_STALE_EXIT_MS (0 disables forced exit)
  MaxClock,          \* bounded observation clock
  MaxFails,          \* bounded failure observations
  MarkArmed,         \* a mark-dependent EXIT trigger is present
  IgnoreSuppression, \* defect: mark-dependent exits fire on a blind mark
  AnchorAtAge,       \* defect: boot grace anchored at position age 0
  AllowStaleAdds     \* defect: adds/repositions allowed on a blind mark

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
  addWhileStale     \* counter: add fired on a blind mark

vars == <<clock, anchored, anchor, since, stale, forced, warned, failures,
          everSucceeded, firstFailAt, markExitWhileStale, addWhileStale>>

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

\* One cycle passes. `status()` recomputes since/stale/forced from the
\* stored anchor; before any read attempt (anchored = FALSE) it is FRESH.
Tick ==
  /\ clock < MaxClock
  /\ LET newClock == clock + 1
         newSince == IF anchored THEN newClock - anchor ELSE 0
         newStale == anchored /\ (StaleMs > 0) /\ newSince >= StaleMs
         newForced == newStale /\ EffectiveExitMs > 0 /\ newSince >= EffectiveExitMs
     IN /\ clock' = newClock
        /\ since' = newSince
        /\ stale' = newStale
        /\ forced' = newForced
        /\ UNCHANGED <<anchored, anchor, warned, failures, everSucceeded,
                       firstFailAt, markExitWhileStale, addWhileStale>>

\* `recordFailure(now)`: the first observed failure anchors the grace window
\* at now (since = 0). AnchorAtAge models the old boot defect (anchor = 0).
Fail ==
  /\ failures < MaxFails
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
        /\ UNCHANGED <<clock, everSucceeded, markExitWhileStale, addWhileStale>>

\* `recordSuccess(now)`: anchor = now, grace window restarts, stale/forced
\* clear, and the warn-once episode flag resets.
Success ==
  /\ anchored' = TRUE
  /\ anchor' = clock
  /\ since' = 0
  /\ stale' = FALSE
  /\ forced' = FALSE
  /\ warned' = FALSE
  /\ everSucceeded' = TRUE
  /\ UNCHANGED <<clock, failures, firstFailAt, markExitWhileStale, addWhileStale>>

\* A mark-dependent EXIT leg (TA-exhaustion, loss cap, dust, launch drawdown,
\* equity trailing stop) may vote only while the mark is fresh. IgnoreSuppression
\* models dropping the `isStaleRead(pos)` guards.
MarkExit ==
  /\ MarkArmed
  /\ (~stale \/ IgnoreSuppression)
  /\ markExitWhileStale = 0
  /\ markExitWhileStale' = IF stale THEN 1 ELSE markExitWhileStale
  /\ UNCHANGED <<clock, anchored, anchor, since, stale, forced, warned, failures,
                 everSucceeded, firstFailAt, addWhileStale>>

\* Adds / repositioning are blocked on a blind mark; AllowStaleAdds models
\* dropping those guards.
AttemptAdd ==
  /\ (~stale \/ AllowStaleAdds)
  /\ addWhileStale = 0
  /\ addWhileStale' = IF stale THEN 1 ELSE addWhileStale
  /\ UNCHANGED <<clock, anchored, anchor, since, stale, forced, warned, failures,
                 everSucceeded, firstFailAt, markExitWhileStale>>

Next == Tick \/ Fail \/ Success \/ MarkExit \/ AttemptAdd

Spec == Init /\ [][Next]_vars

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

====
