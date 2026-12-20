---- MODULE RaydiumPaper ----
\* Formal model of the paper-only Raydium CLMM lane:
\*   engine/raydium-paper-service.ts  evaluateRaydiumPaperLane /
\*     isRaydiumPaperCandidate / buildRaydiumPaperPosition / raydiumPaperConfigFrom
\*   engine/venues/clmm-paper-kernel.ts  advanceOpenPositionBook /
\*     computePaperEntryCapacity / openPaperCandidates / updateOpenPosition /
\*     evaluateClmmPaperExit (evaluateRaydiumPaperExit alias) /
\*     summarizeClmmPaperBook (summarizeRaydiumPaperBook alias)
\*   engine/cycle/scan-universe.ts  scheduleRaydiumPaperRefresh (the paper-only gate)
\*   engine/db.ts (v43)     raydium_paper_positions, partial unique index
\*                          idx_raydium_paper_positions_pool_open
\*
\* What is modeled (amounts are small integers, entry = 100; the modeled
\* universe is 2 pools with the book capped at MaxOpenPositions = 1 in
\* every config, so the slot guard is exercised with a tiny state space):
\*
\*   Paper-only gate. `scheduleRaydiumPaperRefresh` returns before any lane
\*   work unless RAYDIUM_PAPER_ENABLED=true AND PAPER_TRADING=true
\*   (scan-universe.ts: `raydiumPaperEnabled !== true` -> return;
\*   `paperTrading !== true` -> warn + return). Here GateOpen =
\*   IgnorePaperGate \/ (PaperEnabled /\ PaperTrading) guards every
\*   Advance/Exit/Open action, so a disabled or live configuration
\*   admits no open/close transitions at all.
\*
\*   Book / cash. `buildPaperPosition` always deposits exactly
\*   `entrySizeUsd` with currentValue = entrySize and fees = 0.
\*   `computePaperEntryCapacity` derives
\*     availableCashUsd = max(0, portfolioUsd + realizedUsd - investedUsd)
\*     slots           = max(0, trunc(maxOpenPositions) - remainingOpen)
\*   where realizedUsd sums CLOSED realized PnL signed (losses included;
\*   `sumClosedRealized` + this-cycle closed rows) and investedUsd sums
\*   open deposits. `openPaperCandidates` opens only while slots > 0 and
\*   availableCashUsd >= entrySizeUsd, decrementing both per open.
\*   Candidates exclude `openPools \cup closedPools` (pools still open
\*   after this refresh's exits, plus pools closed this refresh), so
\*   there is one open position per pool and never a same-cycle
\*   re-entry. The DB partial unique index is the persistence backstop
\*   for the one-open-per-pool rule; here each pool has exactly one
\*   position slot, which is that rule by construction, and the
\*   closedThisCycle flags (set at Exit, cleared at Tick, checked at
\*   Open) are the closedPools exclusion.
\*
\*   Exit precedence + realized identity. `updateOpenPosition` marks the
\*   position and accrues fees, then `evaluateRaydiumPaperExit` picks
\*   stop-loss before take-profit before timebox on paper equity
\*   (currentValue + cumulativeFees) vs deposited basis, and books
\*     realized = computeRealizedPnlUsd(value, fees, deposited)
\*                - paperCloseCostsUsd(...)
\*              = value + fees - deposited - closeCosts.
\*   Losses are signed: nothing clamps a negative realized to 0. At
\*   Exit the close snapshot is copied to the last* ghost fields (the
\*   closed row's final mark/fees/reason/realized, in the style of
\*   Reshape's lastDrift) and the pool slot is vacated (registers reset
\*   to entry/0/0), so the identity/precedence invariants read the
\*   snapshot while the state space stays small.
\*
\* Abstractions (deliberate; safety over pricing fidelity):
\*   - The CLMM mark formula and the bounded fee-share accrual are NOT
\*     modeled. Advance nondeterministically picks the next mark from
\*     MarkValues {40, 100, 140} (below the stop band / at entry /
\*     above the take-profit band) and a fee accrual of 0 or FeeStep
\*     (in-range/out-of-range and share math collapse into that
\*     choice), and age counts Advances instead of milliseconds. A
\*     nonzero constant CloseCostAmt stands in for paperCloseCostsUsd
\*     (which varies with age/fees; a fixed nonzero cost is what pins
\*     the "- closeCosts" term of the identity -- CloseCostAmt = 0
\*     would make the omit-costs defect undetectable).
\*   - Refresh is logical actions over one `cycle` counter
\*     (Advance/Exit of open pools, then Open), interleavable within a
\*     cycle -- a conservative over-approximation of the TS fixed
\*     advance-then-open order. The same-cycle exclusion is enforced
\*     by the closedThisCycle flags, so every interleaving must still
\*     satisfy it.
\*   - Entry admission (venue/tick spacing/floors/ranking in
\*     isRaydiumPaperCandidate + rankCandidates), observation fetching,
\*     refresh-interval pacing, service-absence, multi-slot books
\*     (MaxOpenPositions > 1), and all persistence are outside this
\*     model.
\*
\* Defect builds (each isolates exactly one invariant):
\*   ClampLossesToZero = TRUE  capacity sums per-close max(0, realized)
\*     instead of the signed realized, so available cash ignores
\*     realized losses. Must violate AvailableCashMatchesSignedBook.
\*   OmitCloseCosts = TRUE     booked realized omits the "- closeCosts"
\*     term. Must violate RealizedMatchesIdentity.
\*   IgnorePaperGate = TRUE    the paper-only gate is bypassed. Must
\*     violate PaperOnlyGate.
\* EntryCashGuardRespected is stated over the capacity ledger the entry
\* guard actually reads (capacityRealized), and AvailableCashMatches-
\* SignedBook pins that ledger to the signed book, so each defect above
\* trips exactly its own invariant.
\*
\* Run:
\*   bunx everystate -config RaydiumPaperFixed.cfg RaydiumPaper.tla
\*   bunx everystate -config RaydiumPaperGateOff.cfg RaydiumPaper.tla
\*   bunx everystate -config RaydiumPaperDisabled.cfg RaydiumPaper.tla
\*   bunx everystate -config RaydiumPaperBuggy.cfg RaydiumPaper.tla
\*   bunx everystate -config RaydiumPaperOmitCostsBuggy.cfg RaydiumPaper.tla
\*   bunx everystate -config RaydiumPaperGateBuggy.cfg RaydiumPaper.tla

EXTENDS Naturals, Integers, TLC

CONSTANTS
  PortfolioUsd,        \* RAYDIUM_PAPER_PORTFOLIO_USD (virtual cash seed)
  EntrySizeUsd,        \* RAYDIUM_PAPER_ENTRY_SIZE_USD (every deposit)
  MaxOpenPositions,    \* RAYDIUM_PAPER_MAX_OPEN_POSITIONS (slots; configs use 1)
  MaxCycles,           \* bounded refresh cycles (state-space bound)
  MaxCloses,           \* bounded closes (state-space bound)
  StopLossEquity,      \* deposited * (1 - stopLossPct), scaled
  TakeProfitEquity,    \* deposited * (1 + takeProfitPct), scaled
  MaxHoldAge,          \* timebox: age >= this exits
  MaxAge,              \* modeled age bound for Advance
  MaxFees,             \* modeled cumulative-fee bound
  FeeStep,             \* fee accrual choice per Advance (0 or FeeStep)
  CloseCostAmt,        \* constant modeled paperCloseCostsUsd (> 0)
  PaperEnabled,        \* RAYDIUM_PAPER_ENABLED
  PaperTrading,        \* PAPER_TRADING
  ClampLossesToZero,   \* defect: capacity ignores realized losses
  OmitCloseCosts,      \* defect: realized omits - closeCosts
  IgnorePaperGate      \* defect: paper-only gate bypassed

\* Marks an open position can be advanced to. EntrySizeUsd (100 in the
\* configs) must be one of them: Open stamps the entry mark.
MarkValues == {40, 100, 140}

Max0(x) == IF x < 0 THEN 0 ELSE x

VARIABLES
  cycle,               \* refresh counter (bounded by MaxCycles)
  open1, open2,        \* pool slots currently open (one slot per pool)
  value1, value2,      \* currentValueUsd mark per pool (entry when vacated)
  fees1, fees2,        \* cumulativeFeesUsd per pool (0 when vacated)
  age1, age2,          \* Advances since open per pool (0 when vacated)
  closedThisCycle1, closedThisCycle2, \* pool closed in the current cycle
  signedRealized,      \* sum of closed realized PnL, signed (the book)
  capacityRealized,    \* sum the capacity function reads (defect-selected)
  closes,              \* closes so far (bounded)
  hasClosed,           \* any close has booked (ghost for last* invariants)
  lastValue, lastFees, lastAge,       \* mark/fees/age at the last close
  lastReason,          \* close reason of the last close ("none" = never)
  lastRealized,        \* booked realized of the last close
  lastCloseCosts       \* modeled close costs of the last close

vars == <<cycle, open1, open2, value1, value2, fees1, fees2, age1, age2,
           closedThisCycle1, closedThisCycle2,
           signedRealized, capacityRealized, closes, hasClosed,
           lastValue, lastFees, lastAge, lastReason, lastRealized,
           lastCloseCosts>>

OpenCount == (IF open1 THEN 1 ELSE 0) + (IF open2 THEN 1 ELSE 0)
OpenDeposited == OpenCount * EntrySizeUsd

\* `computePaperEntryCapacity`: available = max(0, portfolio +
\* realized-read-by-capacity - invested). Fixed build reads the signed
\* sum; ClampLossesToZero reads per-close max(0, realized).
AvailableCash == Max0(PortfolioUsd + capacityRealized - OpenDeposited)

\* `refreshRaydiumPaperLane`'s paper-only gate.
GateOpen == IgnorePaperGate \/ (PaperEnabled /\ PaperTrading)

\* `evaluateRaydiumPaperExit` precedence: stop-loss -> take-profit ->
\* timebox, on equity = value + fees.
ExitReason(eq, age) ==
  IF eq <= StopLossEquity THEN "stop-loss"
  ELSE IF eq >= TakeProfitEquity THEN "take-profit"
  ELSE IF age >= MaxHoldAge THEN "timebox"
  ELSE "none"

\* Booked realized: value + fees - deposited - closeCosts (signed).
RealizedFor(v, f) ==
  IF OmitCloseCosts THEN v + f - EntrySizeUsd
  ELSE v + f - EntrySizeUsd - CloseCostAmt

CapacityContribution(r) ==
  IF ClampLossesToZero /\ r < 0 THEN 0 ELSE r

Init ==
  /\ cycle = 0
  /\ open1 = FALSE /\ open2 = FALSE
  /\ value1 = EntrySizeUsd /\ value2 = EntrySizeUsd
  /\ fees1 = 0 /\ fees2 = 0
  /\ age1 = 0 /\ age2 = 0
  /\ closedThisCycle1 = FALSE /\ closedThisCycle2 = FALSE
  /\ signedRealized = 0 /\ capacityRealized = 0
  /\ closes = 0
  /\ hasClosed = FALSE
  /\ lastValue = 0 /\ lastFees = 0 /\ lastAge = 0
  /\ lastReason = "none"
  /\ lastRealized = 0 /\ lastCloseCosts = 0

\* One refresh boundary passes: the cycle counter advances and the
\* closed-this-cycle exclusions lapse (a pool closed last cycle is a
\* candidate again this cycle).
Tick ==
  /\ cycle < MaxCycles
  /\ cycle' = cycle + 1
  /\ closedThisCycle1' = FALSE
  /\ closedThisCycle2' = FALSE
  /\ UNCHANGED <<open1, open2, value1, value2, fees1, fees2, age1, age2,
                 signedRealized, capacityRealized, closes, hasClosed,
                 lastValue, lastFees, lastAge, lastReason, lastRealized,
                 lastCloseCosts>>

\* `updateOpenPosition` mark/accrue step for pool 1: pick the next mark
\* and a bounded fee accrual; the exit is judged on the updated fields
\* by Exit1 (mirroring update-then-evaluate in the TS).
Advance1 ==
  /\ GateOpen
  /\ open1
  /\ age1 < MaxAge
  /\ \E nv \in MarkValues, acc \in {0, FeeStep}:
       /\ fees1 + acc <= MaxFees
       /\ value1' = nv
       /\ fees1' = fees1 + acc
       /\ age1' = age1 + 1
       /\ UNCHANGED <<cycle, open1, open2, value2, fees2, age2,
                      closedThisCycle1, closedThisCycle2,
                      signedRealized, capacityRealized, closes,
                      hasClosed, lastValue, lastFees, lastAge,
                      lastReason, lastRealized, lastCloseCosts>>

Advance2 ==
  /\ GateOpen
  /\ open2
  /\ age2 < MaxAge
  /\ \E nv \in MarkValues, acc \in {0, FeeStep}:
       /\ fees2 + acc <= MaxFees
       /\ value2' = nv
       /\ fees2' = fees2 + acc
       /\ age2' = age2 + 1
       /\ UNCHANGED <<cycle, open1, open2, value1, fees1, age1,
                      closedThisCycle1, closedThisCycle2,
                      signedRealized, capacityRealized, closes,
                      hasClosed, lastValue, lastFees, lastAge,
                      lastReason, lastRealized, lastCloseCosts>>

\* `evaluateRaydiumPaperExit` close for pool 1, on already-updated
\* mark/fees: precedence stop-loss -> take-profit -> timebox; disabled
\* while no exit condition holds. Books the signed realized (less
\* modeled close costs), flags the pool closed this cycle, copies the
\* snapshot to the last* ghosts, and vacates the slot.
Exit1 ==
  /\ GateOpen
  /\ open1
  /\ closes < MaxCloses
  /\ LET eq == value1 + fees1
         reason == ExitReason(eq, age1)
         booked == RealizedFor(value1, fees1)
     IN /\ reason /= "none"
        /\ open1' = FALSE
        /\ value1' = EntrySizeUsd
        /\ fees1' = 0
        /\ age1' = 0
        /\ closedThisCycle1' = TRUE
        /\ signedRealized' = signedRealized + booked
        /\ capacityRealized' =
             capacityRealized + CapacityContribution(booked)
        /\ closes' = closes + 1
        /\ hasClosed' = TRUE
        /\ lastValue' = value1
        /\ lastFees' = fees1
        /\ lastAge' = age1
        /\ lastReason' = reason
        /\ lastRealized' = booked
        /\ lastCloseCosts' = CloseCostAmt
        /\ UNCHANGED <<cycle, open2, value2, fees2, age2,
                       closedThisCycle2>>

Exit2 ==
  /\ GateOpen
  /\ open2
  /\ closes < MaxCloses
  /\ LET eq == value2 + fees2
         reason == ExitReason(eq, age2)
         booked == RealizedFor(value2, fees2)
     IN /\ reason /= "none"
        /\ open2' = FALSE
        /\ value2' = EntrySizeUsd
        /\ fees2' = 0
        /\ age2' = 0
        /\ closedThisCycle2' = TRUE
        /\ signedRealized' = signedRealized + booked
        /\ capacityRealized' =
             capacityRealized + CapacityContribution(booked)
        /\ closes' = closes + 1
        /\ hasClosed' = TRUE
        /\ lastValue' = value2
        /\ lastFees' = fees2
        /\ lastAge' = age2
        /\ lastReason' = reason
        /\ lastRealized' = booked
        /\ lastCloseCosts' = CloseCostAmt
        /\ UNCHANGED <<cycle, open1, value1, fees1, age1,
                       closedThisCycle1>>

\* `openPaperCandidates` for pool 1: slots > 0, available cash covers
\* the entry, the pool is not already open, and it did not close this
\* cycle (~closedThisCycle1 -- the closedPools exclusion).
\* `buildPaperPosition` stamps deposited/value = entrySize, fees = 0.
Open1 ==
  /\ GateOpen
  /\ ~open1
  /\ ~closedThisCycle1
  /\ OpenCount < MaxOpenPositions
  /\ AvailableCash >= EntrySizeUsd
  /\ open1' = TRUE
  /\ value1' = EntrySizeUsd
  /\ fees1' = 0
  /\ age1' = 0
  /\ UNCHANGED <<cycle, open2, value2, fees2, age2,
                 closedThisCycle1, closedThisCycle2, signedRealized,
                 capacityRealized, closes, hasClosed, lastValue,
                 lastFees, lastAge, lastReason, lastRealized,
                 lastCloseCosts>>

Open2 ==
  /\ GateOpen
  /\ ~open2
  /\ ~closedThisCycle2
  /\ OpenCount < MaxOpenPositions
  /\ AvailableCash >= EntrySizeUsd
  /\ open2' = TRUE
  /\ value2' = EntrySizeUsd
  /\ fees2' = 0
  /\ age2' = 0
  /\ UNCHANGED <<cycle, open1, value1, fees1, age1,
                 closedThisCycle1, closedThisCycle2, signedRealized,
                 capacityRealized, closes, hasClosed, lastValue,
                 lastFees, lastAge, lastReason, lastRealized,
                 lastCloseCosts>>

Next == Tick \/ Advance1 \/ Advance2 \/ Exit1 \/ Exit2 \/ Open1 \/ Open2
        \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ cycle \in 0..MaxCycles
  /\ open1 \in BOOLEAN /\ open2 \in BOOLEAN
  /\ value1 \in MarkValues /\ value2 \in MarkValues
  /\ fees1 \in 0..MaxFees /\ fees2 \in 0..MaxFees
  /\ age1 \in 0..MaxAge /\ age2 \in 0..MaxAge
  /\ closedThisCycle1 \in BOOLEAN /\ closedThisCycle2 \in BOOLEAN
  /\ signedRealized \in -500..500
  /\ capacityRealized \in -500..500
  /\ closes \in 0..MaxCloses
  /\ hasClosed \in BOOLEAN
  /\ lastValue \in MarkValues \cup {0}
  /\ lastFees \in 0..MaxFees
  /\ lastAge \in 0..MaxAge
  /\ lastReason \in {"none", "stop-loss", "take-profit", "timebox"}
  /\ lastRealized \in -500..500
  /\ lastCloseCosts \in {0, CloseCostAmt}

\* Paper-only gate: unless enabled AND paper trading, the lane never
\* opens or closes anything. Violated by IgnorePaperGate = TRUE.
PaperOnlyGate ==
  (PaperEnabled /\ PaperTrading)
  \/ (~open1 /\ ~open2 /\ ~hasClosed /\ signedRealized = 0)

\* Slot cap: at most MaxOpenPositions open (`slots` in
\* computePaperEntryCapacity, enforced per open in openPaperCandidates).
OpenCountWithinCap == OpenCount <= MaxOpenPositions

\* One open per pool: each pool contributes at most one slot (a single
\* boolean per pool, cf. the v42 partial unique index
\* idx_raydium_paper_positions_pool_open), so the open count is bounded
\* by the pool count; the binding constraint in these configs is
\* OpenCountWithinCap (MaxOpenPositions = 1).
OneOpenPerPool == OpenCount <= 2

\* No same-cycle re-entry: a pool open now did not close this cycle
\* (closedPools exclusion in evaluateRaydiumPaperLane).
NoSameCycleReentry ==
  /\ (open1 => ~closedThisCycle1)
  /\ (open2 => ~closedThisCycle2)

\* The capacity ledger is the signed book: available cash =
\* max(0, portfolio + SUM(closed realized, signed incl. losses)
\*      - SUM(open deposited)). Violated by ClampLossesToZero = TRUE,
\* which lets cash ignore realized losses.
AvailableCashMatchesSignedBook ==
  AvailableCash =
    Max0(PortfolioUsd + signedRealized - OpenDeposited)

\* Realized identity at the last close: booked realized =
\* currentValue + cumulativeFees - deposited - closeCosts, losses
\* signed (a losing close books negative). Violated by
\* OmitCloseCosts = TRUE.
RealizedMatchesIdentity ==
  ~hasClosed
  \/ lastRealized = lastValue + lastFees - EntrySizeUsd - lastCloseCosts

\* Exit precedence at the last close: stop-loss is judged first (a
\* take-profit close is never inside the stop band), then take-profit,
\* then timebox (inside neither band, aged past MaxHoldAge).
ExitPrecedenceRespected ==
  ~hasClosed
  \/ LET eq == lastValue + lastFees
     IN /\ (lastReason = "stop-loss" => eq <= StopLossEquity)
        /\ (lastReason = "take-profit" =>
              eq > StopLossEquity /\ eq >= TakeProfitEquity)
        /\ (lastReason = "timebox" =>
              eq > StopLossEquity /\ eq < TakeProfitEquity
              /\ lastAge >= MaxHoldAge)

\* Entries respect the capacity the guard reads: after-open
\* portfolio + capacityRealized - openDeposited never goes negative
\* (each Open required AvailableCash >= entry size). Stated over the
\* capacity ledger; AvailableCashMatchesSignedBook pins that ledger
\* to the signed book so the clamp defect trips exactly one invariant.
EntryCashGuardRespected ==
  PortfolioUsd + capacityRealized - OpenDeposited >= 0

====
