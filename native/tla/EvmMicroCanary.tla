---- MODULE EvmMicroCanary ----
\* Formal model of the Base/BSC EVM live micro-canary safety contract
\* (Wave 9A): the smallest live canary entry the engine may submit to an EVM
\* CLMM venue, and the gates that must surround it.
\*
\* The canary lifecycle is multi-step and adversarial:
\*
\*   1. Approval. The canary spends an ERC-20 allowance, so it must first be
\*      approved. BSC USDT (and other non-standard ERC-20s) forbid changing a
\*      non-zero allowance to another non-zero value in one transaction, so a
\*      partial allowance must be reset to zero before an exact allowance is
\*      set: "partial" -> "none" -> "exact". A fresh zero allowance may be
\*      approved exactly in one step: "none" -> "exact". The approve
\*      transaction is itself preflighted, and approve preflights are only
\*      available while the allowance is not exact, so a passed approve
\*      simulation can never stand in for the entry's own eth_call.
\*   2. Preflight. Every submitted transaction is simulated with eth_call
\*      first. A failed simulation submits nothing and consumes no nonce; the
\*      next submission must still use the chain's next expected nonce.
\*   3. Entry. The canary entry is admitted only when the verified chain id
\*      matches (`chainOk`), the live switch is on (`liveEnabled`), gas is not
\*      spiking (`~gasHigh`), the size is within `MaxSizeUsd`, the slot book
\*      has room under `MaxOpenPositions`, the allowance is exact, and the
\*      preflight passed.
\*   4. Config toggles mid-flight. `liveEnabled`, `gasHigh` and `chainOk` may
\*      flip while a position is open. Capability to CLOSE must never depend
\*      on those entry-side switches.
\*   5. EXIT. A close is always submitted while a position is open and the
\*      chain is reachable, regardless of `liveEnabled = FALSE`,
\*      `gasHigh = TRUE`, or a full slot book. EXIT is capital protection and
\*      outranks every entry gate.
\*
\* Defect constants (each isolates exactly one invariant):
\*   BugSizeCap            -> SubmitEnter admits a size above MaxSizeUsd
\*                            (SizeCapRespected).
\*   BugSlotCap            -> SubmitEnter ignores MaxOpenPositions and opens a
\*                            second slot (SlotCapRespected).
\*   BugUnlimitedApprove   -> SubmitApprove may write MaxUint256
\*                            (NoUnlimitedApprove).
\*   BugSkipPreflight      -> SubmitEnter submits with no passed eth_call
\*                            (PreflightBeforeSubmit).
\*   BugNonceGap           -> a FAILED PreflightEnter consumes the nonce, so
\*                            the next submission skips a nonce
\*                            (NonceStrictlySequential).
\*   BugExitBlocked        -> SubmitExit refuses while the live switch is off
\*                            or gas is high (ExitNeverBlocked).
\*
\* State-space bounds: `MaxSteps` actions are explored (9 here, which is the
\* shortest path that reaches a full ENTER -> EXIT -> re-ENTER cycle:
\* approve, submit approve, preflight enter, submit enter, exit, approve,
\* submit approve, preflight enter, submit enter). `openPositions` is bounded
\* at 2 so the slot-cap defect can reach exactly one over-cap slot, and the
\* canary sizes are the fixed set {10, 20, 30} so the size-cap defect can
\* reach exactly one over-cap ticket. There are no write-only audit ghosts:
\* only the two violation ghosts an invariant reads are modeled.
\*
\* Run:
\*   bunx everystate -config EvmMicroCanaryFixed.cfg EvmMicroCanary.tla
\*   bunx everystate -config EvmMicroCanarySizeCapBuggy.cfg EvmMicroCanary.tla
\*   bunx everystate -config EvmMicroCanarySlotCapBuggy.cfg EvmMicroCanary.tla
\*   bunx everystate -config EvmMicroCanaryUnlimitedApproveBuggy.cfg EvmMicroCanary.tla
\*   bunx everystate -config EvmMicroCanarySkipPreflightBuggy.cfg EvmMicroCanary.tla
\*   bunx everystate -config EvmMicroCanaryNonceGapBuggy.cfg EvmMicroCanary.tla
\*   bunx everystate -config EvmMicroCanaryExitBlockedBuggy.cfg EvmMicroCanary.tla

EXTENDS Naturals, TLC

CONSTANTS
  MaxSteps,             \* bounded actions (state-space bound)
  MaxSizeUsd,           \* per-canary ticket cap (USD)
  MaxOpenPositions,     \* concurrent canary slot cap
  BugSizeCap,           \* defect: enter size cap bypassed
  BugSlotCap,           \* defect: open-position slot cap bypassed
  BugUnlimitedApprove,  \* defect: MaxUint256 approval allowed
  BugSkipPreflight,     \* defect: enter submits without eth_call
  BugNonceGap,          \* defect: failed preflight consumes the nonce
  BugExitBlocked        \* defect: entry-side switches block the close

ApproveTargets == {"partial", "none", "exact", "unlimited"}
SizesUsd == {10, 20, 30}
ConfigToggles == {"live", "gas", "chain"}

VARIABLES
  steps,                 \* bounded action counter
  openPositions,         \* open canary positions (0..2)
  liveEnabled,           \* live execution switch
  gasHigh,               \* gas-spike entry guard
  chainOk,               \* verified chain id matches Base/BSC target
  allowance,             \* current ERC-20 allowance shape
  preflightPassed,       \* eth_call passed for the pending transaction
  lastSubmittedNonce,    \* nonce used by the last submitted transaction
  nextNonce,             \* nonce the next transaction will use
  lastEnteredSizeUsd,    \* size of the last admitted canary entry
  lastTxHadPreflight,    \* the last submitted transaction was preflighted
  nonceGapObserved,      \* ghost: a submitted nonce was not the expected next
  exitBlockedObserved    \* ghost: a close was refused by an entry-side gate

vars == <<steps, openPositions, liveEnabled, gasHigh, chainOk, allowance,
          preflightPassed, lastSubmittedNonce, nextNonce, lastEnteredSizeUsd,
          lastTxHadPreflight, nonceGapObserved, exitBlockedObserved>>

\* The nonce the next transaction MUST use to stay strictly sequential with
\* the last submitted one. 0 = no transaction has been submitted yet.
ExpectedNextNonce ==
  IF lastSubmittedNonce = 0 THEN 1 ELSE lastSubmittedNonce + 1

Init ==
  /\ steps = 0
  /\ openPositions = 0
  /\ liveEnabled = TRUE
  /\ gasHigh = FALSE
  /\ chainOk = TRUE
  /\ allowance = "none"
  /\ preflightPassed = FALSE
  /\ lastSubmittedNonce = 0
  /\ nextNonce = 1
  /\ lastEnteredSizeUsd = 0
  /\ lastTxHadPreflight = TRUE     \* vacuously true before the first submit
  /\ nonceGapObserved = FALSE
  /\ exitBlockedObserved = FALSE

\* eth_call simulation for the pending approve transaction. A failed
\* simulation submits nothing; it leaves the nonce cursor untouched. Only
\* available while the allowance is not exact, so it cannot preflight the
\* canary entry.
PreflightApprove(result) ==
  /\ steps < MaxSteps
  /\ result \in {TRUE, FALSE}
  /\ chainOk
  /\ allowance /= "exact"
  /\ preflightPassed' = result
  /\ steps' = steps + 1
  /\ UNCHANGED <<openPositions, liveEnabled, gasHigh, chainOk, allowance,
                 lastSubmittedNonce, nextNonce, lastEnteredSizeUsd,
                 lastTxHadPreflight, nonceGapObserved, exitBlockedObserved>>

\* Submit one ERC-20 approve transaction.
\*   partial -> none          reset a non-zero allowance (BSC USDT rule)
\*   none    -> partial       set a partial (non-exact) allowance
\*   none    -> exact         set the exact canary allowance
\*   none    -> unlimited     only under BugUnlimitedApprove (MaxUint256)
\* Only a zero allowance may become non-zero in one transaction; a non-zero
\* allowance must go to zero first. The approve submits only on the verified
\* chain and only after a passed preflight, and it consumes one nonce.
SubmitApprove(target) ==
  /\ steps < MaxSteps
  /\ target \in ApproveTargets
  /\ (target /= "unlimited") \/ BugUnlimitedApprove
  /\ chainOk
  /\ preflightPassed
  /\ \/ (target = "partial" /\ allowance = "none")
     \/ (target = "none" /\ allowance \in {"partial", "unlimited"})
     \/ (target = "exact" /\ allowance = "none")
     \/ (target = "unlimited" /\ allowance = "none")
  /\ allowance' = target
  /\ preflightPassed' = FALSE
  /\ lastTxHadPreflight' = preflightPassed
  /\ lastSubmittedNonce' = nextNonce
  /\ nextNonce' = nextNonce + 1
  /\ nonceGapObserved' = (nonceGapObserved \/ (nextNonce /= ExpectedNextNonce))
  /\ steps' = steps + 1
  /\ UNCHANGED <<openPositions, liveEnabled, gasHigh, chainOk,
                 lastEnteredSizeUsd, exitBlockedObserved>>

\* eth_call simulation for the pending canary entry. A failed simulation
\* submits nothing and must not advance the nonce: the fixed build keeps the
\* cursor, BugNonceGap consumes it and leaves a gap for the next submit.
PreflightEnter(result) ==
  /\ steps < MaxSteps
  /\ result \in {TRUE, FALSE}
  /\ chainOk
  /\ allowance = "exact"
  /\ openPositions < 2
  /\ (BugSlotCap \/ openPositions < MaxOpenPositions)
  /\ preflightPassed' = result
  /\ nextNonce' = IF (~result /\ BugNonceGap) THEN nextNonce + 1 ELSE nextNonce
  /\ steps' = steps + 1
  /\ UNCHANGED <<openPositions, liveEnabled, gasHigh, chainOk, allowance,
                 lastSubmittedNonce, lastEnteredSizeUsd, lastTxHadPreflight,
                 nonceGapObserved, exitBlockedObserved>>

\* Submit one canary entry. Every entry-side gate must hold: verified chain,
\* live switch on, no gas spike, size within the ticket cap, a free slot, an
\* exact allowance and a passed preflight. The entry consumes the exact
\* allowance (ERC-20 allowance is spent), consumes the preflight, records the
\* size, and consumes one nonce. The defects bypass exactly one gate each and
\* leave the ghost an invariant reads.
SubmitEnter(sizeUsd) ==
  /\ steps < MaxSteps
  /\ sizeUsd \in SizesUsd
  /\ chainOk
  /\ liveEnabled
  /\ ~gasHigh
  /\ (BugSizeCap \/ sizeUsd <= MaxSizeUsd)
  /\ openPositions < 2
  /\ (BugSlotCap \/ openPositions < MaxOpenPositions)
  /\ allowance = "exact"
  /\ (BugSkipPreflight \/ preflightPassed)
  /\ lastEnteredSizeUsd' = sizeUsd
  /\ lastTxHadPreflight' = preflightPassed
  /\ openPositions' = openPositions + 1
  /\ allowance' = "none"
  /\ preflightPassed' = FALSE
  /\ lastSubmittedNonce' = nextNonce
  /\ nextNonce' = nextNonce + 1
  /\ nonceGapObserved' = (nonceGapObserved \/ (nextNonce /= ExpectedNextNonce))
  /\ steps' = steps + 1
  /\ UNCHANGED <<liveEnabled, gasHigh, chainOk, exitBlockedObserved>>

\* Mid-flight configuration flips. These model the operator/config surface:
\* the live switch can be turned off, a gas spike can start, and the RPC can
\* start answering for the wrong chain id, at any point in the lifecycle.
ToggleConfig(which) ==
  /\ steps < MaxSteps
  /\ which \in ConfigToggles
  /\ liveEnabled' = IF which = "live" THEN ~liveEnabled ELSE liveEnabled
  /\ gasHigh' = IF which = "gas" THEN ~gasHigh ELSE gasHigh
  /\ chainOk' = IF which = "chain" THEN ~chainOk ELSE chainOk
  /\ preflightPassed' = IF which = "chain" THEN FALSE ELSE preflightPassed
  /\ steps' = steps + 1
  /\ UNCHANGED <<openPositions, allowance,
                 lastSubmittedNonce, nextNonce, lastEnteredSizeUsd,
                 lastTxHadPreflight, nonceGapObserved, exitBlockedObserved>>

\* Submit a close for one open canary position. EXIT is sovereign: while a
\* position is open and the verified chain is reachable it is submitted no
\* matter what the entry-side switches say (live disabled, gas spike, full
\* slot book). The close's own eth_call is modeled as passing whenever the
\* chain is reachable: this model proves the gate order (entry-side switches
\* can never refuse a close), not exit-simulation failure.
\* BugExitBlocked refuses on `~liveEnabled \/ gasHigh` and records the
\* refusal; a refused close submits nothing and consumes no nonce.
SubmitExit ==
  LET blocked == BugExitBlocked /\ (~liveEnabled \/ gasHigh)
  IN /\ steps < MaxSteps
     /\ chainOk
     /\ openPositions > 0
     /\ openPositions' = IF blocked THEN openPositions ELSE openPositions - 1
     /\ exitBlockedObserved' = (exitBlockedObserved \/ blocked)
     /\ lastTxHadPreflight' = IF blocked THEN lastTxHadPreflight ELSE TRUE
     /\ preflightPassed' = IF blocked THEN preflightPassed ELSE FALSE
     /\ lastSubmittedNonce' = IF blocked THEN lastSubmittedNonce ELSE nextNonce
     /\ nextNonce' = IF blocked THEN nextNonce ELSE nextNonce + 1
     /\ nonceGapObserved' =
          (nonceGapObserved \/ (~blocked /\ (nextNonce /= ExpectedNextNonce)))
     /\ steps' = steps + 1
     /\ UNCHANGED <<liveEnabled, gasHigh, chainOk, allowance,
                    lastEnteredSizeUsd>>

Stutter == UNCHANGED vars

Next ==
  \/ \E result \in {TRUE, FALSE}: PreflightApprove(result)
  \/ \E target \in ApproveTargets: SubmitApprove(target)
  \/ \E result \in {TRUE, FALSE}: PreflightEnter(result)
  \/ \E sizeUsd \in SizesUsd: SubmitEnter(sizeUsd)
  \/ \E which \in ConfigToggles: ToggleConfig(which)
  \/ SubmitExit
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ steps \in 0..MaxSteps
  /\ openPositions \in 0..2
  /\ liveEnabled \in BOOLEAN
  /\ gasHigh \in BOOLEAN
  /\ chainOk \in BOOLEAN
  /\ allowance \in ApproveTargets
  /\ preflightPassed \in BOOLEAN
  /\ lastSubmittedNonce \in 0..MaxSteps + 2
  /\ nextNonce \in 1..MaxSteps + 2
  /\ lastEnteredSizeUsd \in {0, 10, 20, 30}
  /\ lastTxHadPreflight \in BOOLEAN
  /\ nonceGapObserved \in BOOLEAN
  /\ exitBlockedObserved \in BOOLEAN

\* Every admitted canary entry stays within the configured per-ticket cap.
SizeCapRespected == lastEnteredSizeUsd <= MaxSizeUsd

\* The canary never opens more concurrent positions than the slot cap allows.
SlotCapRespected == openPositions <= MaxOpenPositions

\* A MaxUint256 approval is never written: the canary approves the exact
\* amount it needs (and resets through zero on BSC USDT).
NoUnlimitedApprove == allowance # "unlimited"

\* Every submitted transaction was simulated with eth_call first.
PreflightBeforeSubmit == lastTxHadPreflight

\* Submitted transactions consume nonces strictly in order: no skipped nonce
\* is ever observed (a failed preflight must not consume one).
NonceStrictlySequential == ~nonceGapObserved

\* A close is never refused by the live switch, a gas spike, or the slot book,
\* and remains enabled whenever a position is open on a verified chain with step
\* budget remaining.
ExitNeverBlocked ==
  /\ ~exitBlockedObserved
  /\ ((openPositions > 0 /\ chainOk /\ steps < MaxSteps) => ENABLED SubmitExit)

====
