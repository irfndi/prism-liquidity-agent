---- MODULE VersionPolicy ----
\* Formal model of the signed version policy enter-only halt
\* (`engine/version-policy.ts` evaluateVersionPolicy /
\* versionPolicyBlocksAction, `engine/update-check.ts` force-update halt,
\* shared ENTER-tail enforcement in `engine/cycle/live-decision-risk.ts` and
\* `engine/cycle/idle-redeploy.ts`).
\*
\* The policy decision is a pure function of the observed state, so the model
\* enumerates every state × action pair — an exhaustive proof over the
\* decision table, not a sampled test. The invariants encode:
\*
\*   1. NoNonEnterActionBlocked     EXIT / REBALANCE / HOLD / SETTLEMENT /
\*                                  CLAIM / RECONCILE / CLOSE are NEVER blocked,
\*                                  for every version/policy state.
\*   2. EnterHaltedWhenDated       When the policy is enabled, not overridden,
\*                                  valid, fresh, verified, past grace and the
\*                                  current version is below minSupported, an
\*                                  ENTER is halted.
\*   3. FailOpenNeverBlocksEnter    Every fail-open state (disabled, override,
\*                                  invalid schema/signature, stale cache,
\*                                  unverified, in grace, version >= minSupported,
\*                                  fetch failure) NEVER blocks ENTER.
\*
\* Defect constants (each isolates exactly one invariant):
\*   ExitBlockBug     -> policy also blocks EXIT
\*                       (NoNonEnterActionBlocked)
\*   FailClosedBug    -> fetch/signature/staleness failure blocks ENTER
\*                       (FailOpenNeverBlocksEnter)
\*
\* Run:
\*   bunx everystate -config VersionPolicyFixed.cfg VersionPolicy.tla
\*   bunx everystate -config VersionPolicyExitBlockBuggy.cfg VersionPolicy.tla
\*   bunx everystate -config VersionPolicyFailClosedBuggy.cfg VersionPolicy.tla

EXTENDS Naturals, TLC

CONSTANTS
  ExitBlockBug,    \* defect: blocks EXIT too
  FailClosedBug    \* defect: failure states (~valid \/ ~fresh \/ ~verified) block ENTER

VARIABLES
  enabled,         \* VERSION_POLICY_ENABLED
  override,        \* VERSION_POLICY_OVERRIDE (air-gapped operator override)
  valid,           \* valid JSON/schema + valid Ed25519 signature (and not fetch-failed)
  fresh,           \* cache age within VERSION_POLICY_CACHE_MAX_AGE_MS
  verified,        \* trusted by embedded key (or explicit requireSignature=false)
  inGrace,         \* now < grace deadline
  versionBelow,    \* currentVersion < minSupported
  action,          \* decision action
  blocked          \* versionPolicyBlocksAction(action, evaluation)

vars == <<enabled, override, valid, fresh, verified, inGrace, versionBelow,
          action, blocked>>

NonEnterActions ==
  {"EXIT", "REBALANCE", "HOLD", "SETTLEMENT", "CLAIM", "RECONCILE", "CLOSE"}

AllActions == {"ENTER"} \cup NonEnterActions

\* A verified, valid, fresh, unoverridden, non-grace, dated policy halts ENTER.
PolicyHalts ==
  enabled /\ ~override /\ valid /\ fresh /\ verified /\ ~inGrace /\ versionBelow

\* Fetch/schema/signature/staleness failures are fail-open states.
FailureState == ~valid \/ ~fresh \/ ~verified

\* Only ENTER can be blocked in the fixed model. Negative controls inject the
\* two regressions this spec exists to catch.
BlocksAction(act) ==
  IF act = "ENTER"
  THEN PolicyHalts \/ (FailClosedBug /\ FailureState)
  ELSE ExitBlockBug /\ act = "EXIT"

Init ==
  /\ enabled \in BOOLEAN
  /\ override \in BOOLEAN
  /\ valid \in BOOLEAN
  /\ fresh \in BOOLEAN
  /\ verified \in BOOLEAN
  /\ inGrace \in BOOLEAN
  /\ versionBelow \in BOOLEAN
  /\ action \in AllActions
  /\ blocked = BlocksAction(action)

\* Re-evaluate the pure decision for the same observation. Every initial state
\* is exhaustively explored by the checker; no transitions mutate the inputs.
Next ==
  /\ blocked' = BlocksAction(action)
  /\ UNCHANGED <<enabled, override, valid, fresh, verified, inGrace,
                 versionBelow, action>>

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ enabled \in BOOLEAN
  /\ override \in BOOLEAN
  /\ valid \in BOOLEAN
  /\ fresh \in BOOLEAN
  /\ verified \in BOOLEAN
  /\ inGrace \in BOOLEAN
  /\ versionBelow \in BOOLEAN
  /\ action \in AllActions
  /\ blocked \in BOOLEAN

\* 1. No non-ENTER action (EXIT, settlement, claim, reconcile, rebalance,
\*    hold, close) is ever blocked in any policy state.
NoNonEnterActionBlocked == action \in NonEnterActions => ~blocked

\* 2. A dated, verified, fresh policy halts new ENTERs once past grace.
EnterHaltedWhenDated == (PolicyHalts /\ action = "ENTER") => blocked

\* 3. Fail-open: every non-halting state (disabled, override, fetch/schema/
\*    signature/staleness failure, in grace, version >= minSupported) leaves
\*    ENTER unblocked.
FailOpenNeverBlocksEnter == (action = "ENTER" /\ ~PolicyHalts) => ~blocked

====
