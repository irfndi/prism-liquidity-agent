---- MODULE DailyDrawdownLatch ----
\* Formal model of `engine/daily-drawdown-pause.ts`
\* decideDailyDrawdownPass + `engine/autonomous-runtime.ts`
\* shouldAutoResolveDailyDrawdownPause:
\*
\*   - resolution and arming are MUTUALLY EXCLUSIVE in one pass;
\*   - resolution requires recovery evidence in EVERY mode — shadow included:
\*     a still-breached USD drawdown never clears the latch;
\*   - while SOL enforcement is on, an unknown SOL drawdown blocks resolution;
\*   - canary day rollover alone does NOT resolve a still-breached pause (the
\*     reseeded drawdown can remain at or above the limit after realized
\*     losses); it must prove recovery like every other mode;
\*   - after a real recovery resolves the latch, a LATER pass may arm a new
\*     breach (pauseStatus becomes "none", then breached + Pass arms).
\*
\* Defect constant:
\*   DefectResolveOnRollover -> canary rollover resolves while the drawdown
\*     still breaches (ResolvedImpliesRecovered).
\*
\* Run:
\*   bunx everystate -config DailyDrawdownLatchFixed.cfg DailyDrawdownLatch.tla
\*   bunx everystate -config DailyDrawdownLatchRolloverBuggy.cfg DailyDrawdownLatch.tla

EXTENDS Naturals, TLC

CONSTANTS
  MaxUsdDrawdown,          \* MAX_DAILY_DRAWDOWN_PCT (percent)
  MaxSolDrawdown,          \* MAX_SOL_DAILY_DRAWDOWN_PCT (percent)
  SolEnforced,             \* SOL_DAILY_DRAWDOWN_ENABLED
  DefectResolveOnRollover  \* defect: rollover clears a still-breached pause

Modes == {"shadow", "canary", "live", "off"}
PauseStatuses == {"none", "daily_drawdown", "other"}
Drawdowns == 0..20

VARIABLES
  mode,           \* autonomous token mode
  pauseStatus,    \* "none" | "daily_drawdown" | "other"
  usdDrawdown,    \* measured daily USD drawdown percent
  solDrawdown,    \* measured daily SOL drawdown percent
  solKnown,       \* SOL drawdown was measurable this pass
  rollover,       \* UTC day boundary crossed this pass
  resolved,       \* this pass resolved the latch
  armed,          \* this pass armed a fresh daily_drawdown pause
  lastRecovered,  \* recovery predicate evaluated by the last pass
  lastBreached    \* breach predicate evaluated by the last pass

vars == <<mode, pauseStatus, usdDrawdown, solDrawdown, solKnown, rollover,
          resolved, armed, lastRecovered, lastBreached>>

Init ==
  /\ mode \in Modes
  /\ pauseStatus \in PauseStatuses
  /\ usdDrawdown = 0
  /\ solDrawdown = 0
  /\ solKnown = TRUE
  /\ rollover = FALSE
  /\ resolved = FALSE
  /\ armed = FALSE
  /\ lastRecovered = TRUE
  /\ lastBreached = FALSE

\* Configuration/observation edits between passes clear the last verdict so
\* the invariants only speak about the state a Pass just evaluated.
ResetVerdicts ==
  /\ resolved' = FALSE
  /\ armed' = FALSE
  /\ UNCHANGED <<lastRecovered, lastBreached>>

SetMode(m) ==
  /\ mode' = m
  /\ ResetVerdicts
  /\ UNCHANGED <<pauseStatus, usdDrawdown, solDrawdown, solKnown, rollover>>

SetPause(p) ==
  /\ pauseStatus' = p
  /\ ResetVerdicts
  /\ UNCHANGED <<mode, usdDrawdown, solDrawdown, solKnown, rollover>>

SetUsd(n) ==
  /\ usdDrawdown' = n
  /\ ResetVerdicts
  /\ UNCHANGED <<mode, pauseStatus, solDrawdown, solKnown, rollover>>

SetSol(known, n) ==
  /\ solKnown' = known
  /\ solDrawdown' = n
  /\ ResetVerdicts
  /\ UNCHANGED <<mode, pauseStatus, usdDrawdown, rollover>>

SetRollover(b) ==
  /\ rollover' = b
  /\ ResetVerdicts
  /\ UNCHANGED <<mode, pauseStatus, usdDrawdown, solDrawdown, solKnown>>

\* One scan-cycle latch decision. `solBlocks` is the SOL side of recovery:
\* an unknown SOL drawdown is not proof of recovery while enforcement is on.
Pass ==
  LET solBlocks == SolEnforced /\ (~solKnown \/ solDrawdown >= MaxSolDrawdown)
      breached ==
        usdDrawdown >= MaxUsdDrawdown
        \/ (SolEnforced /\ solKnown /\ solDrawdown >= MaxSolDrawdown)
      recovered == usdDrawdown < MaxUsdDrawdown /\ ~solBlocks
      defectResolve ==
        DefectResolveOnRollover /\ mode = "canary" /\ rollover /\ ~solBlocks
      resolveNow == pauseStatus = "daily_drawdown" /\ (recovered \/ defectResolve)
      armNow == ~resolveNow /\ pauseStatus = "none" /\ breached
  IN
  /\ resolved' = resolveNow
  /\ armed' = armNow
  /\ lastRecovered' = recovered
  /\ lastBreached' = breached
  /\ pauseStatus' = IF resolveNow THEN "none" ELSE IF armNow THEN "daily_drawdown" ELSE pauseStatus
  /\ UNCHANGED <<mode, usdDrawdown, solDrawdown, solKnown, rollover>>

Stutter == UNCHANGED vars

Next ==
  \/ \E m \in Modes: SetMode(m)
  \/ \E p \in PauseStatuses: SetPause(p)
  \/ \E n \in Drawdowns: SetUsd(n)
  \/ \E known \in BOOLEAN, n \in Drawdowns: SetSol(known, n)
  \/ \E b \in BOOLEAN: SetRollover(b)
  \/ Pass
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ mode \in Modes
  /\ pauseStatus \in PauseStatuses
  /\ usdDrawdown \in Drawdowns
  /\ solDrawdown \in Drawdowns
  /\ solKnown \in BOOLEAN
  /\ rollover \in BOOLEAN
  /\ resolved \in BOOLEAN
  /\ armed \in BOOLEAN
  /\ lastRecovered \in BOOLEAN
  /\ lastBreached \in BOOLEAN

\* Resolution and arming are one mutually exclusive decision.
NoResolveAndArmSamePass == ~(resolved /\ armed)

\* Every resolution (shadow included) is backed by recovery evidence.
ResolvedImpliesRecovered == resolved => lastRecovered

\* An unknown SOL drawdown holds the latch while SOL enforcement is on.
UnknownSolNeverResolves == (SolEnforced /\ ~solKnown) => ~resolved

\* Arming only happens on a known breach.
ArmedOnlyWhenBreached == armed => lastBreached

====
