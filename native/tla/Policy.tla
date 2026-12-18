---- MODULE Policy ----
\* Formal model of the EXIT / HOLD / ROTATE decision, independent of the
\* ledger. The ledger model proves the books are honest; this one proves the
\* POLICY does not throw away a good position or hold a bad one.
\*
\* The decision is a pure function of an observation, so the model enumerates
\* every observation and checks the invariant on the chosen action — an
\* exhaustive proof over the decision table, not a sampled test.
\*
\* The 2026-11 live failure this encodes: `HOLD_BIAS_ENABLED=false` exited an
\* in-range position that was still earning, on a fee/IL dip, paying a round
\* trip to leave a positive-carry trade. That is `RespectCarry = FALSE` below,
\* and `NoEconomicExitOnPositiveCarry` is the invariant it violates.
\*
\* Proposal-mode layer (2026 redesign): queued agent proposals are stored
\* in the DB and, in "supervised" mode only, a human-approved proposal may
\* be applied by the daemon on a later cycle. "autonomous" applies none.
\* The gate below models exactly
\*   shouldHoldForSupervisedApproval(mode, approvedApplied, action)
\*     == mode = "supervised" /\ ~approvedApplied
\*          /\ action \in {"ENTER", "REBALANCE"}
\* over an abstract candidate action, composed on top of the decision
\* above. EXIT is never held, so capital protection stays ahead of this
\* gate in both modes. The pre-redesign modes and synchronous advisor
\* prompts are deleted and are not modeled.
\*
\* Run:
\*   bunx everystate -config PolicyFixed.cfg Policy.tla
\*   bunx everystate -config PolicyBuggy.cfg Policy.tla

EXTENDS Naturals, Integers, TLC

CONSTANTS
  RespectCarry,   \* TRUE = never exit economically while carry >= 0
  RotationMult    \* challenger must beat incumbent by this multiple to rotate

VARIABLES
  carry,          \* net carry in cents/day: negative = the position bleeds
  inRange,
  matured,        \* the economic-exit maturity gate (break-even hold) passed
  safety,         \* a capital-protection trigger is set (trailing stop, IL, TVL)
  challengerNet,  \* best alternative's NET rate, cents/day
  incumbentNet,   \* this position's NET rate, cents/day
  decision,       \* "hold" | "economic-exit" | "safety-exit" | "rotate"
  proposalMode,   \* "autonomous" | "supervised"
  candidateAction, \* "ENTER" | "REBALANCE" | "EXIT" | "HOLD", post-validation
  approvedApplied, \* a human-approved queued proposal was applied this cycle
  heldForApproval, \* the supervised gate held the candidate action
  finalAction     \* candidateAction, or "HOLD" when heldForApproval

vars == <<carry, inRange, matured, safety, challengerNet, incumbentNet, decision,
          proposalMode, candidateAction, approvedApplied, heldForApproval, finalAction>>

\* Capital protection is never gated on economics.
SafetyExit == safety

\* An economic exit needs the position to have had time to pay for its round
\* trip. With RespectCarry it ALSO needs negative carry: a positive-carry
\* position is left alone to keep harvesting.
EconomicExitAllowed ==
  IF RespectCarry
  THEN matured /\ carry < 0
  ELSE matured

\* Rotation is only allowed OUT of a non-earning position, and only into
\* something materially better (a forecast never beats a real incumbent).
RotateAllowed ==
  ~SafetyExit /\ carry <= 0 /\ challengerNet > incumbentNet * RotationMult

Choose ==
  IF SafetyExit THEN "safety-exit"
  ELSE IF EconomicExitAllowed THEN "economic-exit"
  ELSE IF RotateAllowed THEN "rotate"
  ELSE "hold"

\* True exactly when the supervised gate holds the candidate pending human
\* approval of a queued proposal. Mirrors `shouldHoldForSupervisedApproval`
\* in engine/program.ts: ENTER and REBALANCE deploy or reshape capital, so
\* they need approval; EXIT and HOLD are never held.
ShouldHoldForSupervisedApproval ==
  /\ proposalMode = "supervised"
  /\ ~approvedApplied
  /\ candidateAction \in {"ENTER", "REBALANCE"}

\* The gate can only pass the candidate through or hold it to HOLD. It
\* never manufactures an ENTER and never downgrades an EXIT — preserving
\* the proposal-validation bans (no non-ENTER -> ENTER promotion, no
\* safety-EXIT downgrade) at this layer.
ApplySupervisedGate ==
  IF ShouldHoldForSupervisedApproval THEN "HOLD" ELSE candidateAction

Init ==
  /\ carry \in -5..5
  /\ inRange \in BOOLEAN
  /\ matured \in BOOLEAN
  /\ safety \in BOOLEAN
  /\ challengerNet \in 0..10
  /\ incumbentNet \in 0..10
  /\ decision = Choose
  /\ proposalMode \in {"autonomous", "supervised"}
  /\ candidateAction \in {"ENTER", "REBALANCE", "EXIT", "HOLD"}
  /\ approvedApplied \in BOOLEAN
  \* Autonomous mode stores queued proposals but never applies them.
  /\ proposalMode = "autonomous" => ~approvedApplied
  /\ heldForApproval = ShouldHoldForSupervisedApproval
  /\ finalAction = ApplySupervisedGate

\* Single-shot decision: every observation is explored from Init, and Next
\* only applies the policy. (A stutter keeps everystate from reporting a deadlock.)
Next ==
  /\ decision' = Choose
  /\ heldForApproval' = ShouldHoldForSupervisedApproval
  /\ finalAction' = ApplySupervisedGate
  /\ UNCHANGED <<carry, inRange, matured, safety, challengerNet, incumbentNet,
                  proposalMode, candidateAction, approvedApplied>>

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ carry \in Int
  /\ decision \in {"hold", "economic-exit", "safety-exit", "rotate"}
  /\ proposalMode \in {"autonomous", "supervised"}
  /\ candidateAction \in {"ENTER", "REBALANCE", "EXIT", "HOLD"}
  /\ finalAction \in {"ENTER", "REBALANCE", "EXIT", "HOLD"}
  /\ approvedApplied \in BOOLEAN
  /\ heldForApproval \in BOOLEAN

\* 1. Capital protection always wins.
SafetyPrecedence == safety => decision = "safety-exit"

\* 2. Never pay a round trip to leave a position that is still earning.
\*    (The 2026-11 hold-bias defect.)
NoEconomicExitOnPositiveCarry == decision = "economic-exit" => carry < 0

\* 3. An economic exit may not fire before the position has covered its
\*    round trip (dynamic maturity).
EconomicExitNeedsMaturity == decision = "economic-exit" => matured

\* 4. Rotation never abandons a positive-carry position for a forecast.
NeverRotateOutOfPositiveCarry == decision = "rotate" => carry <= 0

\* 5. Rotation needs a material edge, not a marginal one.
RotationOnlyIfMateriallyBetter ==
  decision = "rotate" => challengerNet > incumbentNet * RotationMult

\* 6. Supervised mode holds capital-deploying actions (ENTER / REBALANCE)
\*    until a human-approved queued proposal has been applied.
SupervisedHoldsWithoutApproval ==
  /\ proposalMode = "supervised"
  /\ ~approvedApplied
  /\ candidateAction \in {"ENTER", "REBALANCE"}
  => heldForApproval /\ finalAction = "HOLD"

\* 7. EXIT is always free: the supervised gate never holds (and never
\*    downgrades) an EXIT, in either mode, approved or not. Deterministic
\*    capital-protection exits are never delayed pending approval.
ExitNeverHeldForSupervisedApproval ==
  candidateAction = "EXIT" => ~heldForApproval /\ finalAction = "EXIT"

\* 8. Autonomous mode never applies a queued proposal: nothing is marked
\*    applied, nothing is held, and the candidate action proceeds exactly
\*    as the deterministic chain produced it (including ENTER).
AutonomousNeverAppliesProposals ==
  proposalMode = "autonomous"
    => ~approvedApplied /\ ~heldForApproval /\ finalAction = candidateAction

\* 9. The gate never promotes a non-ENTER candidate to ENTER: a final
\*    ENTER is always a candidate ENTER that passed through (held actions
\*    become HOLD, everything else is unchanged).
NoNonEnterPromotion ==
  finalAction = "ENTER" => candidateAction = "ENTER"

\* 10. An applied approved proposal releases the supervised hold: the
\*     candidate proceeds (downstream validation and risk gates are
\*     outside this model's scope and unchanged).
ApprovedProposalReleasesHold ==
  /\ proposalMode = "supervised"
  /\ approvedApplied
  => ~heldForApproval /\ finalAction = candidateAction

====
