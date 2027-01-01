---- MODULE EvmCanaryLane ----
\* Formal model of the autonomous EVM micro-canary LANE policy (Wave 9C-1):
\* one lane, one chain, ONE operator-approved pool allowlist, real $20
\* positions.  This is the LANE layer; the submission contract underneath it
\* (exact allowance/reset-through-zero, eth_call preflight, strict nonces,
\* per-ticket size cap, slot book) is modeled separately by
\* `native/tla/EvmMicroCanary.tla`.  This module answers the lane questions:
\* when may the daemon open at all, what must block it, and what must never
\* block a close.
\*
\* What is modeled:
\*
\*   1. One slot.  `slot` maps each modeled pool to the trade id it holds
\*      (0 = flat); AtMostOneOpen caps the occupied slots at one.  The
\*      double-open defect reduces the cap to "the target slot is free",
\*      which admits a second pool while the first trade is open.
\*   2. One allowlist.  `allow` is the operator-approved pool set; an ENTRY
\*      requires it non-empty AND the target pool in it.  The allowlist
\*      defect ignores both clauses.
\*   3. Lane switch.  `enabled` is the lane flag (config default off).  A
\*      disabled lane admits no ENTRY; it never forces and never blocks a
\*      CLOSE, so the flag may be flipped while a trade is open.  The entry
\*      gates are therefore snapshotted per trade at ENTRY (`tradeLaneOn`,
\*      `tradeAllowNonEmpty`) and the open invariants read the snapshot:
\*      opening while disabled / without an allowlist is the defect, while
\*      disabling the lane with a live $20 position is normal operation that
\*      only the sovereign EXIT ends.  (A live state predicate
\*      `~enabled => no open` would forbid that legitimate state and would
\*      accuse the fixed build, exactly like `EvmMicroCanary`'s mid-flight
\*      `liveEnabled` toggle.)
\*   4. Pending broadcast.  An ENTRY either lands in the same cycle or is a
\*      mint broadcast whose outcome is unknown (`pending` plus the trade id
\*      already allocated to it).  While a broadcast is pending no new open
\*      is admitted (UnknownMintBlocksOpen); reconcile either confirms it
\*      into the slot (`ReconcileConfirm`) or reverts it (`ReconcileRevert`,
\*      flat again and the pool may be retried).  The trade id is consumed
\*      by the broadcast whether it lands or not, so a reverted broadcast
\*      can never be silently reused.
\*   5. Daily budgets.  Three counters reset by `DayRollover` (day
\*      boundary): entries, realized loss and gas.  An ENTRY is admitted
\*      only while `entriesToday < maxDailyEntries`,
\*      `realizedLossToday < maxDailyLoss`, and the entry's projected gas
\*      still fits (`gasToday + entryGas <= maxDailyGas` — a gas budget must
\*      be projected before spending, otherwise one admitted entry overruns
\*      the day).  A losing close adds `lossAmt`; a winning close adds
\*      nothing, because the cap counts realized LOSSES, not net PnL.
\*   6. Per-pool cooldown.  A close arms `cooldownUntil[p] = cycle +
\*      cooldownLen`; an ENTRY into p waits for it to elapse.
\*   7. Sovereign EXIT.  `SubmitClose(p)` is enabled whenever a trade is
\*      open and its bound budget remains, and its guard never reads
\*      `enabled`, the allowlist, the daily caps, the pool cooldown, or the
\*      paper shadow.  `RefuseClose` is the defect seam: it is unreachable
\*      unless `ExitBlockedBug` gates the close on the paper shadow
\*      agreeing with the live book.
\*   8. Booked once.  A close moves the trade id into `booked`, a per-trade
\*      counter, and vacates the seat.  The seat must be free whenever a
\*      booking exists, so a trade books exactly once and a retained seat
\*      (the defect) can never book the same close twice.
\*
\* Abstractions (deliberate; this proves gate ORDER, not execution quality):
\*   - Gas is cents per entry (`EntryGas`), a close realizes `LossAmt` or
\*     nothing, and the clock advances one cycle per day rollover.  The
\*     real ticket is a fixed $20, so sizing/queue/nonce mechanics are out
\*     of scope here and live in EvmMicroCanary.
\*   - Operator surfaces (`UpdateEnabled`, `UpdateAllow(p)`, `DivergeShadow`,
\*     `DayRollover`) interleave arbitrarily with the trade lifecycle — a
\*     conservative over-approximation of the daemon loop.
\*   - The entry still requires the target pool slot to be free
\*     (`slot[p] = 0`) in every build: stacking a second trade on the SAME
\*     pool is a different defect (the per-pool position cap) and is outside
\*     this model.
\*   - `ReconcileConfirm` only adopts a landed broadcast into a free seat.
\*     A broadcast that lands while another trade is open is a one-slot-cap
\*     breach, and the fixed rules make that state unreachable — the
\*     pending-open defect is already visible in the offending state, so the
\*     model never needs to book a second concurrent trade.
\*
\* Defect constants (each isolates exactly one invariant):
\*   DoubleOpenBug        -> EntryGateOk drops the one-slot cap
\*                           (AtMostOneOpen).
\*   PendingOpenBug       -> EntryGateOk drops the no-pending gate
\*                           (UnknownMintBlocksOpen).
\*   ExitBlockedBug       -> the close is gated on the paper shadow agreeing
\*                           (ExitAlwaysAllowed).
\*   DisabledEntryBug     -> EntryGateOk drops the lane switch
\*                           (NoOpenWhenDisabled).
\*   LossCapBypassBug     -> EntryGateOk drops the daily loss cap
\*                           (LossCapBlocksEntryOnly).
\*   RetainClosedSlotBug  -> a booked close keeps its seat
\*                           (ClosedOnce).
\*   IgnoreAllowlistBug   -> EntryGateOk drops the allowlist
\*                           (NoOpenWithoutPools).
\*
\* Run:
\*   bunx everystate -config EvmCanaryLaneFixed.cfg EvmCanaryLane.tla
\*   bunx everystate -config EvmCanaryLaneDoubleOpenBuggy.cfg EvmCanaryLane.tla
\*   bunx everystate -config EvmCanaryLaneExitBlockedBuggy.cfg EvmCanaryLane.tla
\*   bunx everystate -config EvmCanaryLanePendingOpenBuggy.cfg EvmCanaryLane.tla
\*   bunx everystate -config EvmCanaryLaneDisabledEntryBuggy.cfg EvmCanaryLane.tla
\*   bunx everystate -config EvmCanaryLaneLossCapBuggy.cfg EvmCanaryLane.tla
\*   bunx everystate -config EvmCanaryLaneRetainSlotBuggy.cfg EvmCanaryLane.tla
\*   bunx everystate -config EvmCanaryLaneAllowlistBuggy.cfg EvmCanaryLane.tla

EXTENDS Naturals, TLC

CONSTANTS
  MaxDailyEntries,     \* maxDailyEntries: entries admitted per UTC day
  MaxDailyLoss,        \* maxDailyLoss: realized-loss cap per day, cents
  MaxDailyGas,         \* maxDailyGas: gas budget per day, cents
  EntryGas,            \* modeled gas of one entry broadcast, cents
  LossAmt,             \* modeled realized loss of a losing close, cents
  CooldownLen,         \* per-pool re-entry cooldown armed by a close
  MaxCycles,           \* bounded clock (day rollovers)
  MaxTrades,           \* bounded trade-id space
  MaxCloses,           \* bounded close bookings
  MaxBooks,            \* bounded bookings per trade id
  LaneEnabled,         \* initial lane flag (config default is off upstream)
  StartAllowlisted,    \* initial allowlist non-empty
  DoubleOpenBug,       \* defect: the one-slot cap is dropped
  PendingOpenBug,      \* defect: an open is admitted while a broadcast pends
  ExitBlockedBug,      \* defect: a diverging paper shadow blocks the close
  DisabledEntryBug,    \* defect: an entry is admitted while the lane is off
  LossCapBypassBug,    \* defect: an entry is admitted past the loss cap
  RetainClosedSlotBug, \* defect: a booked close keeps its seat
  IgnoreAllowlistBug   \* defect: an entry is admitted without the allowlist

Pools == {1, 2}
TradeIds == 1..MaxTrades

VARIABLES
  enabled,              \* lane switch (config)
  allow,                \* operator-approved pool allowlist (subset of Pools)
  slot,                 \* [Pools -> 0..MaxTrades] trade id in each pool seat
  tradeLaneOn,          \* [TradeIds -> BOOLEAN] lane flag snapshotted at ENTRY
  tradeAllowNonEmpty,   \* [TradeIds -> BOOLEAN] allowlist snapshotted at ENTRY
  pending,              \* pool of an unresolved mint broadcast (0 = none)
  pendingTrade,         \* trade id allocated to that broadcast (0 = none)
  entriesToday,         \* entries admitted today
  realizedLossToday,    \* realized losses booked today, cents
  gasToday,             \* gas spent today, cents
  cooldownUntil,        \* [Pools -> Nat] cycle the pool cooldown ends
  cycle,                \* clock (one cycle per day rollover)
  nextTrade,            \* next trade id to allocate
  booked,               \* [TradeIds -> 0..MaxBooks] close bookings per trade
  closes,               \* total close bookings (bound)
  shadowAgrees,         \* the paper shadow agrees with the live book
  exitRejected,         \* ghost: a close was refused while a trade was open
  lossCapBypassed       \* ghost: an entry was admitted while the loss cap hit

vars == <<enabled, allow, slot, tradeLaneOn, tradeAllowNonEmpty, pending,
          pendingTrade, entriesToday, realizedLossToday, gasToday,
          cooldownUntil, cycle, nextTrade, booked, closes, shadowAgrees,
          exitRejected, lossCapBypassed>>

OpenCount == (IF slot[1] /= 0 THEN 1 ELSE 0) + (IF slot[2] /= 0 THEN 1 ELSE 0)

\* The close is admitted unless the modeled defect gates it on the paper
\* shadow (a diverging shadow must never refuse capital protection).
CloseAllowed == shadowAgrees \/ ~ExitBlockedBug

\* Remaining close budget: the model's per-trade booking bound only ever
\* binds in the retained-seat defect; the guard keeps `booked[0]` out of
\* reach when the seat is empty.
CloseBudgetLeft(p) ==
  closes < MaxCloses
  /\ (IF slot[p] = 0 THEN TRUE ELSE booked[slot[p]] < MaxBooks)

\* Every entry gate the lane names.  Each `IF` is the single defect seam for
\* the invariant it isolates.
EntryGateOk(p) ==
  /\ (enabled \/ DisabledEntryBug)
  /\ (IgnoreAllowlistBug \/ (allow /= {} /\ p \in allow))
  /\ (IF DoubleOpenBug THEN slot[p] = 0 ELSE OpenCount = 0)
  /\ (PendingOpenBug \/ pending = 0)
  /\ entriesToday < MaxDailyEntries
  /\ (LossCapBypassBug \/ realizedLossToday < MaxDailyLoss)
  /\ gasToday + EntryGas <= MaxDailyGas
  /\ cycle >= cooldownUntil[p]
  /\ nextTrade <= MaxTrades
  /\ slot[p] = 0           \* every build: stacking on ONE pool is a different defect

Init ==
  /\ enabled = LaneEnabled
  /\ allow = IF StartAllowlisted THEN Pools ELSE {}
  /\ slot = [p \in Pools |-> 0]
  /\ tradeLaneOn = [t \in TradeIds |-> TRUE]
  /\ tradeAllowNonEmpty = [t \in TradeIds |-> TRUE]
  /\ pending = 0
  /\ pendingTrade = 0
  /\ entriesToday = 0
  /\ realizedLossToday = 0
  /\ gasToday = 0
  /\ cooldownUntil = [p \in Pools |-> 0]
  /\ cycle = 0
  /\ nextTrade = 1
  /\ booked = [t \in TradeIds |-> 0]
  /\ closes = 0
  /\ shadowAgrees = TRUE
  /\ exitRejected = FALSE
  /\ lossCapBypassed = FALSE

\* ENTER into pool p.  The gate passes first; the broadcast then either lands
\* in this cycle (the trade id takes the seat) or stays unresolved under
\* `pending` until reconcile.  Either way the entry is counted, its gas is
\* spent, and one trade id is consumed.
AttemptEnter(p) ==
  LET lossCapHit == realizedLossToday >= MaxDailyLoss
  IN /\ EntryGateOk(p)
     /\ entriesToday' = entriesToday + 1
     /\ gasToday' = gasToday + EntryGas
     /\ nextTrade' = nextTrade + 1
     /\ tradeLaneOn' = [tradeLaneOn EXCEPT ![nextTrade] = enabled]
     /\ tradeAllowNonEmpty' =
          [tradeAllowNonEmpty EXCEPT ![nextTrade] = (allow /= {})]
     /\ lossCapBypassed' = (lossCapBypassed \/ lossCapHit)
     /\ \/ /\ slot' = [slot EXCEPT ![p] = nextTrade]
           /\ UNCHANGED <<pending, pendingTrade>>
        \/ /\ pending' = p
           /\ pendingTrade' = nextTrade
           /\ UNCHANGED slot
     /\ UNCHANGED <<enabled, allow, realizedLossToday, cooldownUntil, cycle,
                    booked, closes, shadowAgrees, exitRejected>>

\* Reconcile: the unknown mint broadcast confirmed on chain.  The trade id
\* and the entry-gate snapshots were fixed at broadcast time; the landed
\* trade takes the free seat.
ReconcileConfirm ==
  /\ pending /= 0
  /\ pendingTrade /= 0
  /\ OpenCount = 0
  /\ slot' = [slot EXCEPT ![pending] = pendingTrade]
  /\ pending' = 0
  /\ pendingTrade' = 0
  /\ UNCHANGED <<enabled, allow, tradeLaneOn, tradeAllowNonEmpty,
                 entriesToday, realizedLossToday, gasToday, cooldownUntil,
                 cycle, nextTrade, booked, closes, shadowAgrees, exitRejected,
                 lossCapBypassed>>

\* Reconcile: the broadcast reverted (never mined / reverted).  No position
\* exists, the allocated trade id is burned, and the pool may be retried.
ReconcileRevert ==
  /\ pending /= 0
  /\ pending' = 0
  /\ pendingTrade' = 0
  /\ UNCHANGED <<enabled, allow, slot, tradeLaneOn, tradeAllowNonEmpty,
                 entriesToday, realizedLossToday, gasToday, cooldownUntil,
                 cycle, nextTrade, booked, closes, shadowAgrees, exitRejected,
                 lossCapBypassed>>

\* EXIT for the open trade in pool p.  Sovereign: the guard never reads
\* `enabled`, the allowlist, the daily caps, the pool cooldown or the paper
\* shadow.  The close books the trade once, arms the pool cooldown and
\* realizes a loss or nothing.
SubmitClose(p) ==
  LET t == slot[p]
  IN /\ t /= 0
     /\ CloseAllowed
     /\ CloseBudgetLeft(p)
     /\ closes' = closes + 1
     /\ booked' = [booked EXCEPT ![t] = booked[t] + 1]
     /\ slot' = [slot EXCEPT ![p] = IF RetainClosedSlotBug THEN t ELSE 0]
     /\ cooldownUntil' = [cooldownUntil EXCEPT ![p] = cycle + CooldownLen]
     /\ \E loss \in {0, LossAmt}: realizedLossToday' = realizedLossToday + loss
     /\ UNCHANGED <<enabled, allow, tradeLaneOn, tradeAllowNonEmpty, pending,
                    pendingTrade, entriesToday, gasToday, cycle, nextTrade,
                    shadowAgrees, exitRejected, lossCapBypassed>>

\* The defect seam: a close refused by an entry-side signal.  Unreachable
\* unless ExitBlockedBug gates the close on the paper shadow.
RefuseClose(p) ==
  /\ slot[p] /= 0
  /\ ~CloseAllowed
  /\ CloseBudgetLeft(p)
  /\ exitRejected' = TRUE
  /\ UNCHANGED <<enabled, allow, slot, tradeLaneOn, tradeAllowNonEmpty,
                 pending, pendingTrade, entriesToday, realizedLossToday,
                 gasToday, cooldownUntil, cycle, nextTrade, booked, closes,
                 shadowAgrees, lossCapBypassed>>

\* Operator flips the lane switch.  Legal with a live trade: the EXIT stays
\* enabled, so a disabled lane can hold an open position until it closes.
UpdateEnabled ==
  /\ enabled' = ~enabled
  /\ UNCHANGED <<allow, slot, tradeLaneOn, tradeAllowNonEmpty, pending,
                 pendingTrade, entriesToday, realizedLossToday, gasToday,
                 cooldownUntil, cycle, nextTrade, booked, closes, shadowAgrees,
                 exitRejected, lossCapBypassed>>

\* Operator edits the allowlist (add/remove one pool).
UpdateAllow(p) ==
  /\ allow' = IF p \in allow THEN allow \ {p} ELSE allow \cup {p}
  /\ UNCHANGED <<enabled, slot, tradeLaneOn, tradeAllowNonEmpty, pending,
                 pendingTrade, entriesToday, realizedLossToday, gasToday,
                 cooldownUntil, cycle, nextTrade, booked, closes, shadowAgrees,
                 exitRejected, lossCapBypassed>>

\* The paper shadow starts (or stops) diverging from the live book.  Shadow
\* agreement is observability only: it must never gate an EXIT.
DivergeShadow ==
  /\ shadowAgrees' = ~shadowAgrees
  /\ UNCHANGED <<enabled, allow, slot, tradeLaneOn, tradeAllowNonEmpty,
                 pending, pendingTrade, entriesToday, realizedLossToday,
                 gasToday, cooldownUntil, cycle, nextTrade, booked, closes,
                 exitRejected, lossCapBypassed>>

\* Day rollover resets the daily counters (entries / realized loss / gas).
\* A live trade, the pending broadcast, the armed cooldowns, the trade ids
\* and the clock's other state are untouched.
DayRollover ==
  /\ cycle < MaxCycles
  /\ cycle' = cycle + 1
  /\ entriesToday' = 0
  /\ realizedLossToday' = 0
  /\ gasToday' = 0
  /\ UNCHANGED <<enabled, allow, slot, tradeLaneOn, tradeAllowNonEmpty,
                 pending, pendingTrade, cooldownUntil, nextTrade, booked,
                 closes, shadowAgrees, exitRejected, lossCapBypassed>>

Next ==
  \/ \E p \in Pools: AttemptEnter(p)
  \/ ReconcileConfirm
  \/ ReconcileRevert
  \/ \E p \in Pools: SubmitClose(p)
  \/ \E p \in Pools: RefuseClose(p)
  \/ UpdateEnabled
  \/ \E p \in Pools: UpdateAllow(p)
  \/ DivergeShadow
  \/ DayRollover
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ enabled \in BOOLEAN
  /\ allow \in SUBSET Pools
  /\ \A p \in Pools:
       /\ slot[p] \in 0..MaxTrades
       /\ cooldownUntil[p] \in 0..MaxCycles + CooldownLen
  /\ \A t \in TradeIds:
       /\ tradeLaneOn[t] \in BOOLEAN
       /\ tradeAllowNonEmpty[t] \in BOOLEAN
       /\ booked[t] \in 0..MaxBooks
  /\ pending \in 0..2
  /\ pendingTrade \in 0..MaxTrades
  /\ entriesToday \in 0..MaxDailyEntries
  /\ realizedLossToday \in 0..MaxCloses * LossAmt
  /\ gasToday \in 0..MaxDailyGas
  /\ cycle \in 0..MaxCycles
  /\ nextTrade \in 0..MaxTrades + 1
  /\ closes \in 0..MaxCloses
  /\ shadowAgrees \in BOOLEAN
  /\ exitRejected \in BOOLEAN
  /\ lossCapBypassed \in BOOLEAN

\* The lane never holds two open trades: one chain, one pool allowlist, one
\* $20 ticket at a time.  Violated by DoubleOpenBug = TRUE.
AtMostOneOpen == OpenCount <= 1

\* The lane never admits a trade while it is disabled (config default off).
\* Reads the flag snapshotted at ENTRY, because disabling the lane with a
\* live position leaves that position open until the sovereign EXIT ends it.
\* Violated by DisabledEntryBug = TRUE.
NoOpenWhenDisabled ==
  \A p \in Pools: slot[p] /= 0 => tradeLaneOn[slot[p]]

\* The lane never admits a trade without a non-empty operator allowlist.
\* Snapshotted at ENTRY for the same reason: editing the allowlist while a
\* position is open must not retroactively fail the open.  Violated by
\* IgnoreAllowlistBug = TRUE.
NoOpenWithoutPools ==
  \A p \in Pools: slot[p] /= 0 => tradeAllowNonEmpty[slot[p]]

\* No entry can push the day's entry count past maxDailyEntries.
NoEntryOverDailyEntryCap == entriesToday <= MaxDailyEntries

\* No entry can push the day's gas spend past maxDailyGas (the gate admits
\* only when the entry's projected gas still fits).
NoEntryOverDailyGasCap == gasToday <= MaxDailyGas

\* EXIT is sovereign.  While a trade is open (and its model budget remains),
\* a close action is ENABLED — the guard never reads the lane switch, the
\* allowlist, the daily caps, the pool cooldown, or the paper shadow — and no
\* close was ever refused by one of those entry-side signals.  Violated by
\* ExitBlockedBug = TRUE (a diverging paper shadow refuses the close).
ExitAlwaysAllowed ==
  /\ ~exitRejected
  /\ \A p \in Pools:
       slot[p] /= 0 /\ CloseBudgetLeft(p) => ENABLED SubmitClose(p)

\* An unresolved mint broadcast blocks any new open: its outcome is unknown,
\* so the lane cannot know whether a position already exists.  Violated by
\* PendingOpenBug = TRUE.
UnknownMintBlocksOpen == pending = 0 \/ OpenCount = 0

\* A close is booked exactly once and the closed trade leaves its seat, so
\* nothing can book the same close twice or re-open a closed trade under its
\* old id (ids are allocated monotonically).  Violated by
\* RetainClosedSlotBug = TRUE.
ClosedOnce ==
  /\ \A t \in TradeIds: booked[t] <= 1
  /\ \A p \in Pools: slot[p] /= 0 => booked[slot[p]] = 0

\* The daily realized-loss cap disables ENTER only.  It never blocks a close
\* (ExitAlwaysAllowed owns that half) and it never lets an entry through:
\* `lossCapBypassed` is raised exactly when an entry is admitted while the
\* cap is hit.  Violated by LossCapBypassBug = TRUE.
LossCapBlocksEntryOnly == lossCapBypassed = FALSE

====
