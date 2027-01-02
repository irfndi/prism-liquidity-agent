# Per-endpoint RPC budgets

A profile's RPC allowance used to be ONE spacing (`RPC_REQUESTS_PER_DAY` →
`86400000 / allowance`), and the adapter charged that spacing to every
configured endpoint. With N endpoints the pool therefore ran at N × the declared
rate, and dispatch preferred the first configured leg while it was healthy, so a
per-provider limit throttled one host while the others idled. This document
records what that cost and what the per-endpoint budget buys, both measured at
the network boundary.

## What a budget is now

Each endpoint carries its own `EndpointBudgetState` (`engine/rpc-endpoint-budget.ts`):

- **Allowance** — its share of `RPC_REQUESTS_PER_DAY`. The default is an equal
  split; `RPC_ENDPOINT_BUDGETS` states a provider's own published limit per
  index, and whatever is left of the profile total is split across the rest. A
  list that sums past the profile total is scaled down (with a startup warning),
  so the sum of per-endpoint allowances can never exceed the profile total.
- **Spacing** — `max(86400000 / allowance, RPC_MIN_INTERVAL_MS)`, widened by the
  health duty cycle. The transport pacer reads it live on every reservation
  (`readIntervalMs`), so the dispatch boundary is the `Connection` fetch that
  every request crosses (SDK-internal reads included).
- **Duty cycle** — starts at 1. A 429 halves the endpoint's duty (spacing up to
  4×, applied from the very next reservation); a clean dispatch walks it back
  up. Only the throttled leg slows down. The `Retry-After` park stays with the
  adapter's cooldown, which gates SELECTION — folding it into the spacing would
  make a deliberate retry of a cooling leg sleep the whole park and time out.
- **24h window** — a spent allowance refuses the dispatch (`RpcBudgetExhaustedError`,
  no bytes sent, the pacer's slot handed back) until the window rolls. With every leg spent, `rpcCall` returns
  the existing `CircuitBreakerOpenError`, so callers keep their fail-open
  handling: a skipped read, never unpaced traffic.

Selection is the healthiest endpoint that has budget: earliest feasible slot,
then higher duty, then the rotation cursor. "First configured" is not a
preference. `RPC_POOL_STRATEGY=sticky` still prefers the primary tier, so a paid
key is used until its own allowance or health gives out; put every keyless
provider in `SOLANA_RPC_URL` (all primary tier) to pool them.

## Measured before / after

Every case: paper only, one `PRISM_CONFIG_DIR`/`PRISM_DATA_DIR` per arm,
`SCAN_INTERVAL_MS=30000`, `MARKET_SCAN_TOP_K=20`, `RPC_MIN_INTERVAL_MS=250`,
240 s windows. Each provider sits behind a local forwarder that counts every
dispatch and emulates that provider's limit as a sliding 60 s window (429 +
`Retry-After: 2`, refused locally, never forwarded). "Parked" is the observed
silence after a refusal, summed per provider.

### One arm, three providers (20 req/min each), 36,000 requests/day

| revision | requests | 429 refusals | parked | per-provider spread |
|---|---|---|---|---|
| `main` (no pacer) | 177 (44.2/min) | 86 (49 %) | 163 s | ep1 94 % / ep2 1 % / ep3 5 % |
| #801 (one spacing per profile) | 101 (25.2/min) | 15 (15 %) | 41 s | ep1 89 % / ep2 2 % / ep3 9 % |
| this PR (per-endpoint budgets) | 45 (11.2/min) | 0 | 0 s | ep1 76 % / ep2 4 % / ep3 20 % |

### Two arms, three providers (20 req/min each), 36,000 requests/day per arm

| revision | requests | 429 refusals | parked | per-provider spread |
|---|---|---|---|---|
| `main` | 201 (50.2/min) | 100 (50 %) | 140 s | ep1 90 % / ep2 2 % / ep3 8 % |
| #801 | 184 (46.0/min) | 82 (45 %) | 139 s | ep1 88 % / ep2 2 % / ep3 10 % |
| this PR | 90 (22.5/min) | 0 | 0 s | ep1 76 % / ep2 4 % / ep3 20 % |

### One arm, two healthy legs (25 req/min each), 57,600 requests/day

Same shape on both revisions, so the delta is the machinery, not the providers.
57,600/day is 40 dispatches/min. #801 applies that spacing to EACH leg, so the
pool spends 2 × 40 = 80/min against a declared 40; this PR splits it, so the
pool spends the 40 it declared (31/min observed: the pacer's queue time and the
per-leg floor leave headroom).

| revision | requests | 429 refusals | parked | spread | completed cycles | pools per cycle |
|---|---|---|---|---|---|---|
| #801 | 147 (36.7/min) | 24 (16 %) | 80 s | 55/45 | 3 | 11.7 |
| this PR | 124 (31.0/min) | 0 | 0 s | 51/49 | 2 | 12.5 |

Both revisions dispatch ~4-5 requests per pool per cycle; the cycle count
follows the spend (the pool that overspends its declaration also finishes more
cycles in the window). The budget changes what the profile spends, not what each
request buys.

### Two arms, two healthy legs (25 req/min each), 28,800 requests/day per arm

| revision | requests | 429 refusals | parked | spread |
|---|---|---|---|---|
| #801 | 228 (57.0/min) | 47 (21 %) | 120 s | 51/49 |
| this PR | 156 (39.0/min) | 0 | 0 s | 50/50 |

28,800 requests/day per arm is 20/min; two arms declare 40/min against two
25/min providers. #801 charges the spacing per leg and demands 80/min; this PR
spends the declared 40 and never touches the 25/min ceiling.

### What the numbers mean

- #801's single spacing is charged per endpoint, so a three-provider pool still
  demands ~3 × its declared rate: 45-50 % refusals, up to 139 s of a provider
  parked inside a 240 s window, and 45 % of requests retried into a refusal.
- Per-endpoint budgets bring the pool's total to the declared budget (39-40/min
  for two arms declaring 2 × 20/min) and spend it across the legs that can serve:
  zero refusals in every clean case, 50/50 spread when both legs are healthy.
- **Two of the three public providers in the first two cases could not serve this
  workload** (one refuses JSON-RPC batch on the free plan, one resets the
  connection), so their breakers opened and the healthy leg carried 76 % of the
  traffic. Their budgets sat unused: a fixed split buys no extra capacity on a
  dead leg. That is the fail-closed trade — the alternative is offering traffic a
  provider has already refused — and it is visible in the audit.
- The budget is **per profile**: two arms each declaring 57,600/day against a
  25 req/min provider still refused (16-23 %) until each arm's allowance was
  sized to share the quota. Per-endpoint budgets bound a profile; they do not
  invent quota a provider does not publish.

## Degraded windows in the audit

A cycle whose reads hit a 429, rotated away from a failed endpoint or had a
dispatch refused for a spent allowance is a **degraded-RPC window**. The
heartbeat (`cycle_health`) carries `rpc429s`, `rpcFailovers` and
`rpcBudgetExhausted`, and the `Scan cycle complete` line repeats them as flat
fields next to the `cycleId` that every audit row carries — so a decision taken
without every leg is distinguishable from one taken on full data. A degraded
cycle also logs `RPC degraded window` with the same counts.

## The held-position reserve

A spent allowance fails closed on every dispatch, so a profile whose candidate
scanning spends the day's allowance early goes blind on held pools until the
window rolls. `RPC_HELD_RESERVE_PCT` (percent of the daily allowance, `0` =
off, the default) keeps a share for them: once the read pool's remaining share
reaches that percentage, the cycle stops NEW-pool evaluations and logs one
`[rpc-budget]` skip (`rpcReserveSkipped` on the `Scan cycle complete` line and
`poolsRpcReserveSkipped` on the cycle object). Held pools are never skipped —
the scan set is held-first, so their EXIT/valuation reads have already run and
the remaining allowance is theirs. With nothing held the reserve sheds
nothing, and an unbounded pool (no `RPC_REQUESTS_PER_DAY`, or an unlimited
leg) has no share to reserve. The share is read from the live per-endpoint
budget state, so a hot-reloaded allowance applies without a restart; the
observed value is `poolRemainingBudgetFraction` in `engine/rpc-endpoint-budget.ts`.

## Observation-only credit weights (#609)

A dispatch budget bounds HTTP requests, not what providers bill: standard
Solana JSON-RPC calls cost 1 credit, `getProgramAccounts` costs 10 credits, and
a JSON-RPC batch is one HTTP request that bills every logical item. To make
weight spend visible without changing any pacing or shedding behavior, the wire
meter (`engine/wire-meter.ts`) attaches a deterministic credit estimate to each
logical RPC call from `engine/rpc-credit-weight.ts`:

| RPC method | Estimated credits |
| --- | --- |
| Standard Solana JSON-RPC (`getAccountInfo`, `getMultipleAccounts`, `getSlot`, `getLatestBlockhash`, `getSignaturesForAddress`, `getTransaction`, `getTokenAccountsByOwner`, `sendTransaction`, `simulateTransaction`, …) | 1 per call |
| `getProgramAccounts` | 10 per call |
| `getProgramAccountsV2` | 1 per page (each JSON-RPC call is one page) |
| Helius DAS (`getAsset`, `getAssetBatch`, `getAssetsByOwner`, `getAssetsByGroup`, `getAssetsByCreator`, `getAssetsByAuthority`, `searchAssets`, `getAssetProof`, `getAssetProofBatch`, `getTokenAccounts`) | 10 per call |
| Unknown or custom methods | 1 (fallback) |

- **Batches sum per logical item.** A batch of two `getAccountInfo` calls and
  one `getProgramAccounts` call is one HTTP request but `1 + 1 + 10 = 12`
  credits. Malformed methodless items count toward the batch length and bytes
  but add 0 credits (no method bucket).
- **What counts.** `WireMethodStats.credits` reports the estimate per host and
  per `host|rpcMethod` row; `WireBytesSnapshot.wireCredits` is the external
  window total. Loopback calls, cache hits and non-RPC HTTP requests add 0.
- **Where it surfaces.** The `Scan cycle complete` log line carries
  `wireCredits` beside `wireBytes` and `wireRequests`, and
  `engine/cycle/cycle-rpc-telemetry.ts` logs it unchanged.
- **Observation only.** Credits never gate, slow, or shed a request and do not
  turn `RPC_REQUESTS_PER_DAY` into credit enforcement. The weights are a model
  of published provider schedules, not a provider invoice.

## In-flight coalescing, negative cache and per-endpoint breaker metrics

The S5 canary soak (4.2 h) logged 110 endpoint rotations, 51 degraded windows,
17 batch-account 403s and 93 HTTP 429 retries. At 100–1,000 SOL the scan set
and exit-impact quote ladders fan out many concurrent reads of the same account,
pool and quote inside one tick. Three read/quote-path mechanisms remove that
duplicate work without adding a config key:

- **In-flight single-flight (`ReadCoalescer`, `engine/rpc-scale-resilience.ts`).**
  Concurrent identical `getAccountInfo` / `getMultipleAccountsInfo` reads on
  the adapter `Connection` (`engine/adapter/live/chunked-connection.ts`,
  keyed by pubkey(s) + commitment/slice/encoding) share one JSON-RPC dispatch.
  Meteora Data API single-pool detail shares one fetch, DexScreener pool
  lookups are single-flight through its request cache, and concurrent
  identical Jupiter `quoteSwap` requests share one quote dispatch. Failures
  are never cached — the entry clears when the promise settles.
- **Bounded negative cache (`NegativeTtlCache`).** Persistent 404/410 pool
  lookups are negatively cached for 5 minutes; 403 for 60 seconds; transient
  429/5xx answers stay on the breaker/backoff path. The cache is bounded
  (512 keys, oldest evicted); it is applied to DexScreener, GeckoTerminal and
  Meteora Data API pool lookups. GeckoTerminal keeps its TTL-versioned
  supersession contract (a newer response always wins over a stale one).
- **Jittered exponential backoff with Retry-After.** `jitteredBackoffDelayMs`
  is the single delay policy used by `retryEffectWithBackoff`; Meteora Data API
  HTTP errors now carry their response headers so a provider `Retry-After`
  floors the retry delay. The RPC cooldown already honours `Retry-After`.
- **Per-endpoint breaker metrics.** Every `CircuitBreaker` exposes strict
  counters (state, consecutive failures, total failures/successes, open
  transitions, rejected-while-open) and the read pool exposes
  `getRpcPoolMetrics()` snapshot per endpoint: reads, successes, 429s,
  auth/quota errors, network failures, rotations, batch rejections, cooldown
  remaining and the breaker block. URLs stay redacted through `redactRpcUrl`.

### Measured before / after (deterministic bench harness)

Measured with `bench/rpc-scale-resilience.test.ts` (wire-level dispatch counts
at the mocked JSON-RPC boundary; same two-endpoint pool, `rpcMinIntervalMs: 0`,
12 concurrent identical `getMintAuthorities` reads within one tick where the
primary answers 429 and the fallback answers 200):

| metric (one tick, 12 identical reads) | before coalescing | this PR |
|---|---:|---:|
| total wire dispatches | 24 | 2 |
| primary 429 responses | 12 | 1 |
| fallback re-dispatches after rotation | 12 | 1 |
| coalescer dispatches / joins | — | 1 dispatch, 2 joins (connection test) |

That is a **91.7 % reduction in duplicate wire dispatches, 429 responses and
rotation re-dispatches** for a burst of 12 identical reads; the reduction grows
linearly with fan-out (at 40 duplicates: 80 → 2 dispatches). The same harness
shows a 404 pool looked up repeatedly inside the 5-minute window pays one
provider dispatch instead of every lookup, and `Retry-After: 9 s` floors a
1 s base backoff at 9 s. These are simulated tick measurements, not a live
provider soak; the per-endpoint metrics above are the surface to verify the
reduction on the canary.

## Honest limits

- Only dispatch RATE is bounded, not provider weight: a batch of 100 accounts is
  one request here and many elsewhere. `wireCredits` makes that weight visible
  (see above), but nothing enforces or sheds on credits.
- Fairness between arms is still the operator's: run each arm's
  `RPC_REQUESTS_PER_DAY` so the sum fits the shared per-IP quota.
- The endpoints must publish their limits. Where they do not, an equal split of
  the profile allowance is a model, not a measurement, and the duty cycle is what
  discovers the real limit (by getting refused).
