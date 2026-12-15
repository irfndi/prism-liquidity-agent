---- MODULE Venue ----
\* Formal model of the multi-venue ledger invariants (2026-12-15 ADR,
\* docs/plan/2026-12-15-multi-venue-expansion.md):
\*
\*   - Embedded-fee venues (Raydium AMM v4 / CPMM) carry accrued swap fees
\*     inside LP token redemption value. A close withdrawal already contains
\*     those fees, so prior-fee credit must NOT add them again (only explicit
\*     claimed fees credit when EmbeddedFee = TRUE; claimable-fee venues credit
\*     both claimed and separately accrued fees).
\*   - Locked/partial exits (DAMM v2 locks/vesting; any venue whose close is
\*     blocked or leaves liquidity) must never book the position closed. Only
\*     an unblocked full exit closes.
\*
\* Defect constants select the negative controls:
\*   - DoubleCountEmbedded = TRUE adds EmbeddedAmt on top of the withdrawal
\*     in embedded mode -> violates EmbeddedFeeNoDoubleCount.
\*   - PartialCloseBug = TRUE books closed even while locked or liquidity
\*     remains -> violates ClosedOnlyAfterCleanExit.
\*
\* Run:
\*   bunx everystate -config VenueFixed.cfg Venue.tla
\*   bunx everystate -config VenueEmbeddedFeeBuggy.cfg Venue.tla
\*   bunx everystate -config VenuePartialCloseBuggy.cfg Venue.tla

EXTENDS Naturals, Integers

CONSTANTS
  EmbeddedFee,          \* TRUE = fees embedded in withdrawal value
  DoubleCountEmbedded,  \* defect: credit embedded fees again on top
  PartialCloseBug,      \* defect: book closed while locked/liquidity remains
  Deposit,              \* cost basis, cents
  Withdraw,             \* measured withdrawal value (includes embedded fees), cents
  EmbeddedAmt,          \* embedded fee income inside Withdraw, cents
  ClaimedAmt            \* explicit claimed fees, cents

VARIABLES
  phase,                \* "open" | "closed"
  locked,               \* exit blocked on-chain (lock/vesting)
  liquidityLeft,        \* liquidity remains after exit attempt
  bookedRealized        \* ledger realized PnL booked at close, cents

vars == <<phase, locked, liquidityLeft, bookedRealized>>

Init ==
  /\ phase = "open"
  /\ locked \in BOOLEAN
  /\ liquidityLeft \in BOOLEAN
  /\ bookedRealized = 0

Clean == ~locked /\ ~liquidityLeft

\* Fixed build: embedded venues credit only explicitly claimed fees; other
\* venues credit claimed + separately accrued fees. Buggy build double counts
\* embedded fees when EmbeddedFee is TRUE.
PriorFees ==
  IF EmbeddedFee
  THEN (IF DoubleCountEmbedded THEN ClaimedAmt + EmbeddedAmt ELSE ClaimedAmt)
  ELSE ClaimedAmt + EmbeddedAmt

\* Expected prior-fee credit per the invariant (ignores the defect flag).
ExpectedPriorFees ==
  IF EmbeddedFee THEN ClaimedAmt ELSE ClaimedAmt + EmbeddedAmt

\* Fixed build closes only a clean, unblocked, fully withdrawn position;
\* the partial-close defect books closed regardless.
Close ==
  /\ phase = "open"
  /\ (Clean \/ PartialCloseBug)
  /\ phase' = "closed"
  /\ bookedRealized' = Withdraw + PriorFees - Deposit
  /\ UNCHANGED <<locked, liquidityLeft>>

\* Vesting completes / lock expires.
Unlock ==
  /\ locked
  /\ locked' = FALSE
  /\ UNCHANGED <<phase, liquidityLeft, bookedRealized>>

\* Remaining liquidity is removed.
RemoveLiquidity ==
  /\ liquidityLeft
  /\ liquidityLeft' = FALSE
  /\ UNCHANGED <<phase, locked, bookedRealized>>

\* A closed position is terminal (no further ledger actions).
StayClosed ==
  /\ phase = "closed"
  /\ UNCHANGED vars

Next == Close \/ Unlock \/ RemoveLiquidity \/ StayClosed
Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ phase \in {"open", "closed"}
  /\ bookedRealized \in Int

\* Embedded-fee venues never credit embedded fees a second time.
EmbeddedFeeNoDoubleCount ==
  phase = "closed" =>
    bookedRealized = Withdraw + ExpectedPriorFees - Deposit

\* Closed is booked only after an unblocked full exit.
ClosedOnlyAfterCleanExit ==
  phase = "closed" => Clean

====
