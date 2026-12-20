---- MODULE RwaMarketHours ----
\* Formal model of the wired RWA US-equity market-hours guard
\* (`engine/market-hours.ts:evaluateRwaMarketHoursGate` +
\* `engine/cycle/rwa-market-hours-gate.ts`):
\*
\*   - while closed (weekend/off-hours/pre-close buffer/NYSE holiday or
\*     early close projected into `MarketOpen`), an ENABLED guard blocks
\*     every ENTER on a pool holding a configured RWA mint and recommends a
\*     confidence-1 deterministic EXIT for each open position;
\*   - an open session, a disabled guard, or a non-RWA pool is fully inert
\*     (no ENTER block, no EXIT recommendation).
\*
\* The pure decision relation is modelled directly (no price/mark input):
\* hard capital-protection exits remain upstream and untouched, so an unknown
\* mark can never suppress this mark-independent session exit, and the guard
\* never recommends an EXIT when no position is open.
\*
\* Switches (one defect each, all FALSE = fixed production gate):
\*   IgnoreEnterBlock  FALSE = closed RWA pools can still ENTER
\*   ExitWithoutOpen   FALSE = EXIT recommended when no position is open
\*   BlockWhenOpen     FALSE = open-session RWA pools are wrongly blocked
\*
\* Run:
\*   bunx everystate -config RwaMarketHoursFixed.cfg RwaMarketHours.tla
\*   bunx everystate -config RwaMarketHoursOpenFixed.cfg RwaMarketHours.tla
\*   bunx everystate -config RwaMarketHoursIgnoreEnterBuggy.cfg RwaMarketHours.tla
\*   bunx everystate -config RwaMarketHoursExitWithoutOpenBuggy.cfg RwaMarketHours.tla
\*   bunx everystate -config RwaMarketHoursBlockWhenOpenBuggy.cfg RwaMarketHours.tla

EXTENDS Naturals, TLC

CONSTANTS
  Enabled,
  IsRwa,
  MarketOpen,
  IgnoreEnterBlock,   \* defect: closed RWA session does not block ENTER
  ExitWithoutOpen,    \* defect: EXIT recommended without an open position
  BlockWhenOpen       \* defect: open session still blocks ENTER

VARIABLES
  positionOpen,
  enterBlocked,
  exitRecommended

vars == <<positionOpen, enterBlocked, exitRecommended>>

Init ==
  /\ positionOpen \in BOOLEAN
  /\ enterBlocked =
       (Enabled /\ IsRwa /\
         (IF MarketOpen THEN BlockWhenOpen ELSE ~IgnoreEnterBlock))
  /\ exitRecommended =
       (Enabled /\ IsRwa /\ ~MarketOpen /\
         (IF ExitWithoutOpen THEN TRUE ELSE positionOpen))

Stutter == UNCHANGED vars

Spec == Init /\ [][Stutter]_vars

TypeInvariant ==
  /\ positionOpen \in BOOLEAN
  /\ enterBlocked \in BOOLEAN
  /\ exitRecommended \in BOOLEAN

\* A closed session on an enabled RWA pool always blocks ENTER.
ClosedRwaBlocksEnter ==
  (Enabled /\ IsRwa /\ ~MarketOpen) => enterBlocked

\* An open US session never blocks ENTER (the guard is session-window based).
OpenSessionNeverBlocks ==
  MarketOpen => ~enterBlocked

\* EXIT recommendation requires a genuine open position (never a phantom).
ExitRequiresOpenPosition ==
  exitRecommended => positionOpen

\* Guard disabled or a non-RWA pool is fully inert.
DisabledInert ==
  ~Enabled => (~enterBlocked /\ ~exitRecommended)

NonRwaInert ==
  ~IsRwa => (~enterBlocked /\ ~exitRecommended)

====
