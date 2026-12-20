---- MODULE JupiterSwapV2 ----
\* Formal model of the Jupiter Swap V2 quote → verify → compare →
\* execute/fallback state machine:
\*   engine/jupiter-v2-verify.ts      verifyJupiterV2Transaction
\*     (`inspectComputeBudget` v1/v0 fee caps, signer/program/recipient
\*      structural checks, JupiterZ RFQ last-look byte immutability)
\*   engine/jupiter-v2-route.ts       compareV2AgainstV1Route /
\*     resolveJupiterV2ModeRoute (fail-closed unknown fee/expired/unverified
\*     fallback, shadow observe-only, net-output improvement gate)
\*   engine/jupiter-v2.ts             runJupiterV2ShadowComparison
\*
\* Safety invariants:
\*   1. NoSubmitInOffOrShadow            off/shadow never submit V2 execution.
\*   2. SubmittedOnlyWithValidFeeCap     v1 config fee cap + no ComputeBudget
\*                                       instruction in v1 (M1 bypass guard),
\*                                       or legacy/v0 compute-budget fee cap.
\*   3. SubmittedOnlyWhenLocallyVerified signer + program allowlist + recipient
\*                                       structural checks must pass.
\*   4. SubmittedOnlyUnmutatedRfq        mutated RFQ bytes never submit.
\*   5. SubmittedOnlyFreshVerifiedQuote  available/known-fee/unexpired/improving
\*                                       quote only.
\*   6. FallbackOutcomeConsistent        terminal outcomes mutually exclusive;
\*                                       rejected state never carries an
\*                                       executed submission.
\*   7. FallbackOnRejectOrOutage         (liveness) rejected or outage states
\*                                       eventually fall back to v1 execution.
\*
\* Defect constants (each isolates exactly one invariant):
\*   FeeCapBypassBug = TRUE   skips the V1 ComputeBudget instruction rejection
\*                            (the M1 priority-fee bypass caught in PR #539
\*                            review) -> violates SubmittedOnlyWithValidFeeCap.
\*   RfqMutatedBug = TRUE     treats mutated RFQ message bytes as verified ->
\*                            violates SubmittedOnlyUnmutatedRfq.
\*
\* Run:
\*   bunx everystate -config JupiterSwapV2Fixed.cfg JupiterSwapV2.tla
\*   bunx everystate -config JupiterSwapV2FeeCapBypassBuggy.cfg JupiterSwapV2.tla
\*   bunx everystate -config JupiterSwapV2RfqMutatedBuggy.cfg JupiterSwapV2.tla

EXTENDS Naturals, TLC

CONSTANTS
  MaxSteps,           \* bounded state-machine steps
  FeeCapBypassBug,    \* defect: skips v1 ComputeBudget instruction rejection
  RfqMutatedBug       \* defect: accepts mutated RFQ message bytes

Modes == {"off", "shadow", "canary", "live"}
Phases == {"observe", "verified", "rejected", "submitted", "fallback-v1"}

VARIABLES
  mode,               \* configured JUPITER_SWAP_V2_MODE
  quoteAvailable,     \* /order quote present (false = network outage)
  feeKnown,           \* quote feeBps known (not null/missing)
  quoteExpired,       \* quote expired or expireAt invalid
  isV1,               \* message version 1 (config priorityFee) vs legacy/v0
  configFeeOk,        \* v1 transactionConfig fee cap check passes
  legacyFeeCapOk,     \* v0 compute-budget instruction fee cap passes
  computeBudgetInstr, \* v1 message contains a ComputeBudget instruction
  signerOk,           \* expected sole signer/fee payer check
  programsOk,         \* program allowlist check (static + lookup resolved)
  recipientOk,        \* recipient/output-destination check
  rfqMutated,         \* RFQ message bytes differ from original /order bytes
  improvesV1,         \* verified V2 net expected output beats v1
  phase,              \* state-machine phase
  verified,           \* local verifier result captured at Verify
  submitted,          \* ghost: live V2 execution was submitted
  fallback,           \* ghost: fallback to v1 path was taken
  steps               \* bounded step counter

vars == <<mode, quoteAvailable, feeKnown, quoteExpired, isV1, configFeeOk,
          legacyFeeCapOk, computeBudgetInstr, signerOk, programsOk,
          recipientOk, rfqMutated, improvesV1, phase, verified, submitted,
          fallback, steps>>

\* Canonical intended fee-cap predicate (unaffected by defect flags; the
\* safety invariant compares against this, never the possibly-buggy check).
CanonicalFeeCapOk ==
  IF isV1
  THEN configFeeOk /\ ~computeBudgetInstr
  ELSE legacyFeeCapOk

\* Verifier fee-cap check. Fixed build matches CanonicalFeeCapOk; the negative
\* control skips the v1 ComputeBudget instruction rejection.
FeeCapCheck ==
  IF isV1
  THEN configFeeOk /\ (FeeCapBypassBug \/ ~computeBudgetInstr)
  ELSE legacyFeeCapOk

SignedAndLocalOk == signerOk /\ programsOk /\ recipientOk

\* RFQ last-look immutability. Fixed build rejects any byte mutation; the
\* negative control skips the mutation check.
RfqCheckOk == RfqMutatedBug \/ ~rfqMutated

VerificationOk == FeeCapCheck /\ SignedAndLocalOk /\ RfqCheckOk

QuoteUsable == quoteAvailable /\ feeKnown /\ ~quoteExpired

\* Live execution requires an enabled execution mode (canary/live), usable
\* quote, verified improvement over v1, and local verification success.
WouldSubmit ==
  /\ mode \in {"canary", "live"}
  /\ QuoteUsable
  /\ improvesV1
  /\ verified

Init ==
  /\ mode \in Modes
  /\ quoteAvailable \in BOOLEAN
  /\ feeKnown \in BOOLEAN
  /\ quoteExpired \in BOOLEAN
  /\ isV1 \in BOOLEAN
  /\ configFeeOk \in BOOLEAN
  /\ legacyFeeCapOk \in BOOLEAN
  /\ computeBudgetInstr \in BOOLEAN
  /\ signerOk \in BOOLEAN
  /\ programsOk \in BOOLEAN
  /\ recipientOk \in BOOLEAN
  /\ rfqMutated \in BOOLEAN
  /\ improvesV1 \in BOOLEAN
  /\ phase = "observe"
  /\ verified = FALSE
  /\ submitted = FALSE
  /\ fallback = FALSE
  /\ steps = 0

\* Stage 1 — quote → local verify. A present quote is verified locally; the
\* result gates whether the comparison stage can execute V2.
Verify ==
  /\ phase = "observe"
  /\ quoteAvailable
  /\ steps < MaxSteps
  /\ verified' = VerificationOk
  /\ phase' = IF VerificationOk THEN "verified" ELSE "rejected"
  /\ steps' = steps + 1
  /\ UNCHANGED <<mode, quoteAvailable, feeKnown, quoteExpired, isV1,
                 configFeeOk, legacyFeeCapOk, computeBudgetInstr, signerOk,
                 programsOk, recipientOk, rfqMutated, improvesV1, submitted,
                 fallback>>

\* Quote outage: no V2 quote, v1 path runs (fallback outcome).
OutageFallback ==
  /\ phase = "observe"
  /\ ~quoteAvailable
  /\ steps < MaxSteps
  /\ phase' = "fallback-v1"
  /\ fallback' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<mode, quoteAvailable, feeKnown, quoteExpired, isV1,
                 configFeeOk, legacyFeeCapOk, computeBudgetInstr, signerOk,
                 programsOk, recipientOk, rfqMutated, improvesV1, verified,
                 submitted>>

\* Stage 2a — local verification failed: fail closed to fallback-v1.
RejectFallback ==
  /\ phase = "rejected"
  /\ steps < MaxSteps
  /\ phase' = "fallback-v1"
  /\ fallback' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<mode, quoteAvailable, feeKnown, quoteExpired, isV1,
                 configFeeOk, legacyFeeCapOk, computeBudgetInstr, signerOk,
                 programsOk, recipientOk, rfqMutated, improvesV1, verified,
                 submitted>>

\* Stage 2b — verified quote wins comparison and mode executes: submit V2.
SubmitV2 ==
  /\ phase = "verified"
  /\ WouldSubmit
  /\ steps < MaxSteps
  /\ phase' = "submitted"
  /\ submitted' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<mode, quoteAvailable, feeKnown, quoteExpired, isV1,
                 configFeeOk, legacyFeeCapOk, computeBudgetInstr, signerOk,
                 programsOk, recipientOk, rfqMutated, improvesV1, verified,
                 fallback>>

\* Stage 2c — verified but not a submission (shadow/off mode, unknown fee,
\* expired quote, or non-improving): fall back to v1 execution.
WithholdFallback ==
  /\ phase = "verified"
  /\ ~WouldSubmit
  /\ steps < MaxSteps
  /\ phase' = "fallback-v1"
  /\ fallback' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<mode, quoteAvailable, feeKnown, quoteExpired, isV1,
                 configFeeOk, legacyFeeCapOk, computeBudgetInstr, signerOk,
                 programsOk, recipientOk, rfqMutated, improvesV1, verified,
                 submitted>>

StayTerminal ==
  /\ phase \in {"submitted", "fallback-v1"}
  /\ UNCHANGED vars

Next == Verify \/ OutageFallback \/ RejectFallback \/ SubmitV2
        \/ WithholdFallback \/ StayTerminal

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeInvariant ==
  /\ mode \in Modes
  /\ \A b \in {quoteAvailable, feeKnown, quoteExpired, isV1, configFeeOk,
               legacyFeeCapOk, computeBudgetInstr, signerOk, programsOk,
               recipientOk, rfqMutated, improvesV1, verified, submitted,
               fallback} : b \in BOOLEAN
  /\ phase \in Phases
  /\ steps \in 0..MaxSteps

\* 1. Off and shadow modes never submit live V2 execution.
NoSubmitInOffOrShadow ==
  submitted => mode \in {"canary", "live"}

\* 2. Submitted V2 execution always satisfies the canonical fee cap: v1
\*    transactionConfig cap AND no ComputeBudget instruction in a v1 message
\*    (M1 bypass guard), or the legacy/v0 compute-budget fee cap.
SubmittedOnlyWithValidFeeCap ==
  submitted => CanonicalFeeCapOk

\* 3. Submitted V2 execution always passed signer/program/recipient checks.
SubmittedOnlyWhenLocallyVerified ==
  submitted => SignedAndLocalOk

\* 4. Mutated RFQ message bytes never submit.
SubmittedOnlyUnmutatedRfq ==
  submitted => ~rfqMutated

\* 5. Only available, fee-known, unexpired, improving, locally verified
\*    quotes can submit.
SubmittedOnlyFreshVerifiedQuote ==
  submitted =>
    (quoteAvailable /\ feeKnown /\ ~quoteExpired /\ improvesV1 /\ verified)

\* 6. Terminal outcomes are exclusive and a rejected verification never
\*    carries a submission.
FallbackOutcomeConsistent ==
  /\ (phase = "submitted") => (submitted /\ ~fallback)
  /\ (phase = "fallback-v1") => (fallback /\ ~submitted)
  /\ (phase = "rejected") => (~verified /\ ~submitted /\ ~fallback)

\* 7. Rejection or quote outage always reaches the v1 fallback path
\*    (weak fairness of Next forces the enabled fallback transition).
FallbackOnRejectOrOutage ==
  ((phase = "rejected") \/ (phase = "observe" /\ ~quoteAvailable))
    ~> (phase = "fallback-v1")

====
