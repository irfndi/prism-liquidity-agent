# Free-tier RPC resilience (2026-12-20)

Research + implementation note for running the live agent on **free / keyless
Solana RPC without paying for a key** while keeping fail-closed safety and EXIT
freedom intact. Constraint from the operator: no paid RPC/API key until the
strategy makes 0.1–1 SOL/day; the box already has a free-tier `HELIUS_API_KEY`
but that is not a paid plan.

Status: implemented in this change (see "Implemented changes" below), verified
with focused tests. No live box writes/restarts were performed; all box access
was read-only and secrets were redacted.

## 1. What is actually wrong on `prism-new` (measured)

Read-only evidence collected 2026-12-20 14:41–16:24 UTC from
`/root/.local/share/prism/logs/audit-trail.jsonl` (103 cycles), the SQLite
audit table, and per-profile logs. The live profile:

- `SOLANA_RPC_URL=https://api.mainnet-beta.solana.com`
- `SOLANA_RPC_FALLBACK_URL=https://solana.api.pocket.network,https://solana-rpc.publicnode.com`
- `TX_HISTORY_RPC_URL=https://solana-rpc.publicnode.com`
- `HELIUS_DAS_DISABLED=true`, `HELIUS_API_KEY` set (redacted)
- `RPC_MIN_INTERVAL_MS=500`, `SCAN_INTERVAL_MS=60000`
- `MARKET_SCAN_ENABLED=true`, `MARKET_SCAN_TOP_K=80`, `MARKET_SCAN_MAX_POOLS=80`,
  `SCAN_CYCLE_BUDGET_MS=45000`
- `PAPER_TRADING=false`, `TX_HISTORY_RECONCILE_ENABLED=true`

### Request mix (98-minute sample, 103 wire-meter cycles)

| Host | RPC requests | Share | Notes |
| --- | ---: | ---: | --- |
| `api.mainnet-beta.solana.com` | 3,888 | 68.6% | Primary tier until 429/circuit |
| `solana.api.pocket.network` | 1,314 | 23.2% | Fallback tier; handles most late-cycle reads |
| `solana-rpc.publicnode.com` | 465 | 8.2% | Fallback tier |
| **Total RPC** | **5,667** | 100% | avg **55 RPC/cycle**, ≈ **79k live RPC/day** |

By method (same sample):

| Method | Calls | Share |
| --- | ---: | ---: |
| `getAccountInfo` | 2,533 | 44.7% |
| `getMultipleAccounts` | 2,417 | 42.7% |
| `getTokenAccountsByOwner` | 400 | 7.1% |
| `getProgramAccounts` | 202 | 3.6% |
| `getBalance` | 114 | 2.0% |
| history (`getSignaturesForAddress`, `getTransaction`) | ~1 | <0.1% |

The wire meter **does not count web3's `_rpcBatchRequest` JSON-RPC batch calls**
(the body is an array, so the meter keys it under an empty RPC method and the
batch transport path bypasses the metered Connection fetch wrapper in this
web3 build). The 400-batch failures below prove those calls exist and are
currently invisible to the meter — see follow-up issue.

### Error / fail-closed breakdown

- **429s:** 191 lines in ~1.7 h (≈2,700/day on the live profile alone).
- **Endpoint rotations:** 149 total:
  - **110 × HTTP 400 from Pocket** — exact body:
    `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"invalid request: invalid request: solana: missing or empty method field"}}`
  - **37 × 429**, 1 × 403, 1 × `getProgramAccounts` failure.
- **Mint authority failures:** 507 log lines, **all** `CircuitBreakerOpenError:
  All RPC provider circuits are OPEN`.
- **24h DB audit:** 1,560 rows `[token2022-screen] ... mint safety read failed —
  All RPC provider circuits are OPEN (fail-closed on ENTER)`; 7,085 total
  `token2022-screen` rows/day across 50 distinct pools (37 pools rejected in the
  98-minute sample; 45 unique in 24 h).
- **Slice fallback storms:** 774 `Sliced active-bin read unavailable — SDK
  fallback` + 261 `Sliced bins-around read unavailable — SDK fallback` in 103
  cycles, clustered in all-circuits-open minutes (14:4x–15:3x UTC and 16:2x).
- **Safety rejection reasons (sample):** 500 mint-read-failed (transient RPC
  outage), 487 unsupported Token-2022 extension, 258 transfer fee, 16 live mint
  authority.

### Root causes (ranked by RPC impact)

1. **Pocket rejects JSON-RPC batch arrays.** `fetchSlicedAccountBatch` (BR21)
   sends one JSON-RPC batch whenever the ±20-bin window crosses a bin-array
   boundary (~59% of pools). When Pocket is selected, it returns HTTP 400
   `-32600 missing or empty method field`. The adapter treats that as a generic
   endpoint failure: rotates, logs a warning, and — worse — counts it as a
   circuit-breaker failure. Three batch rejections open Pocket's 30 s circuit;
   when mainnet is simultaneously 429-parked, all legs end up OPEN and the
   fail-closed mint screen starts holding pools. This single bug accounts for
   110 of 149 rotations in the sample.
2. **DLMM client LRU is smaller than the active scan set.** `DLMM_CLIENT_CACHE_MAX`
   was 32 while the live profile scans up to 80 pools (`MARKET_SCAN_TOP_K=80`).
   Each evicted pool is rebuilt by `DLMM.create` — 2 × `getMultipleAccounts`
   per pool — and `prefetchDlmms` can only warm 32. `getMultipleAccounts` is
   42.7% of all RPC calls; most of that is LRU thrash / cold rebuilds.
3. **Mint-authority failures are not cached.** Successes are cached 1 h per
   mint, but a failed `getMintAuthorities` is retried for every pool sharing
   that mint, every cycle, during the exact 429/all-circuits-open windows when
   retries are most harmful. 507 failures in 103 cycles; live fail-closed rows
   are largely this.
4. **Safety-rejected, positionless pools still pay `getPoolState` every cycle.**
   Token-2022 unsafe pools stay in the market universe; every cycle re-runs
   `getPoolState` (active-bin slice RPC, possibly a DLMM client rebuild) even
   though pool mints are immutable and the cached mint screen still rejects.
   The screen is intentionally re-run, but the pool-price RPC is wasted because
   the pool is rejected before bins/metrics/snapshot.
5. **Multiple box profiles share the same public IP quotas.** Four paper
   profiles are active (`prism-paper-bin20`, `prism-paper-meme`,
   `prism-paper-support-range`, `prism-paper-symmetric`) plus the live profile.
   Recent wire-meter cycles: live ≈78 RPC/cycle @60 s; bin20 ≈92 @120 s; meme
   ≈34 @120 s; support-range/symmetric ≈10–26 @300 s. Conservative box total
   is **≈130 RPC/min ≈ 185k/day ≈ 5.5M/month** (live alone ≈2.4M/month). All
   share the same per-IP quotas on PublicNode/Pocket/Solana Labs; `meme` also
   runs `RPC_MIN_INTERVAL_MS=100`. Even a perfect live-profile fix cannot make
   the whole box fit inside a 1M-credit/month free key if paper profiles stay
   at current cadence.
6. **Sticky-primary idles independent free quotas** until the primary trips,
   then sends a burst to fallbacks; all-cooling fails fast as CircuitBreakerOpen.

## 2. Free-tier provider landscape (verified 2026-12-20)

Live keyless probes were limited to minimal `getHealth` / single
`getAccountInfo` checks (no load tests, no account/key creation, no secrets
printed).

| Provider | Free allowance / limits | Key / account | Solana method coverage / caveats | Verdict for Prism free tier |
| --- | --- | --- | --- | --- |
| **Helius Free** | **1M credits/month**, **10 RPS RPC**, 2 RPS DAS, 1 RPS `sendTransaction`, 5 RPS `getProgramAccounts`; standard RPC 1 credit, **DAS 10 credits**, **`getProgramAccounts` 10 credits**; 429 on limit, max-usage 429 when credits exhausted | Key required (existing free key) | Full standard RPC incl. `getTokenAccountsByOwner`/`getProgramAccounts`; DAS 10 credits/call | **Not viable as sole primary.** Current box ≈2.3M+ live RPC/month alone; `getProgramAccounts` alone at 2/cycle = ~864k credits/month; DAS would burn 10×. Viable only as low-volume emergency fallback, or live-only after demand is cut to ≲25k calls/day AND `getProgramAccounts` is reduced/offloaded. Keep `HELIUS_DAS_DISABLED=true`. |
| **Solana Labs public** (`api.mainnet-beta.solana.com`) | Docs: 100 req/10 s/IP, 40 req/10 s/IP per method, 40 concurrent conns, 100 MB/30 s; no quota. Live response headers on 2026-12-20: `x-ratelimit-rps-limit: 250`, `x-ratelimit-method-limit: 150`, `x-ratelimit-tier: free`; 429 says "Too many requests for a specific RPC call". Not intended for production, no SLA, can block IP/site | Keyless | Full standard RPC; JSON-RPC batch works; no DAS | Usable as one leg of a paced keyless spread; do not rely on it alone. |
| **PublicNode** (`solana-rpc.publicnode.com`) | No published quota; shared and rate-limited; ToS/llms.txt explicitly permits development **and production** bots/agents, expects normal workloads, says slow down/backoff on 429; **must not circumvent rate limits**; free Allnodes token available for higher limits/archive; no Solana archive | Keyless (optional free token) | Standard RPC; JSON-RPC batch works; `getSignaturesForAddress`/`getTransaction` observed working; no archive | Good keyless leg in a spread; polite pacing required. |
| **Pocket Network public** (`solana.api.pocket.network`) | Docs: keyless, no account, 2,000 req/IP/min, 10k RPS global; **live response header observed `x-ratelimit-limit: 60`** (conservative: treat as ≤1 RPS/IP until documented otherwise); no quota tiers | Keyless | Standard single RPC reads work; **JSON-RPC batch arrays return 400**; no archive; good for single reads only | Useful keyless leg only after batch bug fix (implemented: adapter learns and skips batch-incapable legs for batch calls). Do not burst. |
| **dRPC** | Free: 50M CU / 30 days, Solana request 20 CU ⇒ ~2.5M requests/30d, 25 RPS, public nodes only, batch max 3, timeout 2 s, filters off; key/account required | Account + key required (public keyless `solana.drpc.org` returned `chain is not available on free plan`, code 35) | Free key not created per instructions; public nodes only | Optional future free account (no card) if operator accepts signup; keyless endpoint unusable. |
| **Alchemy** | Free: 30M CU/month, 300 CU/s (~15 RPS at 20 CU), 5 apps; requires account; no card mentioned; Solana methods cost ~10–40 CU depending on method | Account + key required | Standard Solana RPC; verify `getProgramAccounts`/token-account limits before use | Optional future free-account alternative to Helius; not created; not a keyless option. |
| **Chainstack** | Developer free: 3M request units/month, **5 RPS on Solana mainnet**, no card | Account + key required | **`getProgramAccounts` and `getTokenAccountsByOwner` are paid-only** on free plan; no archive | Not suitable: Prism needs both wallet methods. |
| **Ankr** | Freemium 200M credits/month but **Solana = 500 credits/call ⇒ ~400k calls/month (~13k/day)**, ~1,800 req/min; keyless public `rpc.ankr.com/solana` returned 403 "API key is not allowed to access blockchain" | Account + key required | Solana standard RPC | Too small for current demand and keyless blocked; reject for now. |
| **Shyft Free** | "Unlimited credits", 10 RPS RPC, 1 RPS send | Account + key | `getProgramAccounts` and index calls capped at **0 req/s** | Not viable unless wallet `getProgramAccounts` reads are redesigned. |
| **GetBlock Free** | 50k CU/day (~1k Solana calls/day at 50 CU), 20 RPS, no archive | Account + key | Standard RPC | Too small. |
| **Tatum Free** | 100k credits total, 3 RPS; docs list `getBalance`, `getProgramAccounts`, `getTokenAccountsByOwner` unavailable on Free | Account + key | Several required methods blocked | Reject. |
| **Infura Core** | 3M credits/day, 160 credits/Solana call ⇒ ~18.7k calls/day (~560k/month), ~3 RPS | Account + key | No documented `getProgramAccounts` guarantee | Marginal; only if demand cut hard; not keyless. |
| **QuickNode** | One-month trial: 10M credits, 15 RPS; **not a permanent free plan** | Account + key | Full RPC during trial | Reject as a free-tier dependency (trial expires). |
| **dubious/unknown public endpoints** | No published operator, limits, or terms | — | — | Reject: untrusted RPC can censor/delay/vanish; do not make production depend on them. |

Sources checked (official docs first): Helius rate-limits and credits pages
(`helius.dev/docs/billing/rate-limits`, `/credits`), Solana cluster reference
(`solana.com/docs/references/clusters`), PublicNode `llms.txt`/terms
(`publicnode.com/llms.txt`), Pocket public RPC docs
(`docs.pocket.network/developers/supported-chains`), dRPC plans/rate limits
(`drpc.org/docs/pricing/*`), Ankr service plans
(`ankr.com/docs/rpc-service/service-plans`), Alchemy pricing, plus a December
2026 comparison of free Solana plans for secondary confirmation of
Helius/Alchemy/Chainstack/GetBlock/Shyft/Tatum/dRPC/Ankr limits.

## 3. Implemented changes (this branch)

All changes keep fail-closed hard safety and EXIT evaluation unchanged.

1. **Learn JSON-RPC batch-incapable endpoints instead of poisoning the pool**
   (`engine/adapter-retry.ts`, `engine/adapter/live/context.ts`,
   `engine/adapter/live/bin-slices.ts`).
   - `isJsonRpcBatchUnsupportedError` classifies Pocket's 400 `-32600 missing or
     empty method field` (and batch-unsupported messages) as an endpoint
     capability gap, not a breaker/rate-limit strike.
   - `rpcCall(..., { requiresBatch: true })` marks that endpoint
     `supportsBatch=false`, rotates once to a batch-capable leg, and never
     trips its breaker or 30 s rate-limit park for that response. Future batch
     calls skip it; individual reads continue using it normally.
   - Test proves the first batch rotates primary→fallback, the next cycle's
     batch skips primary entirely, and single reads keep using healthy primary.

2. **Raise DLMM client LRU bound to cover the active scan set**
   (`engine/adapter/live/context.ts`, `DLMM_CLIENT_CACHE_MAX = 128`).
   - The prefetch chunk follows the same bound, so an 80-pool top-K + watchlist
     warms in one `DLMM.createMultiple` batch and stays warm across cycles
     instead of thrashing two `getMultipleAccounts` calls per evicted pool.
   - Tests: 80-pool scan set stays warm with one batch and zero single creates;
     bound test confirms 129th pool falls back on demand.

3. **Short negative cache for failed mint-authority reads**
   (`engine/adapter/live/market-and-pool.ts`).
   - A failed `getMintAuthorities` outcome is cached for 60 s per mint and
     re-surfaces the identical error (live Token-2022 safety still fails closed,
     paper still fail-open, TA net-amounts still unknown). A success clears the
     failure entry; TTL expiry retries the mint. It does not extend stale
     successes (success cache remains 1 h).
   - This collapses per-pool retry storms on shared mints during 429/outage
     windows. Test updated: repeated failure calls hit RPC once instead of twice.

4. **Cached safety-rejection fast path for positionless pools**
   (`engine/cycle/live-pool-valuation.ts`, `live-program-types.ts`,
   `startup-and-hydration.ts`).
   - For a pool whose previous evaluation was safety-rejected by a
     deterministic pre-runner gate (Token-2022 raw screen or transfer-fee
     screen) and which holds no position, each cycle re-runs the **real safety
     screen** using cached immutable pool metadata (mints/symbols) and fresh
     Data API stats, with adapter-cached mint authorities. If still rejected it
     records the same `[safety] ...` HOLD audit/log/warning and returns without
     `getPoolState` (and therefore without active-bin slice RPC / DLMM rebuild).
     If the pre-runner screen passes (mint changed, config flipped) it falls
     through to the normal full `getPoolState`/quality evaluation, where
     runner-exemption-dependent gates run with the real runner context.
     Runner-dependent rejections (live mint authority, freeze overlay, etc.)
     are never cached by this fast path.
   - Any held position bypasses the fast path unconditionally, so EXIT/range/
     value evaluation is unchanged. Tests prove cycle 2 skips `getPoolState`
     while still recording rejections, and a held position always calls
     `getPoolState` on both cycles.

5. **Opt-in spread RPC pool strategy** (`RPC_POOL_STRATEGY=sticky|spread`,
   default `sticky`; config fields/types/docs/.env.example + context.ts +
   test).
   - `spread` load-balances across all healthy configured primary+fallback
     legs using per-leg pacing (picks the least-waiting healthy endpoint).
     This lets a free-tier box use Solana Labs + PublicNode + Pocket independent
     quotas instead of idling fallbacks until the primary trips.
   - `sticky` remains the default (paid primary behavior unchanged). Auth/quota
     quarantines and legacy 401/402/403 parking are preserved.

6. **Wallet position snapshot cache + Helius `getProgramAccountsV2`**
   (`engine/adapter/live/program-accounts.ts`,
   `engine/adapter/live/wallet-and-positions.ts`).
   - On Helius endpoints, wallet position discovery uses raw
     `getProgramAccountsV2` (1 credit/page, cursor pagination, optional
     `withContext`) through the same metered Connection; unsupported-method/
     params errors fall back to legacy `getProgramAccounts` (10 credits), and
     non-Helius providers always keep the standard web3 call.
   - One wallet-wide position head+tail snapshot is shared by
     `getAllWalletPositions` (reconcile), `getWalletPositionHeads` (external
     close reconcile), and the ATA-reclaim exclusion read for half the scan
     interval (capped at 4 minutes, invalidated and generation-guarded on
     every mutating tx). This collapses 3 `getProgramAccounts` + 2 tail
     `getMultipleAccounts` calls per cycle to one discovery read + tail batch
     (~29 credits saved per 32-pool cycle on V2 vs legacy).

7. **ATA-reclaim wallet-account cache** (`wallet-and-positions.ts`).
   - Empty-ATA rent reclaim no longer pays two `getTokenAccountsByOwner` reads
     every steady-state cycle: the enumerated account list is cached for 10
     minutes and cleared on every mutating tx (each selected ATA is still
     re-checked on-chain before close).

## 4. Expected effect (from measured demand; verify live via wire meter)

| Source | Before (sample) | After code change (expected) |
| --- | ---: | --- |
| DLMM rebuild `getMultipleAccounts` | ~16–24/cycle (LRU 32 < active 50–80) | ~0 steady-state; batch prefetch warm across cycles |
| Mint failure retries | ~5 `getMultipleAccounts`/cycle during outage windows + 500 fail-closed rows/98m | ≤1 per mint per 60 s (1 call shared across all pools) |
| Safety-rejected positionless `getPoolState` | ~29 rejected pools/cycle, each active-bin slice (and possible DLMM create) | 0 pool RPC from cycle 2 onward while rejection persists (still re-audited) |
| Batch 400 rotations to Pocket | 110 / 103 cycles (~1.6k/day) + breaker strikes causing circuit-open cascades | ≤1 per process per batch-incapable endpoint; no breaker strikes |
| Live avg RPC/cycle | 55 | estimate ~25–35/cycle (order-of-magnitude cut; measure 24 h wire meter) |

**Do not treat these as measured live results yet** — the box was read-only for
this task. After deploying, check `wire-bytes` cycle logs and
`audit`/`logs` for `token2022-screen`/all-circuits-open counts over 24 h.

## 5. Recommended free-tier configuration for `prism-new` (no paid keys)

No secrets are printed here; keep `HELIUS_API_KEY` only in `.env` (0600).

Recommended immediately (uses keyless free capacity across independent
providers, no Helius credit burn):

```dotenv
# /root/.config/prism/.env
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
SOLANA_RPC_FALLBACK_URL=https://solana-rpc.publicnode.com,https://solana.api.pocket.network
# Remove any deprecated SOLANA_RPC_FALLBACK_URLS alias too: if it still
# contains a Helius endpoint the loader may merge it into the effective list.
HELIUS_DAS_DISABLED=true
```

```toml
# /root/.config/prism/config.toml (tuning layer)
RPC_POOL_STRATEGY = "spread"
RPC_MIN_INTERVAL_MS = 1000   # ≤1 start/sec per provider per process (Pocket's conservative IP guide)
```

`.env` outranks `config.toml` (process env > `.env` > `config.toml` > DB
sidecar), so remove or update any conflicting `RPC_POOL_STRATEGY` /
`RPC_MIN_INTERVAL_MS` in `.env` (including the `sticky`/`250` defaults shown
in `.env.example`), then verify the effective values with
`prism config show`. All processes on the box share the same public IP quotas:
Pocket is conservatively ~1 request/sec per IP, so run live alone or stagger
the other profiles such that the box collectively starts ≤1 request/sec to
Pocket (1000 ms pacing per process is only safe when it does not overlap other
profiles using that endpoint). Verify the effective fallback list contains no
Helius endpoint.

Notes / options:

- **Do not put the Helius free key into spread rotation.** 1M credits/month is
  far below box demand; `getProgramAccounts` costs 10 credits/call (2/cycle ≈
  864k credits/month by itself) and DAS costs 10 credits/call. Keep the free key
  as an emergency last-resort/manual fallback only (e.g. explicit fallback with
  `RPC_POOL_STRATEGY=sticky` during an outage), or leave it unused for RPC and
  keep DAS disabled.
- **Reduce box-wide load:** pause/consolidate non-essential paper profiles
  (`prism-paper-bin20`, `prism-paper-meme`, `prism-paper-support-range`,
  `prism-paper-symmetric`) while live trades, or stagger them; they share the
  same public per-IP quotas and contributed ~50% of box RPC. If meme stays on,
  raise its `RPC_MIN_INTERVAL_MS` from 100 to at least 1000 and lower top-K,
  and increase its `SCAN_INTERVAL_MS` rather than shortening it.
- **Optional scan-size cuts** if 24 h logs still show pressure:
  `MARKET_SCAN_TOP_K=40–50` / `MARKET_SCAN_MAX_POOLS=50`, keep
  `SCAN_CYCLE_BUDGET_MS=45000` or lower to 20–30 s (held pools always evaluate
  first; new-pool tail is shed).
- **`TX_HISTORY_RECONCILE_ENABLED`:** currently true and configured on
  PublicNode/Pocket; observed history traffic was tiny (~1 call in 98 min), but
  it shares the same public quotas. If not actively relying on missed-position
  backfill, disable it or raise `TX_HISTORY_RPC_MIN_INTERVAL_MS` to 1000.
- **If the operator is willing to create a free account later (no payment):**
  Alchemy Free (30M CU/month, ~15 RPS) or dRPC Free (~2.5M Solana calls/30d,
  25 RPS) are the strongest non-paid keyed options; both require signup/key
  and were not created here. Chainstack Free is disqualified because
  `getProgramAccounts`/`getTokenAccountsByOwner` are paid-only on its free plan.
- If the operator ever revisits Helius Free as primary: only after measured
  live demand is ≤~25k calls/day **and** `getProgramAccounts` is moved off the
  keyed endpoint or cached much less frequently; otherwise credits exhaust
  mid-month and produce 429 fail-closed rows again.

## 6. Remaining risks / not-now follow-ups

- Public endpoints have no SLA, are shared per IP, and may change limits or
  block; the box currently runs multiple profiles from one IP. Our fixes cut
  pressure sharply but do not guarantee zero 429s or zero all-circuits-open
  windows; if EXIT timeliness suffers during simultaneous provider rate limits,
  revisit provider budget (paid key or funded free account) once strategy earns.
- Batch capability is learned per process (one 400 per batch-incapable leg
  after each restart); per-entry batch errors returned with HTTP 200 are not
  yet learned as endpoint capability (existing fallback still works).
- Safety-rejection fast path is in-memory; restarting re-reads each pool once
  (still cached per-mint). Persist/exclude at universe gate is implemented by
  #591 (`engine/universe-safety-exclusion.ts`): deterministic Token-2022 /
  transfer-fee rejections persist a 24h, mint+config-fingerprinted exclusion
  in the metadata table; the market gate rejects such pools before ranking
  (freeing TOP_K slots), `rebuildPoolsToScan` drops positionless excluded
  pools (held pools always bypass), and prefetches skip them — so later
  cycles cost zero pool/mint RPC and zero repeat audits for those pools.
  Transient mint-read failures and runner-exemption-dependent gates never
  persist an exclusion; expiry or an `ALLOW_TRANSFER_FEE_TOKENS` flip forces
  a full re-screen. Residual: pausable/default-state/fee-schedule values can
  change inside the 24h TTL (exclusion still errs toward exclusion, never
  admission), and `prism scan-diag` does not load persisted exclusions.
- `getProgramAccounts` (wallet position-head crawl, ~2/cycle even with no open
  positions) is the main Helius-free-credit blocker and a method some free
  providers restrict; reducing/caching it is a separate follow-up.
- Wire meter blind spot for web3 JSON-RPC batch calls; fix so savings are
  measurable.

## 7. Filed issues for larger/not-now work

See GitHub issues filed from this research (checked open issues first; #584
covers the ops "switch to Helius primary" recommendation, which this note
revises because the free tier is credit-bound; #591 covers static Token-2022
pool dominance):

- [#608](https://github.com/irfndi/prism-liquidity-agent/issues/608) —
  wire-meter JSON-RPC batch counting gap;
- [#609](https://github.com/irfndi/prism-liquidity-agent/issues/609) —
  RPC budget guard / adaptive scan shedding + free-credit accounting
  (`getProgramAccounts` / batch credit costs, per-method routing);
- [#610](https://github.com/irfndi/prism-liquidity-agent/issues/610) —
  ops: isolate/pause paper profiles sharing public RPC IP quotas.

Existing related issues: [#584](https://github.com/irfndi/prism-liquidity-agent/issues/584)
(ops: keyless vs Helius primary — note this research finds Helius Free's 1M
credits/month is insufficient as sole primary unless demand drops sharply and
`getProgramAccounts` credit cost is reduced), and
[#591](https://github.com/irfndi/prism-liquidity-agent/issues/591)
(permanently unsupported Token-2022 pools dominating the active set; this
change removes their repeated `getPoolState` RPC, and #591 adds the persisted
universe-gate exclusion described above).
