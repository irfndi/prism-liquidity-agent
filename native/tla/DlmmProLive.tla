---- MODULE DlmmProLive ----
\* Formal model of the opt-in Meteora DLMM Pro live seam (issue #521, Slice 3):
\*
\*   engine/dlmm-pro-live.ts            `evaluateVenueLiveGate` + pool/range
\*     preflight; `addMultiRangeLiquidity` (ENTER) and
\*     `removeMultiRangeLiquidity` (EXIT-sovereign)
\*   engine/venues/dlmm-pro-sdk-port.ts `validateDlmmProRanges` (1..45)
\*   engine/venues/dlmm-pro-limit-orders.ts
\*     `planDlmmProLimitUnwind` / `executeDlmmProLimitUnwind`:
\*     `evaluateMakerUnwind` loss cap / timeout / downtrend cancel the order
\*     and fall back to a market exit; cancel/close never consult the live
\*     flag or the add-liquidity group.
\*
\* What is modeled (small bounded integers / booleans, MaxSteps bound):
\*
\*   1. Enter gate. Opening a multi-range position, adding liquidity and
\*      placing a limit order require `liveEnabled /\ ~paperTrading /\
\*      addAllowed /\ whitelistOk`. `enteredWithoutGate` is a ghost set when
\*      an enter action runs without that gate; LiveGateRequiredForEnter
\*      proves it never happens. BugEnterBypass models a bypassed gate.
\*
\*   2. EXIT sovereignty. Closing a position / removing liquidity and
\*      cancelling an open limit order always succeed, even with
\*      `liveEnabled = FALSE` or `addAllowed = FALSE`. `exitDenied` is a ghost
\*      set by the deliberately gate-blocked actions; ExitSovereignty proves
\*      it is never set. BugExitBlocked models an exit that consults the enter
\*      gate.
\*
\*   3. Loss-cap/timeout cancel. Hitting the loss cap or the timeout while an
\*      order is open atomically cancels it and transitions to a market exit
\*      in the fixed build. BugOrphanLimit leaves the order parked;
\*      LossCapCancelsLimitOrder proves a hit order is never still open.
\*      `FillLimitOrder` models a completed fill closing the order and
\*      transitioning to market exit.
\*
\*   4. Multi-range bound. `OpenMultiRange` admits only 1..45 ranges, so
\*      every admitted position satisfies 1 <= rangeCount <= 45
\*      (MultiRangeBounded).
\*
\* Defect builds (each isolates exactly one invariant):
\*   BugEnterBypass  = TRUE  -> LiveGateRequiredForEnter.
\*   BugExitBlocked  = TRUE  -> ExitSovereignty.
\*   BugOrphanLimit  = TRUE  -> LossCapCancelsLimitOrder.
\*
\* Run:
\*   bunx everystate -config DlmmProLiveFixed.cfg DlmmProLive.tla
\*   bunx everystate -config DlmmProLiveEnterBypassBuggy.cfg DlmmProLive.tla
\*   bunx everystate -config DlmmProLiveExitBlockedBuggy.cfg DlmmProLive.tla
\*   bunx everystate -config DlmmProLiveOrphanLimitBuggy.cfg DlmmProLive.tla

EXTENDS Naturals, TLC

CONSTANTS
  MaxSteps,        \* bounded actions (state-space bound)
  BugEnterBypass,  \* defect: enter gate bypassed
  BugExitBlocked,  \* defect: EXIT consults the enter gate
  BugOrphanLimit   \* defect: loss-cap/timeout leaves the order open

VARIABLES
  liveEnabled,        \* operator DLMM_PRO_LIVE_ENABLED
  paperTrading,       \* PAPER_TRADING
  addAllowed,         \* pool activation/status + AddLiquidity group
  whitelistOk,        \* activation whitelist resolved
  positionOpen,       \* a multi-range position exists
  rangeCount,         \* admitted range count (1..45 when open)
  limitOrderOpen,     \* a limit order is parked
  limitOrderFilled,   \* the order's tick arrays report a complete fill
  lossCapHit,         \* maker-unwind loss cap fired
  timeoutHit,         \* maker-unwind timeout fired
  marketExited,       \* the taker fallback/market exit ran
  enteredWithoutGate, \* ghost: an enter action ran without the gate
  exitDenied,         \* ghost: an exit was refused by the enter gate
  steps               \* bounded step counter

vars == <<liveEnabled, paperTrading, addAllowed, whitelistOk,
          positionOpen, rangeCount, limitOrderOpen, limitOrderFilled,
          lossCapHit, timeoutHit, marketExited, enteredWithoutGate,
          exitDenied, steps>>

GateOpen == liveEnabled /\ ~paperTrading /\ addAllowed /\ whitelistOk

Init ==
  /\ liveEnabled = TRUE
  /\ paperTrading = FALSE
  /\ addAllowed = TRUE
  /\ whitelistOk = TRUE
  /\ positionOpen = FALSE
  /\ rangeCount = 0
  /\ limitOrderOpen = FALSE
  /\ limitOrderFilled = FALSE
  /\ lossCapHit = FALSE
  /\ timeoutHit = FALSE
  /\ marketExited = FALSE
  /\ enteredWithoutGate = FALSE
  /\ exitDenied = FALSE
  /\ steps = 0

\* Environment change: the operator flag, paper mode, deposit group and
\* whitelist may change independently between cycles.
SetEnv(l, p, a, w) ==
  /\ steps < MaxSteps
  /\ l \in BOOLEAN
  /\ p \in BOOLEAN
  /\ a \in BOOLEAN
  /\ w \in BOOLEAN
  /\ liveEnabled' = l
  /\ paperTrading' = p
  /\ addAllowed' = a
  /\ whitelistOk' = w
  /\ steps' = steps + 1
  /\ UNCHANGED <<positionOpen, rangeCount, limitOrderOpen, limitOrderFilled,
                 lossCapHit, timeoutHit, marketExited, enteredWithoutGate,
                 exitDenied>>

\* Open a multi-range position. The gate is mandatory unless the bypass
\* defect is enabled; every admitted range count is 1..45.
OpenMultiRange(n) ==
  /\ steps < MaxSteps
  /\ n \in 1..45
  /\ ~positionOpen
  /\ (GateOpen \/ BugEnterBypass)
  /\ positionOpen' = TRUE
  /\ rangeCount' = n
  /\ enteredWithoutGate' = (enteredWithoutGate \/ ~GateOpen)
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 limitOrderOpen, limitOrderFilled, lossCapHit, timeoutHit,
                 marketExited, exitDenied>>

\* Add liquidity to the admitted multi-range position (ENTER gate).
AddLiquidity ==
  /\ steps < MaxSteps
  /\ positionOpen
  /\ (GateOpen \/ BugEnterBypass)
  /\ enteredWithoutGate' = (enteredWithoutGate \/ ~GateOpen)
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, limitOrderOpen, limitOrderFilled,
                 lossCapHit, timeoutHit, marketExited, exitDenied>>

\* Place a limit-order ask (ENTER gate; never while a cap/timeout fired).
PlaceLimitOrder ==
  /\ steps < MaxSteps
  /\ ~limitOrderOpen
  /\ ~lossCapHit
  /\ ~timeoutHit
  /\ (GateOpen \/ BugEnterBypass)
  /\ limitOrderOpen' = TRUE
  /\ limitOrderFilled' = FALSE
  /\ enteredWithoutGate' = (enteredWithoutGate \/ ~GateOpen)
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, lossCapHit, timeoutHit, marketExited,
                 exitDenied>>

\* EXIT: close the position / remove its liquidity. Always permitted.
ClosePosition ==
  /\ steps < MaxSteps
  /\ positionOpen
  /\ positionOpen' = FALSE
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 rangeCount, limitOrderOpen, limitOrderFilled, lossCapHit,
                 timeoutHit, marketExited, enteredWithoutGate, exitDenied>>

\* Defect path: the exit consults the ENTER gate and is denied.
ClosePositionBlocked ==
  /\ steps < MaxSteps
  /\ positionOpen
  /\ BugExitBlocked
  /\ ~(liveEnabled /\ addAllowed)
  /\ exitDenied' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, limitOrderOpen, limitOrderFilled,
                 lossCapHit, timeoutHit, marketExited, enteredWithoutGate>>

\* EXIT: cancel the parked limit order. Always permitted.
CancelLimitOrder ==
  /\ steps < MaxSteps
  /\ limitOrderOpen
  /\ limitOrderOpen' = FALSE
  /\ limitOrderFilled' = FALSE
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, lossCapHit, timeoutHit, marketExited,
                 enteredWithoutGate, exitDenied>>

\* Defect path: cancel consults the ENTER gate and is denied.
CancelLimitOrderBlocked ==
  /\ steps < MaxSteps
  /\ limitOrderOpen
  /\ BugExitBlocked
  /\ ~(liveEnabled /\ addAllowed)
  /\ exitDenied' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, limitOrderOpen, limitOrderFilled,
                 lossCapHit, timeoutHit, marketExited, enteredWithoutGate>>

\* Loss cap: the fixed build atomically cancels the order and exits to market.
HitLossCapCancel ==
  /\ steps < MaxSteps
  /\ limitOrderOpen
  /\ ~BugOrphanLimit
  /\ lossCapHit' = TRUE
  /\ limitOrderOpen' = FALSE
  /\ limitOrderFilled' = FALSE
  /\ marketExited' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, timeoutHit, enteredWithoutGate,
                 exitDenied>>

\* Timeout: the fixed build atomically cancels the order and exits to market.
HitTimeoutCancel ==
  /\ steps < MaxSteps
  /\ limitOrderOpen
  /\ ~BugOrphanLimit
  /\ timeoutHit' = TRUE
  /\ limitOrderOpen' = FALSE
  /\ limitOrderFilled' = FALSE
  /\ marketExited' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, lossCapHit, enteredWithoutGate,
                 exitDenied>>

\* Defect path: the hit is recorded but the order stays parked.
HitLossCapOrphan ==
  /\ steps < MaxSteps
  /\ limitOrderOpen
  /\ BugOrphanLimit
  /\ lossCapHit' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, limitOrderOpen, limitOrderFilled,
                 timeoutHit, marketExited, enteredWithoutGate, exitDenied>>

\* Defect path: the hit is recorded but the order stays parked.
HitTimeoutOrphan ==
  /\ steps < MaxSteps
  /\ limitOrderOpen
  /\ BugOrphanLimit
  /\ timeoutHit' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, limitOrderOpen, limitOrderFilled,
                 lossCapHit, marketExited, enteredWithoutGate, exitDenied>>

\* A completed fill closes the order and transitions to a market exit.
FillLimitOrder ==
  /\ steps < MaxSteps
  /\ limitOrderOpen
  /\ limitOrderOpen' = FALSE
  /\ limitOrderFilled' = TRUE
  /\ marketExited' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, lossCapHit, timeoutHit,
                 enteredWithoutGate, exitDenied>>

\* Taker fallback / market exit.
MarketExit ==
  /\ steps < MaxSteps
  /\ ~marketExited
  /\ marketExited' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, paperTrading, addAllowed, whitelistOk,
                 positionOpen, rangeCount, limitOrderOpen, limitOrderFilled,
                 lossCapHit, timeoutHit, enteredWithoutGate, exitDenied>>

Stutter == UNCHANGED vars

Next ==
  \/ \E l, p, a, w \in BOOLEAN: SetEnv(l, p, a, w)
  \/ \E n \in 1..45: OpenMultiRange(n)
  \/ AddLiquidity
  \/ PlaceLimitOrder
  \/ ClosePosition
  \/ ClosePositionBlocked
  \/ CancelLimitOrder
  \/ CancelLimitOrderBlocked
  \/ HitLossCapCancel
  \/ HitTimeoutCancel
  \/ HitLossCapOrphan
  \/ HitTimeoutOrphan
  \/ FillLimitOrder
  \/ MarketExit
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ steps \in 0..MaxSteps
  /\ rangeCount \in 0..45
  /\ liveEnabled \in BOOLEAN
  /\ paperTrading \in BOOLEAN
  /\ addAllowed \in BOOLEAN
  /\ whitelistOk \in BOOLEAN
  /\ positionOpen \in BOOLEAN
  /\ limitOrderOpen \in BOOLEAN
  /\ limitOrderFilled \in BOOLEAN
  /\ lossCapHit \in BOOLEAN
  /\ timeoutHit \in BOOLEAN
  /\ marketExited \in BOOLEAN
  /\ enteredWithoutGate \in BOOLEAN
  /\ exitDenied \in BOOLEAN

\* Enter actions never run without the full live gate.
LiveGateRequiredForEnter == enteredWithoutGate = FALSE

\* Closing/removing/cancelling is never denied by the enter gate.
ExitSovereignty == exitDenied = FALSE

\* A loss-cap/timeout hit always cancels the parked order.
LossCapCancelsLimitOrder == (lossCapHit \/ timeoutHit) => ~limitOrderOpen

\* Every admitted multi-range position holds 1..45 ranges.
MultiRangeBounded == positionOpen => (1 <= rangeCount /\ rangeCount <= 45)

====
