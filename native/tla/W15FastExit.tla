---- MODULE W15FastExit ----
\* Formal model of the mark-INDEPENDENT fast EXIT lanes and their precedence
\* over stale reads and ENTER-only gates:
\*   engine/cycle/live-exit-evaluation.ts
\*     - W15 depeg / liquidity-drain legs (`frame.w15Signals.depeg` /
\*       `liquidityDrain` in checkDeterministicExits -> conf1 EXIT; signals
\*       from detectDepegAndLiquidityDrain over the pool + snapshot history,
\*       no position-mark input and no `isStaleRead` guard on that branch);
\*     - RWA session-risk EXIT (`pushRwaMarketHoursExit` in
\*       runPhase1ExitEvaluation: time/pool-mint based only, before the
\*       hot-window skip, "a cached pool state or failed mark cannot
\*       suppress the session-risk exit");
\*     - launch timebox + support-range age timebox + max-position-age
\*       (age/metadata based legs that keep firing in a degraded cycle;
\*       the support-price invalidation leg stays disabled without a fresh
\*       price and is NOT modeled here);
\*     - pool-metrics fee/IL EXIT (measured fee ratio + known bin
\*       utilization; pool-observation based, not position-mark based).
\*   engine/risk-service.ts `evaluateRisk` gate 1: EXIT is always approved
\*     before the confidence gate and every structural ENTER/REBALANCE gate
\*     (cooldowns block ENTER only; see Cooldown.tla / PositionsRisk.tla).
\*
\* Deliberately EXCLUDED from `AnyTrigger`: the position-MARK-dependent
\* exits — IL-dominance, trailing stop, loss cap, dust, TA-exhaustion,
\* TA profit-lock, launch TP/drawdown. Those price `currentValueUsd` /
\* `valueMarkKnown` and are suppressed while stale in production; they are
\* modeled in StaleRead.tla (`MarkExit`, `LaunchTpExit`,
\* `LaunchDrawdownExit`). Calling IL-dominance or the trailing stop
\* "mark-independent" would misdescribe the code: both early-return on
\* `isStaleRead(pos)` / unknown marks.
\*
\* One position on one pool. Hostile environment is nondeterministic at
\* Init and may flip before any exit (Flip* actions): the position mark is
\* stale (`stale`, the StaleRead tracker flag), the current mark is unknown
\* (`markKnown = FALSE`, a failed live read or cached pool inputs), a
\* re-entry cooldown is active (`cooldownActive`), and the ENTER-only gate
\* bundle is hostile (`enterGateActive` abstracts evaluateRisk gates 2-7:
\* confidence floor, rolling-PnL halt, per-pool cap, drawdown pause,
\* stop-loss, sizing, range — none of which may ever vote on an EXIT).
\*
\* Defect switches (FALSE = fixed production behavior):
\*   SuppressWhileStale  mark-independent EXITs blocked while stale
\*   GateBlocksExit      ENTER-only gates/cooldown block the EXIT
\* Either defect is recorded by the evaluation attempt itself
\* (`exitSuppressed`), so the buggy configs violate exactly
\* `MarkIndependentExitNeverSuppressed`.
\*
\* `exitAttempted` abstracts "a confidence-1 EXIT decision was emitted and
\* approved by evaluateRisk gate 1" — not the on-chain close/fill, fee
\* sweep pricing, or settlement, which re-read fresh state on the exit path
\* (covered by the ledger/settlement models, not this one).
\*
\* Run:
\*   bunx everystate -config W15FastExitFixed.cfg W15FastExit.tla
\*   bunx everystate -config W15FastExitSuppWhileStaleBuggy.cfg W15FastExit.tla
\*   bunx everystate -config W15FastExitGateBlockBuggy.cfg W15FastExit.tla

EXTENDS Naturals, TLC

CONSTANTS
  SuppressWhileStale, \* defect: fast EXITs suppressed while the mark is stale
  GateBlocksExit      \* defect: ENTER-only gates/cooldown block an EXIT

VARIABLES
  stale,             \* position mark is stale (StaleRead tracker flag)
  markKnown,         \* current position mark is verified (`valueMarkKnown`)
  depegSignal,       \* W15 stablecoin-depeg signal present
  drainSignal,       \* W15 liquidity-drain signal present
  sessionExitDue,    \* RWA closed-session EXIT due
  timeboxDue,        \* launch/support age timebox or max-age EXIT due
  feeIlDue,          \* pool-metrics fee/IL < 0.5 EXIT due (measured only)
  cooldownActive,    \* pool re-entry cooldown active (ENTER-only)
  enterGateActive,   \* ENTER-only risk gates would reject an ENTER now
  exitAttempted,     \* a mark-independent EXIT was emitted + approved
  exitSuppressed     \* an evaluation suppressed a due mark-independent EXIT

vars == <<stale, markKnown, depegSignal, drainSignal, sessionExitDue,
          timeboxDue, feeIlDue, cooldownActive, enterGateActive,
          exitAttempted, exitSuppressed>>

\* The mark-independent trigger set (see the header for the excluded
\* mark-dependent legs). Triggers are fixed for the run: Init chooses the
\* hostile/trigger combination, and no action fabricates or clears one.
AnyTrigger ==
  depegSignal \/ drainSignal \/ sessionExitDue \/ timeboxDue \/ feeIlDue

Init ==
  /\ stale \in BOOLEAN
  /\ markKnown \in BOOLEAN
  /\ depegSignal \in BOOLEAN
  /\ drainSignal \in BOOLEAN
  /\ sessionExitDue \in BOOLEAN
  /\ timeboxDue \in BOOLEAN
  /\ feeIlDue \in BOOLEAN
  /\ cooldownActive \in BOOLEAN
  /\ enterGateActive \in BOOLEAN
  /\ exitAttempted = FALSE
  /\ exitSuppressed = FALSE

\* The environment may flip hostile/fresh at any point before the exit
\* lands; none of these flips may change the exit outcome.
FlipStale ==
  /\ ~exitAttempted
  /\ stale' = ~stale
  /\ UNCHANGED <<markKnown, depegSignal, drainSignal, sessionExitDue,
                 timeboxDue, feeIlDue, cooldownActive, enterGateActive,
                 exitAttempted, exitSuppressed>>

FlipMarkKnown ==
  /\ ~exitAttempted
  /\ markKnown' = ~markKnown
  /\ UNCHANGED <<stale, depegSignal, drainSignal, sessionExitDue,
                 timeboxDue, feeIlDue, cooldownActive, enterGateActive,
                 exitAttempted, exitSuppressed>>

FlipCooldown ==
  /\ ~exitAttempted
  /\ cooldownActive' = ~cooldownActive
  /\ UNCHANGED <<stale, markKnown, depegSignal, drainSignal, sessionExitDue,
                 timeboxDue, feeIlDue, enterGateActive, exitAttempted,
                 exitSuppressed>>

FlipEnterGate ==
  /\ ~exitAttempted
  /\ enterGateActive' = ~enterGateActive
  /\ UNCHANGED <<stale, markKnown, depegSignal, drainSignal, sessionExitDue,
                 timeboxDue, feeIlDue, cooldownActive, exitAttempted,
                 exitSuppressed>>

\* One cycle's exit evaluation for a due trigger: in the fixed build the
\* EXIT is emitted and approved (evaluateRisk gate 1) regardless of stale,
\* unknown mark, cooldown, or the ENTER-only gate bundle. A defect switch
\* records the suppression instead of the attempt.
EvaluateExit ==
  /\ AnyTrigger
  /\ ~exitAttempted
  /\ ~exitSuppressed
  /\ LET blocked == (SuppressWhileStale /\ stale) \/
                    (GateBlocksExit /\ (enterGateActive \/ cooldownActive))
     IN /\ exitAttempted' = ~blocked
        /\ exitSuppressed' = blocked
  /\ UNCHANGED <<stale, markKnown, depegSignal, drainSignal, sessionExitDue,
                 timeboxDue, feeIlDue, cooldownActive, enterGateActive>>

Stutter == UNCHANGED vars

Next == FlipStale \/ FlipMarkKnown \/ FlipCooldown \/ FlipEnterGate
          \/ EvaluateExit \/ Stutter

\* Weak fairness: a continuously due mark-independent EXIT is eventually
\* evaluated (the phase-1/deterministic evaluation runs every cycle).
Spec == Init /\ [][Next]_vars /\ WF_vars(EvaluateExit)

TypeInvariant ==
  /\ stale \in BOOLEAN
  /\ markKnown \in BOOLEAN
  /\ depegSignal \in BOOLEAN
  /\ drainSignal \in BOOLEAN
  /\ sessionExitDue \in BOOLEAN
  /\ timeboxDue \in BOOLEAN
  /\ feeIlDue \in BOOLEAN
  /\ cooldownActive \in BOOLEAN
  /\ enterGateActive \in BOOLEAN
  /\ exitAttempted \in BOOLEAN
  /\ exitSuppressed \in BOOLEAN

\* A due mark-independent EXIT is never suppressed — not by a stale mark,
\* an unknown mark, an active cooldown, or any ENTER-only gate. Violated by
\* SuppressWhileStale = TRUE or GateBlocksExit = TRUE.
MarkIndependentExitNeverSuppressed == ~exitSuppressed

\* No EXIT is attempted without a mark-independent trigger (no phantom
\* fast exits; mark-dependent legs are StaleRead.tla's domain).
ExitRequiresTrigger == exitAttempted => AnyTrigger

\* Liveness: a due trigger eventually emits the approved EXIT under weak
\* fairness. Checked as a PROPERTY in W15FastExitFixed.cfg only.
MarkIndependentExitEventuallyAttempted == AnyTrigger => <>exitAttempted

====
