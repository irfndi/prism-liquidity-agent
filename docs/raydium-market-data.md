# Raydium read-only market data

Prism is a **Meteora DLMM** trading agent. This integration adds read-only
Raydium market data/discovery so pools such as RBLX/WSOL on Raydium are
observable without adding a trading venue or touching existing execution/risk
behavior.

## Scope and safety boundary

- **Read-only.** The provider performs HTTP GETs only (Raydium API v3 and
  DexScreener metadata), keyless, paced, cached, and fail-open. It cannot sign,
  build, or submit transactions and never reads a wallet key.
- **Observability only.** Raydium pools are never added to `marketScanPools`,
  `launchScanPools`, `poolsToScan`, `trackedPositions`, token-risk candidates,
  risk gates, decisions, or execution paths.
- **Isolated snapshots.** Persisted observations go to the dedicated
  `raydium_pool_snapshots` table (schema v41), NOT `pool_snapshots`. Meteora
  replay, metrics, IL/TVL-drift, TA, and signal evolution read only
  `pool_snapshots`, so Raydium data cannot leak into trading logic. Retention
  uses the existing `SNAPSHOT_RETENTION_DAYS` prune (both snapshot tables are
  pruned; Raydium history has no separate knob).
- **No live config change.** The engine radar is opt-in
  (`RAYDIUM_RADAR_ENABLED=false` by default). The CLI works on demand with no
  flag and no config edits.

## Data fields

The normalized observation (`engine/raydium-market-service.ts`) covers:

- identity/venue/protocol: pool address, protocol `raydium`, venue
  `raydium-amm-v4` | `raydium-clmm` | `raydium-cpmm` (derived from the on-chain
  program id; unknown programs are rejected), raw pool type/tags;
- tokens: mint, symbol, name, decimals, token program, tags (e.g. `hasFreeze`);
- economics: TVL, 24h volume, 24h fees, fee APR, APR, reward APR;
- fee/tick basics: fee rate, trade/protocol/fund fee rates, tick spacing
  (when the payload provides it), dynamic-fee flag, fee-on side, config id,
  market id for AMM v4;
- price/age: native A-in-B price, optional token USD prices and pool age from
  DexScreener when Raydium `openTime` is `0` (live CLMM pools) or absent;
- provenance: `statsSource: "raydium-api-v3"`, `observedAt` timestamp.

### Live-verified provider contract (2026-12-15)

- `GET {RAYDIUM_API_URL}/pools/info/ids?ids=<pool>` returns
  `{ success, data: [pool] }`. Unknown/invalid ids return HTTP 500 with
  `{ success: false, msg }`; this is treated as a provider miss (`null`).
- `GET {RAYDIUM_API_URL}/pools/info/list?poolType=all|concentrated|standard&poolSortField=default|liquidity|volume24h|fee24h|apr24h&sortType=desc&pageSize=N&page=1`
  returns `{ success, data: { count, hasNextPage, data: [pool...] } }`.
  `poolType` accepts `all`, `concentrated`, `standard` (`cpmm`/`clmm` as
  filter values are rejected by the upstream API; CPMM pools appear under
  `standard` with the CPMM program id).
- Example: `7DF8soLq55dX77YJEbr2tAzHqNZ745Fo94zCtqfeYoRJ` resolves to Raydium
  CLMM (`programId CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK`, RBLX/WSOL,
  tick spacing 10, fee rate 0.15%). (Some third-party cards label this pool
  "Raydium AMM v4"; the on-chain program id and DexScreener label are CLMM,
  and the venue is derived from the program id, never from a card label.)
- Pool age enrichment uses DexScreener's keyless
  `/latest/dex/pairs/solana/<addr1,addr2,...>` batch endpoint (`pairCreatedAt`,
  `priceUsd`, `priceNative`), chunked to 30 addresses per request and paced;
  DexScreener failures keep the Raydium observation with null age/prices.
- Requests are paced (Raydium default 1 req/s, DexScreener 250 ms), successful
  observations/list responses cache for 60 s in bounded TTL caches, concurrent
  identical reads are coalesced, and a provider breaker opens after 3
  consecutive failures (30 s Raydium / 60 s DexScreener). No API keys or
  secrets are read or logged.

## Observability surfaces

### CLI: `prism raydium [address]`

On-demand read-only surface (`cli/raydium.ts`):

```bash
prism raydium --top 20                 # top Raydium pools (default poolType=all, sort=default)
prism raydium --top 10 --pool-type concentrated --sort volume24h
prism raydium <poolAddress>            # one pool detail
prism raydium <poolAddress> --json     # machine-parseable JSON
prism raydium --stored --json          # latest snapshots persisted by the engine radar
```

Flags: `--top <n>` (1–100, default 20), `--pool-type
all|concentrated|standard`, `--sort
default|liquidity|volume24h|fee24h|apr24h`, `--stored`, `--json`.
`--stored` opens the local DB read-only (no migrations, WAL switch, or file
mode changes; a missing DB or pre-v41 table returns an empty list without
creating or altering the file) and queries a requested address directly. Live
mode never writes to the DB.

### Engine radar: opt-in snapshot persistence

With `RAYDIUM_RADAR_ENABLED=true` the scan loop calls the injected
`RaydiumMarketService` at most every `RAYDIUM_RADAR_REFRESH_INTERVAL_MS`
(default 300000 ms, clamped min 10000 ms) for the top
`RAYDIUM_RADAR_TOP_K` (default 20, 1–100) pools, persists each normalized
observation into `raydium_pool_snapshots` via
`DbService.saveRaydiumSnapshot`, and logs one `Raydium radar` line with the top 5
pools. The refresh runs after settlement, pool decisions, and finalization (or
after the empty scan-set bookkeeping) so a slow provider call never delays
trading work or counts against the new-pool scan-cycle budget. The daily
snapshot/audit retention pass also runs on the empty-scan path. If the service
is not provided (older test layers) or returns no pools, the refresh is a
warn-only no-op. No scan/launch/market set is modified.

### Service wiring

- `engine/raydium-market-service.ts` exports `RaydiumMarketLive` (wraps the
  module functions in the Effect `RaydiumMarketService` tag defined in
  `engine/services.ts`) plus pure parsers/fetch functions for tests and CLI.
- `engine/program.ts` reads the service through `Effect.serviceOption`
  (same pattern as DexScreener) so existing test layers remain valid; the
  opt-in radar is the only consumer.
- `engine/db.ts` migration v41 creates `raydium_pool_snapshots`;
  `engine/db-service.ts` implements `saveRaydiumSnapshot`,
  `getLatestRaydiumSnapshots` (latest per pool, newest first), and extends
  `pruneSnapshots` to prune both snapshot tables.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `RAYDIUM_RADAR_ENABLED` | `false` | Opt-in read-only engine radar; never trades Raydium. |
| `RAYDIUM_RADAR_REFRESH_INTERVAL_MS` | `300000` | Radar refresh interval (clamped 10000–86400000). |
| `RAYDIUM_RADAR_TOP_K` | `20` | Pools persisted per refresh (1–100). |
| `RAYDIUM_API_URL` | `https://api-v3.raydium.io` | Raydium API v3 base URL override (empty = default). |

`DEXSCREENER_API_URL` (existing) is reused for the DexScreener metadata
enrichment base URL override.

## Limitations and non-goals

- **No Raydium trading/execution.** There is no Raydium position adapter,
  range math, fee accounting, settlement, or signing. This module only
  observes pools and never constructs transactions.
- **No safety verdicts.** Data is market observability only: no blacklist,
  freeze/verified, or rug adjudication is claimed for Raydium. Token tags from
  the Raydium payload are carried verbatim for display, not used as safety
  gates.
- **No tick/OHLCV history.** Tick spacing/fee basics come from the pool info
  payload; there is no per-pool OHLCV or live tick indexing in this change.
- **Age depends on DexScreener for CLMM/zero-openTime pools.** If DexScreener
  fails or is rate-limited, age/USD prices are null while Raydium fields remain.
- **Snapshot table is observability-only.** No compaction beyond the daily
  retention prune; a single row per pool per radar refresh when enabled.
- **Upstream schema drift** is fail-open: a malformed envelope/row is dropped
  and logged, never partially fabricated.
- **Paper-only follow-up (separate module):** `docs/raydium-paper-lane.md`
  documents the opt-in paper-only Raydium CLMM simulation lane
  (`engine/raydium-paper-service.ts`, isolated `raydium_paper_positions`
  table, `prism raydium-paper` report) — still no live Raydium execution.
- **Suggested live follow-up (separate work):** if Raydium trading is ever
  desired, it needs explicit venue selection/config, a Raydium execution
  adapter (CLMM/CPMM/AMM v4), on-chain position accounting/settlement,
  risk-model calibration, and its own tests/formal invariants. None of that is
  enabled or implied by this read-only integration or the paper lane.

## Tests and evidence

- `bench/raydium-market-service.test.ts` — parser/venue/fee/age/DexScreener
  enrichment tests with live-captured fixtures, fetch pacing/cache/coalescing/
  breaker/fail-open tests, and deterministic `fast-check` fuzzing of external
  payload parsing.
- `bench/raydium-radar-e2e.test.ts` — DB round-trip/prune test plus a real
  program-cycle E2E with a fake `RaydiumMarketService`: snapshots persist and
  the Raydium pool never reaches adapter reads, audit decisions, Meteora
  snapshots, or positions; default-disabled and empty-provider fail-open cases.
- `bench/raydium-cli.test.ts` — spawned `prism raydium` subprocess E2E against
  a local fixture server (JSON list/detail/error, human text, `--stored`), with
  a transcript artifact written to `bench/tmp-e2e/raydium-cli.json`.
- Fixtures: `bench/fixtures/raydium.ts` (captured 2026-12-15 RBLX/SOL CLMM,
  SOL/USDC AMM v4, CPMM pool responses and DexScreener pairs).
