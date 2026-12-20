---- MODULE Resilience ----
\* Formal model of the RPC resilience POLICY in `engine/adapter-retry.ts` and
\* its wiring in `engine/adapter/live/context.ts` (`rpcCall` /
\* `sendRawTransaction`): bounded retry, a per-leg circuit breaker, and
\* per-leg parking via `RateLimitCooldown`.
\*
\* The runtime classifies an error on three axes, and the sets are NOT the
\* same (`adapter-retry.ts`):
\*
\*   - RETRY (`isRetriableError`): HTTP 429 / JSON-RPC -32005, rate-limit
\*     phrasing ("429", "rate limit", "too many requests"), and RPC timeouts
\*     ("rpc request timeout", incl. the 15s `withRpcTimeout` in context.ts).
\*     Kinds: "rate-limit", "timeout".
\*   - STRIKE (`isCircuitBreakerFailure`, wired as the breaker predicate in
\*     context.ts for both reads and sends):
\*         isRpcNetworkError /\ ~isEndpointCapabilityError
\*                           /\ ~isAuthOrQuotaError
\*     `isRpcNetworkError` alone covers rate limits, HTTP 4xx/5xx, transport
\*     failures, auth/quota (401/402/403) and capability (-32601, method /
\*     batch unsupported) rejections. The strike therefore includes
\*     "rate-limit", "timeout" and "endpoint", but EXCLUDES:
\*       - "capability": an unsupported method rotates/quarantines the leg
\*         on its own; striking could open the breaker for a healthy
\*         endpoint and block a different method it still supports.
\*       - "auth-quota": 401/402/403 parks the leg for the long
\*         `AUTH_QUOTA_QUARANTINE_MS` window; it must not strike either.
\*       - "local": a caller-side error (validation, programming defect)
\*         is the caller's fault, not the endpoint's.
\*   - PARK (`RateLimitCooldown.trip` in context.ts): a terminal rate-limit
\*     failure parks the leg for its Retry-After window (fallback 30s) and
\*     a terminal auth/quota failure parks it for the 30-minute quarantine.
\*     Endpoint selection (`endpointSkipped`) skips a cooling leg exactly
\*     like an OPEN breaker leg unless the caller opts into cooling legs
\*     (`allowRateLimitedEndpoints`). A success clears the park. When every
\*     leg is parked/open, selection returns null and the caller fails with
\*     `CircuitBreakerOpenError` without any call being made.
\*
\* Anything else (an argument validation error, a programming defect) must
\* not strike and must not retry. `CircuitBreaker.execute(effect)` called
\* WITHOUT its `isCircuitBreakerFailure` predicate would strike on exactly
\* those classes, opening the breaker on a caller's typo and then rejecting
\* the capital-protecting EXIT. The same wiring mistake restricted to the
\* capability or auth/quota classes opens the breaker for a leg that was
\* already handled by rotation/parking; the negative controls below pin
\* each exclusion separately.
\*
\* The observation is enumerated exhaustively, like Policy.tla: every
\* (breaker, trial, attempt, kind, strikes, parked, allowCooling,
\* otherUsable) input is explored from Init and the invariants constrain
\* the policy's chosen action. everystate therefore checks the whole
\* decision table, not samples of it.
\*
\* Scope notes (honest boundaries of this single-leg table):
\*   - `parked /\ ~allowCooling /\ otherUsable` decides "rotate": the
\*     parked leg is skipped and the call goes to a usable leg. The other
\*     leg's own outcome is a separate observation of this table.
\*   - Batch-capability learning (`supportsBatch = false` after a
\*     JSON-RPC batch rejection in `rpcCall`) and the tx-history pool's
\*     per-logical-call capability exclusion are selection predicates
\*     outside this table; the "capability" kind here still never strikes
\*     and never retries, which is the property those paths rely on.
\*   - `retryEffectWithBackoff`'s total retry-sleep budget (default 30s)
\*     only shrinks the set of `retry` decisions: every emitted retry
\*     still has attempt < MaxRetries, so RetryBounded is preserved.
\*
\* Run:
\*   bunx everystate -config ResilienceFixed.cfg Resilience.tla
\*   bunx everystate -config ResilienceBuggy.cfg Resilience.tla

EXTENDS Naturals, TLC

CONSTANTS
  StrikeLocalErrors,       \* defect: let a caller-side error strike
  StrikeCapabilityErrors,  \* defect: let a capability rejection strike
  StrikeAuthQuotaErrors,   \* defect: let an auth/quota rejection strike
  CallParkedLegs,          \* defect: call a parked leg instead of rotating
  CallWhenAllParked,       \* defect: call despite every leg being parked
  TimeoutNotRetriable,     \* defect: drop timeouts from the retry class
  AuthQuotaDoesNotPark,    \* defect: auth/quota failure leaves leg unparked
  Threshold,               \* consecutive strikes that open the breaker
  MaxRetries               \* retries allowed for one request

VARIABLES
  breaker,   \* "closed" | "open" | "half"
  trial,     \* a HALF_OPEN probe is already in flight
  attempt,   \* retries already spent on this request
  kind,      \* "none" | "rate-limit" | "timeout" | "endpoint" |
             \* | "capability" | "auth-quota" | "local"
  strikes,   \* strikes recorded BEFORE this observation
  parked,    \* this leg is cooling (`RateLimitCooldown.isCooling`)
  allowCooling, \* caller opted into cooling legs (`allowRateLimitedEndpoints`)
  otherUsable,  \* another leg is neither parked, open, nor excluded
  decision,  \* "call" | "retry" | "fail" | "rotate" |
             \* | "reject-open" | "reject-trial" | "reject-parked"
  opens,     \* this observation opens the breaker
  parksLeg   \* this terminal failure parks the leg (RateLimitCooldown.trip)

vars == <<breaker, trial, attempt, kind, strikes, parked, allowCooling,
          otherUsable, decision, opens, parksLeg>>

AllKinds == {"none", "rate-limit", "timeout", "endpoint", "capability",
             "auth-quota", "local"}

\* Retry is the rate-limited / timed-out class only (`isRetriableError`).
Retriable ==
  kind = "rate-limit" \/ (kind = "timeout" /\ ~TimeoutNotRetriable)

\* A strike is a transient endpoint failure (`isCircuitBreakerFailure`):
\* rate limits, timeouts, and other endpoint HTTP/transport failures.
\* Capability, auth/quota and local errors are deliberately absent; the
\* buggy configurations add each back separately.
Strikable ==
  \/ kind \in {"rate-limit", "timeout", "endpoint"}
  \/ (StrikeLocalErrors /\ kind = "local")
  \/ (StrikeCapabilityErrors /\ kind = "capability")
  \/ (StrikeAuthQuotaErrors /\ kind = "auth-quota")

StrikesAfter == IF Strikable THEN strikes + 1 ELSE strikes

OpenRejects == breaker = "open"

TrialRejects == breaker = "half" /\ trial

\* Selection skips a cooling leg exactly like an OPEN leg, unless the
\* caller explicitly allowed cooling legs (`endpointSkipped`).
ParkedSkip == parked /\ ~allowCooling

SkipRotate == ParkedSkip /\ otherUsable /\ ~CallParkedLegs

SkipAllParked == ParkedSkip /\ ~otherUsable /\ ~CallWhenAllParked

Decide ==
  IF OpenRejects THEN "reject-open"
  ELSE IF TrialRejects THEN "reject-trial"
  ELSE IF SkipRotate THEN "rotate"
  ELSE IF SkipAllParked THEN "reject-parked"
  ELSE IF kind = "none" THEN "call"
  ELSE IF Retriable /\ attempt < MaxRetries THEN "retry"
  ELSE "fail"

\* A rejected/rotated observation never reaches the (parked) effect, so it
\* can never record a failure. `CircuitBreaker.execute` returns before
\* `onFailure` in both reject branches, and selection returns null (the
\* modeled reject-parked) before any call when every leg is parked; opening
\* the breaker from a call it refused to make would let the breaker feed
\* itself.
Admitted == decision \in {"call", "retry", "fail"}

\* Only a TERMINAL failure strikes. `rpcCall` runs `retryEffectWithBackoff`
\* INSIDE `breaker.execute`, so the breaker observes the retry loop's
\* outcome, not each attempt: an intermediate 429 that the next attempt
\* survives calls `onSuccess` and resets the count. Opening on `retry`
\* would model a breaker the runtime cannot produce.
TerminalFailure == decision = "fail"

OpensNow == Admitted /\ TerminalFailure /\ Strikable /\ StrikesAfter >= Threshold

\* Parking is tripped by terminal rate-limit / auth-quota failures only
\* (`RateLimitCooldown.trip` in `rpcCall`); a success (`call`) clears it.
\* Endpoint/capability/local terminal failures do not park the leg here.
ParksNow ==
  /\ Admitted
  /\ TerminalFailure
  /\ (kind = "rate-limit" \/ (kind = "auth-quota" /\ ~AuthQuotaDoesNotPark))

Init ==
  /\ breaker \in {"closed", "open", "half"}
  /\ trial \in BOOLEAN
  /\ attempt \in 0..MaxRetries
  /\ kind \in AllKinds
  /\ strikes \in 0..Threshold
  /\ parked \in BOOLEAN
  /\ allowCooling \in BOOLEAN
  /\ otherUsable \in BOOLEAN
  /\ decision = Decide
  /\ opens = OpensNow
  /\ parksLeg = ParksNow

\* Single-shot decision: every observation is explored from Init, and Next
\* only applies the policy. (A stutter keeps everystate from reporting a
\* deadlock.)
Next ==
  /\ decision' = Decide
  /\ opens' = OpensNow
  /\ parksLeg' = ParksNow
  /\ UNCHANGED <<breaker, trial, attempt, kind, strikes, parked,
                allowCooling, otherUsable>>

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ breaker \in {"closed", "open", "half"}
  /\ decision \in {"call", "retry", "fail", "rotate", "reject-open",
                   "reject-trial", "reject-parked"}
  /\ attempt \in 0..MaxRetries
  /\ kind \in AllKinds
  /\ parked \in BOOLEAN
  /\ allowCooling \in BOOLEAN
  /\ otherUsable \in BOOLEAN

\* 1. An open breaker never calls the endpoint.
OpenRejectsWithoutCall == OpenRejects => decision = "reject-open"

\* 2. A half-open probe admits exactly one caller.
HalfOpenSingleProbe == TrialRejects => decision = "reject-trial"

\* 3. A call the breaker/selection refused cannot open it. This covers the
\*    all-legs-parked rejection too: a refused call records no failure.
RejectedNeverOpens ==
  (decision = "reject-open" \/ decision = "reject-trial"
    \/ decision = "reject-parked") => ~opens

\* 4. An intermediate retry cannot open it either: the breaker wraps the
\*    whole retry loop, so a survived retry resets the count on success.
RetryNeverOpens == decision = "retry" => ~opens

\* 5. Only the rate-limited / timed-out class is retried. A 500 strikes but
\*    is not retried; capability, auth/quota and caller-side errors are
\*    retried never.
RetryOnlyRetriable ==
  decision = "retry" => kind \in {"rate-limit", "timeout"}

\* 6. Retries are bounded: the loop cannot run past its budget.
RetryBounded == decision = "retry" => attempt < MaxRetries

\* 7. A timeout inside its retry budget is retried (it is in
\*    `isRetriableError`), never failed on the first attempt.
TimeoutRetriedWithinBudget ==
  (kind = "timeout" /\ attempt < MaxRetries /\ ~OpenRejects
    /\ ~TrialRejects /\ ~ParkedSkip) => decision = "retry"

\* 8. A timeout retry obeys the same bound as every retry.
TimeoutRetryBounded ==
  (kind = "timeout" /\ decision = "retry") => attempt < MaxRetries

\* 9. A caller-side error never strikes the breaker. (The
\*    ResilienceBuggy negative control violates this.)
LocalErrorDoesNotStrike == kind = "local" => ~opens

\* 10. A capability rejection never strikes: it rotates/quarantines the
\*     leg on its own and must not open the breaker for methods the
\*     endpoint still supports. (ResilienceCapabilityBuggy violates this.)
CapabilityNeverStrikes == kind = "capability" => ~opens

\* 11. An auth/quota rejection never strikes: it parks the leg for the
\*     long quarantine instead. (ResilienceAuthQuotaBuggy violates this.)
AuthQuotaNeverStrikes == kind = "auth-quota" => ~opens

\* 12. A parked leg is never called while another leg is usable: selection
\*     rotates without calling it (and records no strike for it).
\*     (ResilienceParkedCallBuggy violates this.)
ParkedLegNeverCalled ==
  (ParkedSkip /\ otherUsable /\ ~OpenRejects /\ ~TrialRejects)
    => decision = "rotate"

\* 13. When every leg is parked (and no leg is usable), the call rejects
\*     without any call being made — the modeled `CircuitBreakerOpenError`
\*     selection returned null produces in the runtime.
\*     (ResilienceAllParkedBuggy violates this.)
AllParkedRejectsWithoutCall ==
  (ParkedSkip /\ ~otherUsable /\ ~OpenRejects /\ ~TrialRejects)
    => decision = "reject-parked"

\* 14. A terminal rate-limit failure parks the leg (`RateLimitCooldown.trip`).
RateLimitTerminalParksLeg ==
  (decision = "fail" /\ kind = "rate-limit") => parksLeg

\* 15. A terminal auth/quota failure parks the leg for the long quarantine.
\*     (ResilienceAuthNoParkBuggy violates this.)
AuthQuotaTerminalParksLeg ==
  (decision = "fail" /\ kind = "auth-quota") => parksLeg

====
