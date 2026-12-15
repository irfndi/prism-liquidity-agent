---- MODULE RaydiumLive ----
\* Formal model of the Raydium CLMM live-execution seam invariants
\* (docs/raydium-live-clmm.md; engine/venue-execution.ts +
\* engine/raydium-clmm-live.ts):
\*
\*   - Fail-closed gate: a live action (decrease / close / book) executes
\*     only when EVERY precondition holds (operator flag on, paper mode
\*     off, wallet present, execution port available). Reads are ungated
\*     by design and are not modeled (they move no funds).
\*   - Close sequencing: the position NFT close is sequenced only after
\*     the full-liquidity decrease has landed (two-step CLMM close).
\*   - Both-legs-or-NULL booking: realized PnL is booked only when the
\*     withdrawal is fully priced AND the entry overhead was measured.
\*
\* Defect constants select the negative controls:
\*   - GateBug = TRUE lets actions run with the gate closed
\*     -> violates NoActionWithoutGate.
\*   - CloseBug = TRUE closes the NFT before any decrease
\*     -> violates CloseOnlyAfterDecrease.
\*   - UnpricedBookBug = TRUE books realized while unpriced/unmeasured
\*     -> violates RealizedOnlyWhenPriced.
\*
\* Run:
\*   bunx everystate -config RaydiumLiveFixed.cfg RaydiumLive.tla
\*   bunx everystate -config RaydiumLiveGateBuggy.cfg RaydiumLive.tla
\*   bunx everystate -config RaydiumLiveCloseBuggy.cfg RaydiumLive.tla
\*   bunx everystate -config RaydiumLiveUnpricedBuggy.cfg RaydiumLive.tla

EXTENDS Naturals, Integers

CONSTANTS
  Enabled,            \* operator live flag (RAYDIUM_LIVE_ENABLED)
  PaperTrading,       \* paper mode must block live actions
  HasWallet,          \* wallet key present
  PortAvailable,      \* SDK execution port injected
  GateBug,            \* defect: actions ignore the gate
  CloseBug,           \* defect: NFT close before decrease
  UnpricedBookBug,    \* defect: book realized unpriced/unmeasured
  Priced,             \* withdrawal fully priced (both legs)
  OverheadMeasured,   \* entry overhead like-measured
  Deposit,            \* cost basis, cents
  WithdrawC,          \* gross measured withdrawal, cents
  OverheadC           \* measured entry overhead, cents

VARIABLES
  phase,              \* "idle" | "decreased" | "closed"
  decreaseLanded,     \* full-liquidity decrease confirmed
  actedWithoutGate,   \* history: an action ran with the gate closed
  booked              \* realized PnL booked

vars == <<phase, decreaseLanded, actedWithoutGate, booked>>

Init ==
  /\ phase = "idle"
  /\ decreaseLanded = FALSE
  /\ actedWithoutGate = FALSE
  /\ booked = FALSE

GateOpen == Enabled /\ ~PaperTrading /\ HasWallet /\ PortAvailable

\* Fixed build: actions require the open gate. The gate defect lets an
\* action run anyway and records the history flag.
ActionAllowed == GateOpen \/ GateBug

Decrease ==
  /\ phase = "idle"
  /\ ActionAllowed
  /\ phase' = "decreased"
  /\ decreaseLanded' = TRUE
  /\ actedWithoutGate' = IF GateOpen THEN actedWithoutGate ELSE TRUE
  /\ UNCHANGED booked

\* Fixed build closes only from the decreased phase; the close defect
\* burns the NFT straight from idle.
Close ==
  /\ phase \in {"decreased", "idle"}
  /\ (phase = "decreased" \/ CloseBug)
  /\ ActionAllowed
  /\ phase' = "closed"
  /\ actedWithoutGate' = IF GateOpen THEN actedWithoutGate ELSE TRUE
  /\ UNCHANGED <<decreaseLanded, booked>>

\* Fixed build books realized only when fully priced with measured
\* overhead; the booking defect books regardless.
Book ==
  /\ phase = "closed"
  /\ ~booked
  /\ ActionAllowed
  /\ ((Priced /\ OverheadMeasured) \/ UnpricedBookBug)
  /\ booked' = TRUE
  /\ actedWithoutGate' = IF GateOpen THEN actedWithoutGate ELSE TRUE
  /\ UNCHANGED <<phase, decreaseLanded>>

StayClosed ==
  /\ phase = "closed"
  /\ booked
  /\ UNCHANGED vars

\* Stutter so an unpriced closed position (never books) is not a deadlock.
Idle == UNCHANGED vars

Next == Decrease \/ Close \/ Book \/ StayClosed \/ Idle
Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ phase \in {"idle", "decreased", "closed"}
  /\ decreaseLanded \in BOOLEAN
  /\ actedWithoutGate \in BOOLEAN
  /\ booked \in BOOLEAN

\* No live action ever executes while the gate is closed.
NoActionWithoutGate == ~actedWithoutGate

\* The NFT close is sequenced only after the decrease landed.
CloseOnlyAfterDecrease == phase = "closed" => decreaseLanded

\* Realized is booked only when fully priced with measured overhead.
RealizedOnlyWhenPriced ==
  booked => (Priced /\ OverheadMeasured)

====
