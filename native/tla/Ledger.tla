---- MODULE Ledger ----
\* Formal model of the position ledger + rolling-realized-PnL halt.
\*
\* Purpose: prove the accounting property the live system violated on
\* 2026-11-26, and pin the halt to the semantics `engine/pnl-halt.ts`
\* (`rollingRealizedPnlHaltedFromCloses`, driven per cycle by
\* `evaluateCycleRealizedPnlHalt` in `engine/program.ts`):
\*
\*   - the close history is a sequence, oldest first (the TS newest-first
\*     DB order only decides which end the window slices);
\*   - closes with unknown (NULL) realized PnL are filtered out BEFORE the
\*     window slice, so unknowns never consume window slots;
\*   - the operator-override baseline (`realized_pnl_halt_override_at`,
\*     set by `prism resume --pnl-halt`) is applied first: only closes
\*     strictly after it enter the window. Here the baseline is a history
\*     length -- 0 means "no override", and `Override` sets it to the
\*     current length, exactly excluding every close at/before it;
\*   - the halt is RECOMPUTED from the rolling sum over the last
\*     `WindowSize` known post-baseline closes: it arms iff that sum is
\*     below -HaltLoss, lifts by itself when the window recovers, and an
\*     empty window (cold start, all-unknown, or freshly overridden)
\*     never halts (fail-open).
\*
\* The accounting bug this model was written for is unchanged: a close
\* returns `Deposit - RealLoss + Rent` (the rent refund is inside the
\* measured wallet delta), but the ledger's cost basis was the deposit
\* alone. SubtractOverhead = FALSE models that build: every close books
\* `Rent - RealLoss`. With Rent > RealLoss the "realized" ledger grows
\* while the wallet drains. SubtractOverhead = TRUE models the fix.
\*
\* StickyHalt selects the halt build: FALSE = the rolling semantics above;
\* TRUE = the OLD sticky/cumulative halt (`halt` latches once the sum of
\* ALL closes falls below -HaltLoss and never lifts, ignoring both the
\* window and the baseline). LedgerBuggy.cfg selects TRUE with honest
\* books, so the negative control isolates the halt semantics.
\*
\* There is deliberately no unconditional `<>halt` liveness property: an
\* unknown-only history legitimately never halts (fail-open) and an
\* override legitimately clears a halt, so re-arming is stated as the
\* safety invariant PostOverrideRearm below instead.
\*
\* Run: bunx everystate -config LedgerFixed.cfg Ledger.tla
\*      bunx everystate -config LedgerBuggy.cfg Ledger.tla
\*      bunx everystate -config LedgerOverheadBuggy.cfg Ledger.tla

EXTENDS Naturals, Integers, Sequences

CONSTANTS
  Deposit,          \* cost basis recorded at entry, cents
  Rent,             \* cash spent beyond the deposit (rent+wrap+fee), cents
  RealLoss,         \* TRUE trading loss per close, cents (> 0)
  MaxCloses,        \* positions in the run
  HaltLoss,         \* halt arms once the rolling sum is below -HaltLoss cents
  WindowSize,       \* rolling window: last WindowSize KNOWN post-baseline closes
  SubtractOverhead, \* TRUE = fixed books, FALSE = the 2026-11 regression
  StickyHalt        \* TRUE = old sticky/cumulative halt, FALSE = rolling halt

VARIABLES
  history,          \* realized PnL per close, oldest first; Unknown = NULL
  baseline,         \* override baseline as a history length (0 = no override)
  halt              \* rolling halt armed (recomputed, never sticky unless StickyHalt)

\* NULL realized marker for one history entry. An integer sentinel, not a
\* string: everystate equality is typed (int /= string comparison errors),
\* and no configured PerClose can equal it.
Unknown == 1000000007

vars == <<history, baseline, halt>>

CashBack == Deposit - RealLoss + Rent

\* Per-close contribution to the ledger (unchanged entry-overhead accounting).
PerClose ==
  IF SubtractOverhead
  THEN (CashBack - Rent) - Deposit     \* = -RealLoss
  ELSE CashBack - Deposit              \* = Rent - RealLoss

\* Known (non-NULL) entries of `hist` from position `pos` to the end.
RECURSIVE KnownFrom(_, _)
KnownFrom(hist, pos) ==
  IF pos > Len(hist) THEN <<>>
  ELSE IF hist[pos] = Unknown THEN KnownFrom(hist, pos + 1)
  ELSE <<hist[pos]>> \o KnownFrom(hist, pos + 1)

RECURSIVE SeqSum(_)
SeqSum(s) == IF Len(s) = 0 THEN 0 ELSE Head(s) + SeqSum(Tail(s))

\* The rolling window: baseline filter, then NULL filter (inside
\* KnownFrom), then the last WindowSize entries -- the TS ordering.
WindowSeq(hist, base) ==
  LET known == IF base < Len(hist) THEN KnownFrom(hist, base + 1) ELSE <<>>
  IN IF Len(known) <= WindowSize THEN known
     ELSE SubSeq(known, Len(known) - WindowSize + 1, Len(known))

RollingSum(hist, base) == SeqSum(WindowSeq(hist, base))
RollingNonempty(hist, base) == Len(WindowSeq(hist, base)) > 0

\* TS `rollingRealizedPnlHaltedFromCloses`: empty window = no halt.
RollingHalted(hist, base) ==
  /\ RollingNonempty(hist, base)
  /\ RollingSum(hist, base) < -HaltLoss

\* Sum of ALL known closes, ignoring window and baseline: only the old
\* sticky build reads this.
CumulativeSum(hist) == SeqSum(KnownFrom(hist, 1))
KnownCount(hist) == Len(KnownFrom(hist, 1))

\* Next halt value after `newHist`/`newBase` are in place. The rolling
\* build recomputes from scratch (non-sticky); the old build latches on
\* the cumulative sum and ignores window and baseline entirely.
HaltUpdate(newHist, newBase) ==
  IF StickyHalt
  THEN halt \/ (CumulativeSum(newHist) < -HaltLoss)
  ELSE RollingHalted(newHist, newBase)

Init ==
  /\ history = <<>>
  /\ baseline = 0
  /\ halt = FALSE

\* One close with a measured realized value.
CloseKnown ==
  /\ Len(history) < MaxCloses
  /\ LET newHist == Append(history, PerClose)
     IN /\ history' = newHist
        /\ baseline' = baseline
        /\ halt' = HaltUpdate(newHist, baseline)

\* One close whose realized PnL is unknown (NULL): recorded in the
\* history, filtered out of every sum and window.
CloseUnknown ==
  /\ Len(history) < MaxCloses
  /\ LET newHist == Append(history, Unknown)
     IN /\ history' = newHist
        /\ baseline' = baseline
        /\ halt' = HaltUpdate(newHist, baseline)

\* `prism resume --pnl-halt`: move the baseline to the current end of the
\* history. No post-baseline close exists yet, so the rolling window is
\* empty and the halt clears immediately (deadlock-freedom).
Override ==
  /\ baseline < Len(history)
  /\ LET newBase == Len(history)
     IN /\ baseline' = newBase
        /\ history' = history
        /\ halt' = HaltUpdate(history, newBase)

Next == CloseKnown \/ CloseUnknown \/ Override \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ Len(history) <= MaxCloses
  /\ baseline \in 0..Len(history)
  /\ halt \in BOOLEAN
  /\ \A i \in DOMAIN history: history[i] \in {PerClose, Unknown}

\* (a) Safety: the halt is armed only while the rolling sum over the last
\* WindowSize known post-baseline closes is below the threshold. (The
\* cumulative realized total no longer proves this: late losses rolling
\* out of the window, or an override, must lift the halt.)
HaltImpliesLoss ==
  halt => (RollingNonempty(history, baseline)
           /\ RollingSum(history, baseline) < -HaltLoss)

\* (b) Deadlock-freedom: immediately after an override no post-baseline
\* close exists, so the halt is clear until fresh closes arrive. Also
\* true at cold start (baseline = Len = 0).
OverrideClearsHalt == (baseline = Len(history)) => ~halt

\* (c) Re-arming: fresh post-override losses that push the rolling sum
\* below the threshold arm the halt again -- pre-baseline losses alone
\* never do (they are outside the window; see OverrideClearsHalt).
PostOverrideRearm ==
  (baseline > 0 /\ RollingNonempty(history, baseline)
   /\ RollingSum(history, baseline) < -HaltLoss) => halt

\* The honest-books identity, restated over the known closes (unknown
\* closes contribute no realized PnL). Violated by SubtractOverhead =
\* FALSE, which books Rent - RealLoss per known close instead.
LedgerMatchesTruePnl == CumulativeSum(history) = KnownCount(history) * (-RealLoss)

\* Never report profit while every known close loses money.
NoPhantomProfit == CumulativeSum(history) <= 0

====
