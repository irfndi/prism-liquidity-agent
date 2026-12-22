---
name: verify-rpc-resilience
description: Check RPC resilience invariants (two error classifiers, circuit breaker, bounded retry budget, rate-limit parking, per-endpoint batch-capability learning, spread pool, bounded wallet/position caches, Helius getProgramAccountsV2) against Resilience.tla/TxLanding.tla and the adapter tests. Use when touching engine/adapter-retry.ts, engine/adapter/live/context.ts, engine/adapter/live/program-accounts.ts, engine/adapter/live/wallet-and-positions.ts, engine/adapter/live/bin-slices.ts, engine/tx-landing.ts, or engine/wire-meter.ts.
---

# Verify RPC resilience

## The promise

- The two classifiers stay distinct: `isRpcNetworkError` decides a breaker
  STRIKE (HTTP 4xx/5xx, 429, -32005, transport/provider failures);
  `isRetriableError` decides a same-endpoint RETRY and is narrower (429,
  -32005, rate-limit phrasing, timeouts). A caller-side/local error neither
  strikes nor retries ("endpoint failure" includes a provider answering
  400 for a plan limit; a typo must not open the breaker and block EXIT).
- Retries are bounded (`attempt < MaxRetries`, plus the per-call total
  retry-sleep budget in `retryEffectWithBackoff`); an OPEN breaker (or a
  second HALF_OPEN probe) is rejected without a call; a retry never opens
  the breaker; a rate-limited leg is parked for its Retry-After window
  (fallback 30s) with no call and no strike, and all-legs-parked/cooling
  surfaces `CircuitBreakerOpenError` through the existing channel.
- Per-endpoint capability learning (#614): a JSON-RPC batch rejection
  disables batch on that endpoint permanently — no breaker strike, no
  rate-limit park — and rotates to a batch-capable leg (`requiresBatch`);
  auth/quota and capability errors likewise never strike
  (`isCircuitBreakerFailure`). The `spread` pool strategy shares load
  across all healthy providers instead of draining the primary tier first.
- Transaction landing (`engine/tx-landing.ts`): `processed` is
  fork-possible (a processed ERROR is provisional, never terminal);
  `confirmed`/`finalized` (or a getTransaction read) are the only durable
  facts; `expired` requires proven blockhash expiry AND a completed
  negative status read AFTER the expiry probe, with no processed
  observation and no already-processed send reply; `unknown` is never
  re-submittable; a payload-scoped refusal withholds the read-pool
  fallback forever for those bytes.
- Wallet/position caches are bounded and invalidated on mutation (DLMM
  client LRU, wallet position snapshot/head caches with scan-derived TTL
  clamped to [2s, 240s], ATA-reclaim cache): a stale cached snapshot must
  never survive an ENTER/EXIT attempt. Helius hosts use paginated
  `getProgramAccountsV2` (1 credit/page, cursor, bounded pages, context
  slot returned); non-Helius endpoints keep the legacy path, and an
  unsupported-V2 error falls back exactly once.

## The harm if it breaks

This is the free-tier RPC path the live engine actually runs on. Letting
local errors strike opens the breaker on a caller bug and then rejects
the capital-protecting EXIT. Retrying non-retriable errors (or unbounded
retry sleep) burns the quota budget and parks every leg. Booking a
processed-level error as failed submits a replacement and duplicates the
entry/exit; concluding `expired` without a post-expiry read strands a
landed position as unknown. An unbounded or never-invalidated wallet
cache sizes entries and reconciles against a fiction; a broken V2 pager
returns a partial account set as if it were the wallet's positions.

## Where the property lives

- `engine/adapter-retry.ts`: `isRpcNetworkError`, `isRetriableError`,
  `isRateLimitError`, `isCircuitBreakerFailure`,
  `isAuthOrQuotaError`, `isEndpointCapabilityError`,
  `isJsonRpcBatchUnsupportedError`, `CircuitBreaker`
  (`CLOSED`/`OPEN`/`HALF_OPEN`, threshold 3 / 30s in context wiring; only the
  execution owning the half-open trial id may release it — a stale pre-open
  execution cannot clear another trial's claim), `CircuitBreakerOpenError`,
  `RateLimitCooldown`
  (`rateLimitCooldownMs`, `RATE_LIMIT_COOLDOWN_FALLBACK_MS`),
  `retryEffectWithBackoff` (total retry-delay budget).
- `engine/adapter/live/context.ts`: `rpcCall` (endpoint selection,
  `selectRpcEndpoint`/`pickRpcEndpointInTier`, `spread` vs primary-first,
  `requiresBatch` routing, per-endpoint `supportsBatch` learning,
  park/skip of cooling legs, all-legs-parked → `CircuitBreakerOpenError`),
  `paceHeliusRequest`, DLMM client cache bound (LRU 128), send/confirm
  wiring into the landing ports.
- `engine/tx-landing.ts` + `engine/tx-landing-ports.ts`:
  `sendAndConfirmWithRebroadcast`, `statusVerdict`/`httpConfirmationVerdict`,
  `finalAuthoritativeCheck`, `blockhashExpiryIsConclusive`,
  `TxSendRefusedError` (refusal withholds fallback), `buildLandingPorts`,
  `landingOutcomeToConfirmation` (`unknown` never re-submittable).
- `engine/adapter/live/program-accounts.ts`:
  `fetchProgramAccountsWithContextOn` (Helius host check, V2 attempt,
  fallback only on unsupported-method errors), `fetchProgramAccountsV2On`
  (cursor pagination, `PROGRAM_ACCOUNTS_V2_MAX_PAGES` bound, malformed-row
  rejection, context slot), `fetchProgramAccountsLegacyOn`.
- `engine/adapter/live/wallet-and-positions.ts`:
  `createWalletAndPositions`, `fetchPositionHeads`/`fetchPositionHeadsOn`
  and the snapshot cache (`freshWalletPositionHeads`,
  `walletPositionHeadsCache`, `resolveWalletPositionSnapshotCacheTtlMs`),
  `positionDataCache`, `positionValueCache`, `cachedWalletBalance`/
  `cachedWalletSnapshot`, invalidation after every mutating attempt.
- `engine/adapter/live/bin-slices.ts`: batched slice reads
  (`_rpcBatchRequest` build path consumed by the capability learning above;
  bins-around prefetch chunks heterogeneous slices to
  `PREFETCH_BINS_BATCH_CHUNK_SIZE = 4` per paced JSON-RPC batch so free-tier
  per-call rate limits do not open the circuit). `fetchPositionMarkSlices`
  batches the 1,192 B shares head + 8 B range tail slices in one JSON-RPC
  call (expected-owner validated) instead of the 7,920 B full-position slice.
  BR33 payload encoding: slices at or above `SLICE_ZSTD_MIN_BYTES` (bin-array
  windows, the position shares array) request `base64+zstd` and are inflated
  before the SAME exact-length validation; smaller slices stay base64 (a
  zstd frame costs more than it saves). The decoder trusts each payload's own
  encoding tag, so a provider answering plain base64 to a zstd request still
  yields correct bytes; a failed zstd batch is retried once on base64 and the
  process-wide `zstdSlicesDisabled` latch then keeps every later read on
  base64 (one round-trip, never one per pool per cycle). An undecodable zstd
  payload is an ANOMALY (inflates to nothing, fails the length check) and the
  read retries on base64 — it is never served as reserve data. Two adjacent
  shortcuts are ruled out by test: a slice READ error still propagates to the
  SDK path (it must never decode as an absent account, which zero-fills that
  bin array and reports an incomplete window as known reserves — see
  `fetchSlicedArrayWindow`), and an encoding refusal never learns
  `supportsBatch = false` (`isUnsupportedEncodingError` short-circuits
  `isJsonRpcBatchUnsupportedError`), because that endpoint still accepts
  batches and the downgraded retry needs one.
- `engine/wire-meter.ts`: `installWireMeter`, `snapshotAndResetWireBytes`,
  `settleWireMeterResponses` — the meter that proves wire reductions.
- Formal:
  - `native/tla/Resilience.tla` — invariants `OpenRejectsWithoutCall`,
    `HalfOpenSingleProbe`, `RejectedNeverOpens`, `RetryNeverOpens`,
    `RetryOnlyRetriable`, `RetryBounded`, `LocalErrorDoesNotStrike`,
    `TypeInvariant`; `ResilienceFixed.cfg` (pass),
    `ResilienceBuggy.cfg` (`StrikeLocalErrors` → `LocalErrorDoesNotStrike`).
  - `native/tla/TxLanding.tla` — invariants
    `NoDuplicateSubmitAfterProvisionalError`, `ExpiredOnlyWhenProvenNonExecution`,
    `AlreadyProcessedBlocksExpired`, `LandedOnlyWithDurableEvidence`,
    `FailedOnlyWithDurableEvidence`, `RefusalWithholdsReadPool`;
    `TxLandingFixed.cfg` (pass), `TxLandingProcessedErrorBuggy.cfg`,
    `TxLandingRefusalBuggy.cfg`, `TxLandingPostExpiryReadBuggy.cfg`.
  - `scripts/tla-verify.sh` registers every config above (`run_must_pass` /
    `run_must_fail`, exact invariant per buggy config).
- Tests: `bench/adapter-retry.test.ts`, `bench/adapter-rpc-pool.test.ts`,
  `bench/adapter-rpc-dedupe.test.ts`, `bench/adapter-rpc-position-cache.test.ts`,
  `bench/rpc-pool-redaction-and-resilience.test.ts`, `bench/adapter-bin-slices.test.ts`,
  `bench/br-upstream-api-batching.test.ts`, `bench/tx-landing.test.ts`,
  `bench/wire-bytes.test.ts`, `bench/decision-loop-screening.test.ts`
  (cached-safety-probe fast path).

## Run the check

```bash
bun run test -- bench/adapter-retry.test.ts bench/adapter-rpc-pool.test.ts bench/adapter-rpc-dedupe.test.ts bench/adapter-rpc-position-cache.test.ts bench/rpc-pool-redaction-and-resilience.test.ts bench/adapter-bin-slices.test.ts bench/tx-landing.test.ts bench/wire-bytes.test.ts && bun run verify:tla
```

Pass: the listed suites pass (classifier split, breaker open/half-open,
retry budget, 429 parking, batch-capability learning, spread selection,
cache TTL/invalidation, V2 pagination + legacy fallback, landing verdicts,
wire-meter accounting), and every `Resilience*`/`TxLanding*` line in
`verify:tla` reports `ok` with each buggy config violating exactly its
named invariant.

For one config: `node_modules/.bin/everystate -json -config native/tla/ResilienceFixed.cfg native/tla/Resilience.tla`.

## If it fails

1. **Read the failing invariant/test.** `LocalErrorDoesNotStrike` →
   `isRpcNetworkError`/`isCircuitBreakerFailure` widened to local errors,
   or `CircuitBreaker.execute` is being called without its predicate.
   `RetryOnlyRetriable`/`RetryBounded` → `isRetriableError` or the attempt
   bound drifted. `NoDuplicateSubmitAfterProvisionalError` →
   `statusVerdict` treats a processed error as terminal.
   `ExpiredOnlyWhenProvenNonExecution` → the authoritative check reads
   status before (or instead of after) the expiry probe.
2. **Confirm against the code.** The TLA models the decision table, not
   the transport: check the cited classifier/breaker/landing function
   actually emits the modeled decision. A #614-only failure (batch
   learning, spread, cache TTL, V2) has no TLA invariant — fix the code
   or its test, and do not claim TLA cover for it.
3. **Real break = restore the guard.** Never weaken an invariant, delete
   a negative control, or widen a classifier to get green. If the policy
   genuinely changed, update the model + configs + `scripts/tla-verify.sh`
   together and state the new promise here.

## Prove the check still works

The negative controls run on every `verify:tla`. Scratch breaks the tests
must catch (revert after): strike on any error in `isRpcNetworkError`;
retry on HTTP 500 in `isRetriableError`; book a processed-level error as
failed in `tx-landing.ts`; conclude `expired` from the pre-probe negative
read; drop the `supportsBatch = false` learning line in `rpcCall`; serve
`walletPositionHeadsCache` past its TTL; treat a truncated V2 page set as
complete. For the slice encoding: decode a `base64+zstd` payload without
inflating, skip the length check after inflating, or drop the
`zstdSlicesDisabled` latch (then `bench/br33-bin-window-zstd.test.ts` fails
on the wire-bytes floor or the latch assertion, and
`bench/br33-zstd-corrupt-frame.test.ts` on the undecodable payload). Restore
the swallow on the base64 fallback in `fetchSlicedArrayWindow` and
`bench/br33-zstd-fallback.test.ts` fails on the fabricated-reserve case;
make `isJsonRpcBatchUnsupportedError` ignore the encoding guard and it fails
on the batch-capability case.

## Scope and limits

- **Modeled (TLA+)**: `Resilience.tla` enumerates (breaker, trial,
  attempt, kind, strikes) exhaustively; the retry-budget cap and endpoint
  parking are argued to only shrink the modeled decision set.
  `CircuitBreakerOwnership.tla` models concurrent executions, trial ownership
  and the stale-completion defect (#738): only the execution owning the active
  HALF_OPEN trial may clear it, so `HalfOpenSingleProbe` holds; the buggy
  config clears ownership on any completion and fails exactly that invariant.
  `TxLanding.tla` models the verdict state machine (provisional vs
  durable, post-expiry read, already-processed, refusal).
- **Not modeled — no TLA/Lean model yet (honest gap)**: the RPC cache
  layer has **no formal model** — batch-capability learning, the spread
  selection, cache bounds/TTLs/invalidation, and the Helius V2 pager are
  covered only by the TS tests above. A follow-up should add a small
  cache/capability model (bounded entries, TTL expiry, invalidation on
  mutation, learned-capability monotonicity) before claiming formal cover
  for #614. Wire-byte counts are measurement (`engine/wire-meter.ts`),
  not a proof.
- **Not covered**: real provider quota/credit accounting, SDK-internal
  `_rpcRequest`/`_rpcBatchRequest` shapes beyond the pinned-version
  runtime checks, and wall-clock cadence of parking/backoff.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/adapter-retry.ts` | `isRpcNetworkError`, `isRetriableError`, `isCircuitBreakerFailure`, `CircuitBreaker`, `RateLimitCooldown`, `retryEffectWithBackoff` |
| `engine/adapter/live/context.ts` | `rpcCall`, `selectRpcEndpoint` (spread/primary, `requiresBatch`, `supportsBatch` learning), `paceHeliusRequest` |
| `engine/tx-landing.ts`, `engine/tx-landing-ports.ts` | `sendAndConfirmWithRebroadcast`, verdicts, `TxSendRefusedError`, `buildLandingPorts` |
| `engine/adapter/live/program-accounts.ts` | `fetchProgramAccountsWithContextOn`, `fetchProgramAccountsV2On`, `fetchProgramAccountsLegacyOn` |
| `engine/adapter/live/wallet-and-positions.ts`, `engine/adapter/live/bin-slices.ts` | position-head/snapshot caches + TTL/invalidation, batched slice reads |
| `engine/wire-meter.ts` | `installWireMeter`, `snapshotAndResetWireBytes`, `settleWireMeterResponses` |
| `native/tla/Resilience.tla`, `native/tla/CircuitBreakerOwnership.tla`, `native/tla/TxLanding.tla` + configs, `scripts/tla-verify.sh` | breaker/retry, half-open trial ownership (#738) and landing invariants; 2 + 2 + 4 configs |
| `bench/adapter-retry.test.ts`, `bench/adapter-rpc-pool.test.ts`, `bench/adapter-rpc-dedupe.test.ts`, `bench/adapter-rpc-position-cache.test.ts`, `bench/rpc-pool-redaction-and-resilience.test.ts`, `bench/adapter-active-bin-memo.test.ts`, `bench/adapter-bin-slices.test.ts`, `bench/circuit-breaker-half-open.tear.ts`, `bench/tx-landing.test.ts`, `bench/wire-bytes.test.ts` | real-code companion tests (incl. the unmodeled #614 cache/capability surface, prefetch batch-size chunking, and #738 half-open trial ownership) |

Last confirmed in sync at commit: `9f1bf070`. Move that marker forward
only after re-running the check and reading the cited classifiers,
`rpcCall`, landing verdicts, and cache invalidation paths. If a new
cache or capability-learning rule lands, extend the tests first — and
write the missing cache model before adding it to the formal claim.
