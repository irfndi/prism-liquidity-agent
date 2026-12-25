---- MODULE MarketStage ----
\* Formal model of the market-stage ENTER-only posture (Issue #574 Slice 3,
\* `engine/market-stage-policy.ts` resolveMarketStageEntryPolicy and the shared
\* ENTER tail in `engine/cycle/live-decision-risk.ts`).
\*
\* The decision is a pure function of the observed state, so the model
\* enumerates every state × action pair — an exhaustive proof over the
\* decision table, not a sampled test. Invariants:
\*
\*   1. NoNonEnterActionBlocked    EXIT / REBALANCE / HOLD / SETTLEMENT /
\*                                 CLAIM / RECONCILE / CLOSE are NEVER blocked.
\*   2. CrashBlocksEnterOnly       enabled crash stage blocks new ENTERs.
\*   3. DisabledNeverBlocks        a disabled policy never blocks any action.
\*   4. UnknownStageNeverBlocks    unknown stage fails open (no opinion).
\*   5. GrowthReversalNeverBlocked growth/reversal never block ENTER.
\*   6. ThinStageThrottlesOnly     enabled thin stage throttles ENTER without
\*                                 blocking it.
\*
\* Defect constants (each isolates exactly one invariant):
\*   ExitBlockBug        -> crash stage also blocks EXIT
\*                          (NoNonEnterActionBlocked)
\*   UnknownBlocksBug    -> unknown stage blocks ENTER fail-closed
\*                          (UnknownStageNeverBlocks)
\*   ThinNoThrottleBug   -> thin stage fails to throttle ENTER
\*                          (ThinStageThrottlesOnly)
\*
\* Run:
\*   bunx everystate -config MarketStageFixed.cfg MarketStage.tla
\*   bunx everystate -config MarketStageExitBlockBuggy.cfg MarketStage.tla
\*   bunx everystate -config MarketStageUnknownBlocksBuggy.cfg MarketStage.tla
\*   bunx everystate -config MarketStageThinNoThrottleBuggy.cfg MarketStage.tla

EXTENDS Naturals, TLC

CONSTANTS
  ExitBlockBug,       \* defect: crash stage also blocks EXIT
  UnknownBlocksBug,   \* defect: unknown stage blocks ENTER
  ThinNoThrottleBug   \* defect: thin stage does not throttle ENTER

VARIABLES
  enabled,            \* MARKET_STAGE_POLICY_ENABLED
  stage,              \* classified market stage
  action,             \* decision action
  blocked,            \* ENTER-only block decision (crash / injected defects)
  throttled           \* ENTER-only thin throttle decision

vars == <<enabled, stage, action, blocked, throttled>>

Stages == {"unknown", "growth", "reversal", "thin", "crash"}
NonEnterActions ==
  {"EXIT", "REBALANCE", "HOLD", "SETTLEMENT", "CLAIM", "RECONCILE", "CLOSE"}
AllActions == {"ENTER"} \cup NonEnterActions

\* Enabled crash blocks new ENTERs only; enabled thin throttles ENTER only.
CrashBlock == enabled /\ stage = "crash"
ThinThrottle == enabled /\ stage = "thin"

\* Defects are gated on enabled so a disabled policy never violates
\* DisabledNeverBlocks, keeping each negative control single-defect.
Blocks(act) ==
  IF act = "ENTER"
  THEN CrashBlock \/ (UnknownBlocksBug /\ enabled /\ stage = "unknown")
  ELSE ExitBlockBug /\ enabled /\ stage = "crash" /\ act = "EXIT"

Throttles(act) ==
  act = "ENTER" /\ ThinThrottle /\ ~ThinNoThrottleBug

Init ==
  /\ enabled \in BOOLEAN
  /\ stage \in Stages
  /\ action \in AllActions
  /\ blocked = Blocks(action)
  /\ throttled = Throttles(action)

Next ==
  /\ blocked' = Blocks(action)
  /\ throttled' = Throttles(action)
  /\ UNCHANGED <<enabled, stage, action>>

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ enabled \in BOOLEAN
  /\ stage \in Stages
  /\ action \in AllActions
  /\ blocked \in BOOLEAN
  /\ throttled \in BOOLEAN

\* 1. EXIT / REBALANCE / HOLD / SETTLEMENT / CLAIM / RECONCILE / CLOSE are
\*    never blocked in any policy state.
NoNonEnterActionBlocked == action \in NonEnterActions => ~blocked

\* 2. Enabled crash blocks new ENTERs.
CrashBlocksEnterOnly == (enabled /\ stage = "crash" /\ action = "ENTER") => blocked

\* 3. A disabled policy never blocks any action.
DisabledNeverBlocks == ~enabled => ~blocked

\* 4. Unknown stage fails open: no block.
UnknownStageNeverBlocks == (stage = "unknown") => ~blocked

\* 5. Growth and reversal never block ENTER.
GrowthReversalNeverBlocked ==
  (stage \in {"growth", "reversal"} /\ action = "ENTER") => ~blocked

\* 6. Enabled thin throttles ENTER and never blocks it.
ThinStageThrottlesOnly ==
  (enabled /\ stage = "thin" /\ action = "ENTER") => (throttled /\ ~blocked)

====
