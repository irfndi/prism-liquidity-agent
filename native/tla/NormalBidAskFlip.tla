---- MODULE NormalBidAskFlip ----
\* Formal model of the normal-lane Below-Spot SOL Bid -> Maker-Unwind Ask Flip
\* lifecycle (`positionMode: "normal-bidask"` + opt-in `MAKER_UNWIND_ENABLED`):
\*   engine/normal-bidask-lifecycle.ts
\*     isNormalBidAskRestingAboveBand / shouldSkipGenericRebalanceForNormalBidAsk /
\*     evaluateNormalBidAskLifecycleExit / normalBidAskAboveRangeExitReason
\*   engine/single-sided-oor-exit.ts singleSidedOorAboveExitReason
\*     (`[oor-above-profit-lock]`)
\*   engine/cycle/live-exit-evaluation.ts (phase-1 sovereign `[post-entry-security]`
\*     and `[position-loss-cap]` EXITs run before any maker-unwind stop)
\*   engine/cycle/live-rebalance-evaluation.ts maybeMakerUnwindPosition /
\*     decidePhase2Position (an active Ask window suppresses only the phase-2
\*     economic/vol gates and never a phase-1 capital-protection exit)
\*   engine/cycle/live-maker-unwind-wiring.ts evaluateMakerUnwindWiring
\*   engine/maker-unwind.ts (Blood `maker-unwind` kernel contract)
\*
\* Abstraction boundary (modeled preconditions):
\*   Assumes `NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED = TRUE`,
\*   `MAKER_UNWIND_ENABLED = TRUE`, `SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED = TRUE`
\*   with the 5-minute OOR grace matured, maker-unwind placement guards
\*   satisfied (`relistGasCostKnown`, non-tremor, positive net edge), and
\*   ongoing valid Blood/kernel evaluations throughout an active Ask window
\*   (in production, an `invalid-input` kernel failure clears the timeout
\*   tracker and falls back to normal phase-2 evaluation; the timeout guarantee
\*   below is scoped to valid evaluations). The five defect flags toggle the
\*   exact policy guarantees enforced across the lifecycle and wiring modules;
\*   the underlying numeric/edge predicates are verified in the TS/Blood test
\*   suites.
\*
\* Lifecycle:
\*   flat
\*     -> unfilled_bid (above band, 100% SOL quote)
\*          -> runaway_or_timebox_exit   (opt-in unfilled lifecycle exits)
\*          | fill_in_range              (bid fills; fill evidence booked)
\*               -> oor_above_sol_lock   (filled bid recovers above the band:
\*                                        [oor-above-profit-lock] locks the win
\*                                        when enabled and grace has matured)
\*               | oor_below_filled      (100% Token X)
\*                    -> maker_unwind_ask_active (single-sided Ask BidAsk band
\*                                                strictly above the active bin)
\*                         -> maker_fill_clear -> fill_in_range (bounce clears
\*                                                tracker & returns to lane eval)
\*                         | timeout_force_exit         (taker fallback)
\*                         | loss_cap_or_security_exit  (sovereign phase-1 EXIT)
\*
\* Switches (one defect each, all FALSE = fixed production invariants):
\*   AllowUnfilledChaseOrLock        FALSE = an unfilled above-band bid may not be
\*                                     recentered onto spot or prematurely locked
\*   SuppressSovereignExitInMakerAsk FALSE = a phase-1 security/loss-cap EXIT
\*                                     always overrides an active maker Ask
\*   AllowMakerAskAtActiveBin        FALSE = the Ask lower edge must stay strictly
\*                                     above the active bin (newLowerBinId > active)
\*   DropMakerAskTimeoutFallback     FALSE = an elapsed Ask window forces a taker
\*                                     EXIT instead of holding forever
\*   BlockFilledOorAboveLock         FALSE = a filled bid that recovers above its
\*                                     band is never blocked from the OOR-above lock
\*
\* Run:
\*   bunx everystate -config NormalBidAskFlipFixed.cfg NormalBidAskFlip.tla
\*   bunx everystate -config NormalBidAskFlipUnfilledChaseBuggy.cfg NormalBidAskFlip.tla
\*   ... (every .cfg under native/tla is registered in scripts/tla-verify.sh)

EXTENDS Naturals, TLC

CONSTANTS
  MaxAskAge,
  AllowUnfilledChaseOrLock,
  SuppressSovereignExitInMakerAsk,
  AllowMakerAskAtActiveBin,
  DropMakerAskTimeoutFallback,
  BlockFilledOorAboveLock

Phases ==
  { "flat",
    "unfilled_bid",
    "runaway_or_timebox_exit",
    "fill_in_range",
    "oor_above_sol_lock",
    "oor_below_filled",
    "maker_unwind_ask_active",
    "maker_fill_clear",
    "timeout_force_exit",
    "loss_cap_or_security_exit" }

OpenPhases ==
  { "unfilled_bid", "fill_in_range", "oor_below_filled", "maker_unwind_ask_active" }

Zones == { "above", "in", "below" }

UnfilledMoves == { "none", "chase", "lock" }

VARIABLES
  phase,           \* lifecycle phase (see Phases)
  everFilled,      \* positive fill evidence booked (fees/rewards/in-range)
  unfilledMisstep, \* chases/premature locks taken while unfilled
  zone,            \* active bin relative to the position band
  askOffset,       \* placed Ask lower edge relative to active bin (> 0 required)
  askAge,          \* cycles the active Ask window has been held
  sovereignDue     \* phase-1 [post-entry-security]/[position-loss-cap] due

vars ==
  <<phase, everFilled, unfilledMisstep, zone, askOffset, askAge, sovereignDue>>

Init ==
  /\ phase = "flat"
  /\ everFilled = FALSE
  /\ unfilledMisstep = "none"
  /\ zone = "above"
  /\ askOffset = 0
  /\ askAge = 0
  /\ sovereignDue = FALSE

\* Enter the below-spot BidAsk bid: above its band by construction (100% SOL).
EnterBid ==
  /\ phase = "flat"
  /\ phase' = "unfilled_bid"
  /\ UNCHANGED
      <<everFilled, unfilledMisstep, zone, askOffset, askAge, sovereignDue>>

\* Price falls into the below-spot bid: the bid fills (positive fill evidence).
UnfilledFill ==
  /\ phase = "unfilled_bid"
  /\ phase' = "fill_in_range"
  /\ everFilled' = TRUE
  /\ zone' = "in"
  /\ UNCHANGED <<unfilledMisstep, askOffset, askAge, sovereignDue>>

\* Opt-in unfilled resting-bid exits (`[normal-bidask-runaway]` /
\* `[normal-bidask-timebox]`): plain terminal release, never a chase.
UnfilledLifecycleExit ==
  /\ phase = "unfilled_bid"
  /\ phase' = "runaway_or_timebox_exit"
  /\ UNCHANGED
      <<everFilled, unfilledMisstep, zone, askOffset, askAge, sovereignDue>>

\* DEFECT AllowUnfilledChaseOrLock: recenter the unfilled above-band bid onto
\* spot (top-chase) or close it with a premature profit lock. Production
\* forbids both while no fill evidence exists.
UnfilledChaseOrLock ==
  /\ AllowUnfilledChaseOrLock
  /\ phase = "unfilled_bid"
  /\ \E misstep \in { "chase", "lock" } :
       /\ unfilledMisstep' = misstep
       /\ phase' = "unfilled_bid"
       /\ UNCHANGED <<everFilled, zone, askOffset, askAge, sovereignDue>>

\* Price stays inside the filled band.
PriceInBand ==
  /\ phase = "fill_in_range"
  /\ phase' = "fill_in_range"
  /\ zone' = "in"
  /\ UNCHANGED
      <<everFilled, unfilledMisstep, askOffset, askAge, sovereignDue>>

\* Filled bid recovers above its band -> `[oor-above-profit-lock]` locks the
\* 100%-quote win. DEFECT BlockFilledOorAboveLock leaves it stuck in-band
\* above the band instead.
PriceAboveBand ==
  /\ phase = "fill_in_range"
  /\ zone' = "above"
  /\ phase' =
       IF BlockFilledOorAboveLock THEN "fill_in_range" ELSE "oor_above_sol_lock"
  /\ UNCHANGED
      <<everFilled, unfilledMisstep, askOffset, askAge, sovereignDue>>

\* Filled bid drops below its band (100% Token X) -> maker-unwind eligible.
PriceBelowBand ==
  /\ phase = "fill_in_range"
  /\ phase' = "oor_below_filled"
  /\ zone' = "below"
  /\ UNCHANGED
      <<everFilled, unfilledMisstep, askOffset, askAge, sovereignDue>>

\* Place the single-sided above-spot Ask BidAsk band. newLowerBinId > activeBinId
\* is mandatory; DEFECT AllowMakerAskAtActiveBin permits Ask-at-active.
PlaceMakerAsk ==
  /\ phase = "oor_below_filled"
  /\ phase' = "maker_unwind_ask_active"
  /\ askOffset' = IF AllowMakerAskAtActiveBin THEN 0 ELSE 1
  /\ askAge' = 0
  /\ UNCHANGED <<everFilled, unfilledMisstep, zone, sovereignDue>>

\* Bounce fills the Ask / recovery clears the active window.
AskBounceFill ==
  /\ phase = "maker_unwind_ask_active"
  /\ phase' = "maker_fill_clear"
  /\ UNCHANGED
      <<everFilled, unfilledMisstep, zone, askOffset, askAge, sovereignDue>>

\* After recovery clears the maker-unwind tracker, the position returns to
\* normal lane evaluation (in-band with askAge reset), allowing a subsequent
\* OOR-below Ask placement or OOR-above lock in a later episode.
AskBounceReturn ==
  /\ phase = "maker_fill_clear"
  /\ phase' = "fill_in_range"
  /\ zone' = "in"
  /\ askOffset' = 0
  /\ askAge' = 0
  /\ UNCHANGED <<everFilled, unfilledMisstep, sovereignDue>>

\* Each cycle the Ask stays resting. Once the timeout window elapses the
\* policy forces the taker EXIT (timeout_force_exit). DEFECT
\* DropMakerAskTimeoutFallback keeps the window active forever.
AskTimeoutStep ==
  /\ phase = "maker_unwind_ask_active"
  /\ askAge' = IF askAge < MaxAskAge THEN askAge + 1 ELSE askAge
  /\ phase' =
       IF askAge + 1 >= MaxAskAge
         THEN IF DropMakerAskTimeoutFallback
                THEN "maker_unwind_ask_active"
                ELSE "timeout_force_exit"
         ELSE "maker_unwind_ask_active"
  /\ UNCHANGED
      <<everFilled, unfilledMisstep, zone, askOffset, sovereignDue>>

\* Phase-1 sovereign EXIT (`[post-entry-security]` / `[position-loss-cap]`)
\* always overrides any active maker-unwind Ask. DEFECT
\* SuppressSovereignExitInMakerAsk lets the Ask stay active instead.
SovereignBreach ==
  /\ phase \in OpenPhases
  /\ sovereignDue' = TRUE
  /\ phase' =
       IF SuppressSovereignExitInMakerAsk /\ phase = "maker_unwind_ask_active"
         THEN "maker_unwind_ask_active"
         ELSE "loss_cap_or_security_exit"
  /\ UNCHANGED <<everFilled, unfilledMisstep, zone, askOffset, askAge>>

Stutter == UNCHANGED vars

Next ==
  EnterBid \/ UnfilledFill \/ UnfilledLifecycleExit \/ UnfilledChaseOrLock
  \/ PriceInBand \/ PriceAboveBand \/ PriceBelowBand \/ PlaceMakerAsk
  \/ AskBounceFill \/ AskBounceReturn \/ AskTimeoutStep \/ SovereignBreach
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in Phases
  /\ everFilled \in BOOLEAN
  /\ unfilledMisstep \in UnfilledMoves
  /\ zone \in Zones
  /\ askOffset \in 0..1
  /\ askAge \in 0..MaxAskAge
  /\ sovereignDue \in BOOLEAN

\* An UNFILLED resting bid above its band is never chased to spot and never
\* closed by a premature profit lock.
UnfilledBidNeverChasesOrPrematureLocks ==
  phase = "unfilled_bid" => unfilledMisstep = "none"

\* A phase-1 `[post-entry-security]` / `[position-loss-cap]` breach always
\* wins: a maker-unwind Ask is never left active while a sovereign exit is due.
SecurityOrLossCapAlwaysOverridesMakerAsk ==
  sovereignDue => phase = "loss_cap_or_security_exit"

\* Every placed Ask band sits strictly above the active bin
\* (newLowerBinId > activeBinId, never Ask-at-active).
MakerAskStrictlyAboveActive ==
  phase = "maker_unwind_ask_active" => askOffset > 0

\* An active Ask window cannot outlive MaxAskAge: the timeout path forces
\* the taker EXIT instead of holding forever.
MakerAskTimeoutForcesTakerExit ==
  phase = "maker_unwind_ask_active" => askAge < MaxAskAge

\* A FILLED bid that recovered above its band is never blocked from the
\* `[oor-above-profit-lock]` 100%-quote win (it cannot remain in-band above).
FilledBidNeverBlockedFromOorAboveLock ==
  (phase = "fill_in_range" /\ everFilled) => zone /= "above"

====
