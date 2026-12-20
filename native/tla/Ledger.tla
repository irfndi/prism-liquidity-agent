---- MODULE Ledger ----
\* Formal model of the position ledger + rolling-realized-PnL halt.
\*
\* Purpose: prove the accounting property the live system violated on
\* 2026-11-26, and pin the halt to the semantics `engine/pnl-halt.ts`
\* (`rollingRealizedPnlHaltedFromCloses`, driven per cycle by
\* `evaluateCycleRealizedPnlHalt` in `engine/cycle/post-cycle-maintenance.ts`):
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
\* Settlement composition (v35, `engine/autonomous/settlement-actualization.ts`
\* `settlementGroupRealizedUsd`/`finalizeSettlementGroups`): a close whose
\* withdrawal pricing was NULL can be filled in from its settlement group --
\* the direct close-SOL leg (`settlementCloseSolProceedsUsd`, stored on the
\* position, never submitted as a job) added ONCE to the confirmed job
\* outputs, less the measured entry overhead and the close costs. In the
\* runtime's algebra (`computeNetRealizedPnlUsd`, `engine/pnl.ts`) the job
\* execution costs gross the proceeds back up and debit again, so they
\* cancel; the realized figure is
\*   closeSol + SUM(jobOutputs) + priorFees + priorRewards
\*     - depositedUsd - closeCosts - entryOverhead.
\* It is NULL unless every priced component is present
\* (`settlementJobsFullyPriced` + `isPricedCloseSolProceeds` +
\* overhead-covered): a positive-intent job that confirmed with $0 output,
\* or never confirmed, values that leg at $0, so filling from a partial
\* group would book the missing leg as a loss. The fill-in only ever
\* replaces a NULL realized (`effectiveSettlementRealized` never clobbers a
\* withdrawal-priced figure), so the settled closes below are a parallel
\* candidate log (`settled`), NOT extra entries in `history`: the close
\* itself is already represented there (as `CloseUnknown` when its
\* withdrawal went unpriced), and the halt machinery is untouched.
\* `DoubleCountCloseSol = TRUE` selects the defective build that adds the
\* close-SOL leg twice (once inside the job outputs, once from the stored
\* component); it must violate SettledMatchesComponents. Amounts are fixed
\* model constants in cents (prior fees/rewards abstracted to 0, the
\* execution-cost cancellation above applied); `MaxSettledCloses = 0` in
\* the older configs disables the lane and preserves their state spaces.
\*
\* Run: bunx everystate -config LedgerFixed.cfg Ledger.tla
\*      bunx everystate -config LedgerBuggy.cfg Ledger.tla
\*      bunx everystate -config LedgerOverheadBuggy.cfg Ledger.tla
\*      bunx everystate -config LedgerSettlementFixed.cfg Ledger.tla
\*      bunx everystate -config LedgerSettlementBuggy.cfg Ledger.tla

EXTENDS Naturals, Integers, Sequences

CONSTANTS
  Deposit,          \* cost basis recorded at entry, cents
  Rent,             \* cash spent beyond the deposit (rent+wrap+fee), cents
  RealLoss,         \* TRUE trading loss per close, cents (> 0)
  MaxCloses,        \* positions in the run
  HaltLoss,         \* halt arms once the rolling sum is below -HaltLoss cents
  WindowSize,       \* rolling window: last WindowSize KNOWN post-baseline closes
  SubtractOverhead, \* TRUE = fixed books, FALSE = the 2026-11 regression
  StickyHalt,       \* TRUE = old sticky/cumulative halt, FALSE = rolling halt
  MaxSettledCloses, \* settled closes in the run (0 disables the settlement lane)
  DoubleCountCloseSol \* TRUE = defective build: close-SOL leg added twice

VARIABLES
  history,          \* realized PnL per close, oldest first; Unknown = NULL
  baseline,         \* override baseline as a history length (0 = no override)
  halt,             \* rolling halt armed (recomputed, never sticky unless StickyHalt)
  settled           \* settled candidates: <<closeSolPriced, job1Kind, job2Kind, realized>>

\* NULL realized marker for one history entry. An integer sentinel, not a
\* string: everystate equality is typed (int /= string comparison errors),
\* and no configured PerClose can equal it.
Unknown == 1000000007

vars == <<history, baseline, halt, settled>>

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

\* ── Settlement composition (v35) ─────────────────────────────────────────────
\* Fixed component amounts, cents. `Rent` is the measured entry overhead the
\* finalizer debits once; `Deposit` is the cost basis; prior claimed
\* fees/rewards are abstracted to 0 and job execution costs cancel (see the
\* header algebra), leaving close costs (`liveCloseCostsUsd` with
\* `swapCostPct: 0` in the settlement path: gas + claims only).
CloseSolAmt == 600
JobOutputAmt == 500
CloseCostsAmt == 40

\* The two modeled jobs, by intent/outcome kind:
\*   "posConfirmed"   positive intent, confirmed, positive output
\*   "posZero"        positive intent, confirmed, $0 output (priced at $0)
\*   "posUnconfirmed" positive intent, never confirmed
\*   "zeroIntent"     zero-amount job, confirmed, $0 output (vacuously priced)
JobKinds == {"posConfirmed", "posZero", "posUnconfirmed", "zeroIntent"}

JobPositiveIntent(kind) == kind /= "zeroIntent"

JobOutput(kind) == IF kind = "posConfirmed" THEN JobOutputAmt ELSE 0

\* `settlementJobsFullyPriced` per job: a zero-intent job is vacuously
\* priced; a positive-intent job needs confirmed positive output.
JobPriced(kind) == ~JobPositiveIntent(kind) \/ kind = "posConfirmed"

\* Every priced component present: close-SOL finite (`isPricedCloseSol-
\* Proceeds`), both jobs priced, and the gross proceeds covering the
\* measured overhead (`overheadCovered`; with the amounts above the gross
\* of a fully priced group is >= CloseSolAmt > Rent in the configs, so this
\* clause mirrors the code without biting independently).
FullyPriced(cp, j1, j2) ==
  /\ cp
  /\ JobPriced(j1)
  /\ JobPriced(j2)
  /\ (Rent = 0 \/ (IF cp THEN CloseSolAmt ELSE 0) + JobOutput(j1) + JobOutput(j2) >= Rent)

\* The component sum the finalizer books when fully priced: close-SOL leg
\* added ONCE plus confirmed job outputs, less cost basis (`Deposit`),
\* entry overhead (`Rent`) and close costs.
ComponentSum(cp, j1, j2) ==
  (IF cp THEN CloseSolAmt ELSE 0) + JobOutput(j1) + JobOutput(j2)
    - Deposit - Rent - CloseCostsAmt

\* What the selected build books for one settled close: Unknown (NULL)
\* unless fully priced; the defective build adds the close-SOL leg twice.
SettledRealized(cp, j1, j2) ==
  IF ~FullyPriced(cp, j1, j2) THEN Unknown
  ELSE IF DoubleCountCloseSol THEN ComponentSum(cp, j1, j2) + CloseSolAmt
       ELSE ComponentSum(cp, j1, j2)

Init ==
  /\ history = <<>>
  /\ baseline = 0
  /\ halt = FALSE
  /\ settled = <<>>

\* One close with a measured realized value.
CloseKnown ==
  /\ Len(history) < MaxCloses
  /\ LET newHist == Append(history, PerClose)
     IN /\ history' = newHist
        /\ baseline' = baseline
        /\ halt' = HaltUpdate(newHist, baseline)
  /\ UNCHANGED settled

\* One close whose realized PnL is unknown (NULL): recorded in the
\* history, filtered out of every sum and window.
CloseUnknown ==
  /\ Len(history) < MaxCloses
  /\ LET newHist == Append(history, Unknown)
     IN /\ history' = newHist
        /\ baseline' = baseline
        /\ halt' = HaltUpdate(newHist, baseline)
  /\ UNCHANGED settled

\* `prism resume --pnl-halt`: move the baseline to the current end of the
\* history. No post-baseline close exists yet, so the rolling window is
\* empty and the halt clears immediately (deadlock-freedom).
Override ==
  /\ baseline < Len(history)
  /\ LET newBase == Len(history)
     IN /\ baseline' = newBase
        /\ history' = history
        /\ halt' = HaltUpdate(history, newBase)
  /\ UNCHANGED settled

\* One settlement-group finalization candidate: the close-SOL leg priced or
\* not, and <= 2 jobs in any intent/outcome kind. The booked realized is
\* NULL (Unknown) unless every positive-intent job confirmed with positive
\* output and the close-SOL leg is priced. Appends to the parallel settled
\* log only -- `history`/`halt` are untouched (see header).
CloseSettled ==
  /\ Len(settled) < MaxSettledCloses
  /\ \E cp \in BOOLEAN, j1 \in JobKinds, j2 \in JobKinds:
       settled' = Append(settled, <<cp, j1, j2, SettledRealized(cp, j1, j2)>>)
  /\ UNCHANGED <<history, baseline, halt>>

Next == CloseKnown \/ CloseUnknown \/ Override \/ CloseSettled \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ Len(history) <= MaxCloses
  /\ baseline \in 0..Len(history)
  /\ halt \in BOOLEAN
  /\ \A i \in DOMAIN history: history[i] \in {PerClose, Unknown}
  /\ Len(settled) <= MaxSettledCloses
  /\ \A i \in DOMAIN settled:
       /\ settled[i][1] \in BOOLEAN
       /\ settled[i][2] \in JobKinds
       /\ settled[i][3] \in JobKinds
       /\ settled[i][4] \in Int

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

\* (d) Settlement composition (v35), the parallel of LedgerMatchesTruePnl
\* for settled closes: the booked realized equals the component sum --
\* close-SOL leg once + confirmed job outputs - Deposit - entry overhead
\* (`Rent`) - close costs -- IFF the close-SOL leg is priced AND every
\* positive-intent job confirmed with positive output (zero-intent jobs
\* vacuous, `FullyPriced`); otherwise the booked realized is NULL
\* (Unknown), never a partial-group figure. Violated by
\* DoubleCountCloseSol = TRUE.
SettledMatchesComponents ==
  \A i \in DOMAIN settled:
    LET e == settled[i]
        cp == e[1]
        j1 == e[2]
        j2 == e[3]
    IN IF FullyPriced(cp, j1, j2)
       THEN e[4] = ComponentSum(cp, j1, j2)
       ELSE e[4] = Unknown

====
