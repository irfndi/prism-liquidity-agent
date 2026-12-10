# AGENTS.md

Notes for AI agent harnesses (OpenClaw, Hermes, acpx, custom agents) and OpenCode sessions working in `prism-liquidity-agent`. Read this before editing — several older docs (`README.md`, `CLAUDE.md`, `ARCHITECTURE.md`) describe stale designs (MCP hot path, Chroma, etc.). The current code is the source of truth.

## TL;DR for agent harnesses

You do **not** need to deploy Cloudflare resources — API/Telegram Workers are undeployed (manual-only, no auto deploy). D1/KV/R2/Vectorize **data stays** until exported and verified. You **do** need a Helius API key.

```bash
git clone https://github.com/irfndi/prism-liquidity-agent.git
cd prism-liquidity-agent
bun install

# Optional — only needed for opt-in cloud features (telemetry, D1 feedback, Telegram).
# Setup and dev work without it (local-first).
# prism register

# Required — writes .env and configures the agent
prism setup --non-interactive --helius-key=$HELIUS_KEY

# Start paper trading
prism dev
```

Setup and dev are local-first: no registration required. A registered API
account only owns opt-in cloud features (telemetry, cloud feedback, account
operations); Telegram remains optional.

## Native hybrid (direction)

Design of record: `docs/plan/2026-09-18-rust-bend-hybrid.md` (+ follow-ups in `docs/plan/`).

- **Rust host + Bend kernels + temporary TS engine** — TS (`engine/`, `cli/`, `bench/`) stays source of truth until parity is green. **No Cloudflare** compute; local-first product path.
- **Local-first setup**: no register/cloud account required; Helius key (+ optional Jev key) in `.env`.
- **Bend workflow**: `bend guide` for stdlib surface, encode invariants in `native/bend/LAWS.bend`, run `bend PROOF.bend` before commit, parallelize where safe.
- **Jev (TypeSafe) is soft-only**: calibrated probabilistic gates; deepen only on measured expectancy lift; never overrides hard EXITs/LAWS.
- **Box ops**: one binary, many profiles (`~/.config/prism-*`); measure CPU/RSS after every deploy.
- **Cloudflare data (D1/KV/R2/Vectorize) stays** until exported and verified — never destroy in this wave.

## Commands

`package.json` is the source of truth for scripts (`bun run <script>`); CI
(`.github/workflows/ci.yml`) is the source of truth for what gates a merge.

```bash
bun install
bun run lint          # tsc --noEmit + oxlint
bun run format        # oxfmt --write
bun run test          # vitest (REQUIRES Bun)
bun run verify        # full gate: toolchain, lint, format, tests, Bend, TLA+
```

`bun run dev` runs `engine/index.ts` directly and is guarded: use `prism dev`
(or `bun cli/index.ts dev`) instead. `PRISM_ALLOW_DIRECT=true` overrides the guard.
Cloudflare and `mcp-server` are separate Bun/Node subprojects with their own
`package.json`; `cloudflare/README.md` and `mcp-server/README.md` cover them.

## Runtime architecture

### Entry points

- `engine/index.ts` — short bootstrap that imports `run-engine.js` and blocks accidental direct execution.
- `engine/run-engine.ts` — loads config, sets up error reporting, redirects stdout/stderr to `logs/engine.log`, and runs `program` with `buildLayer(config)`.
- `engine/program.ts` — the main scan loop and decision logic. It is a single large `Effect.gen` block.
- `cli/index.ts` — Commander program that registers all subcommands.

### Effect-TS service wiring

All engine side effects are exposed through `Context.Tag` services defined in `engine/services.ts`.

To add a service:

1. Define the API in `engine/services.ts` as a `Context.Tag` class.
2. Implement `YourServiceLive` in a new `engine/your-service.ts` returning a `Layer`.
3. Add it to the `AllServices` union and to the `Layer.merge` chain in `engine/program.ts` `buildLayer()`.
4. Consume it with `yield* YourService` inside the `Effect.gen` block.

Do not import service implementations directly in program logic. `Layer.provide` is used where cross-layer dependencies exist; `Layer.merge` does **not** resolve cross-layer dependencies.

### Decision loop (per cycle, per pool)

1. `adapter.getPoolState` + `adapter.getBinArray` fetch on-chain data (real per-bin reserves via `dlmm.getBinsAroundActiveBin`). Pool tvl/volume/fees are then resolved through a **four-tier source pipeline** and tagged with the winning `statsSource`: **(1) datapi** — `meteoraDatapi.getPoolData` overlays real TVL/volume/fees from the Meteora Data API (`statsSource: "datapi"`; the ONLY source of safety signals — blacklist/freeze/verified/farm); **(2) dexscreener** — when datapi returns null and `DEXSCREENER_ENABLED !== false`, `getDexscreenerPoolStats` overlays real 24h volume (`volume.h24`) and liquidity TVL (`liquidity.usd`) from DexScreener's keyless public API (`statsSource: "geckoterminal"`, the shared measured-secondary tag); **(3) geckoterminal** — when datapi and dexscreener return null and `GECKO_TERMINAL_ENABLED !== false`, `getGeckoPoolStats` overlays real 24h volume (`volume_usd.h24`) and reserve TVL (`reserve_in_usd`) from GeckoTerminal's keyless public API (`statsSource: "geckoterminal"`); **(4) heuristic** — the adapter's `tvlUsd × modeled-turnover` fabrication (`statsSource: "heuristic"`), the last-resort safety net for total API outage. Any tier that 404s/429s/times out/fails-to-parse falls through to the next (gecko returns null on every failure, one warning per fetch). GeckoTerminal's own `pool_fee_percentage` is **null for every concentrated-liquidity pool** (live-verified 2026-07-22 across meteora/orca/raydium-clmm/pancake/raydium-v4), so gecko `fees24hUsd = realVolume × baseFeeRate` where `baseFeeRate = 0.0025 + binStep/1e4` is the pool's binStep-derived base fee (the same model the adapter uses) applied to REAL volume. Gecko stats are therefore a measured volume/TVL overlay with a MODELED fee: `hasMeasuredVolume(metrics)` treats gecko as real, but `hasMeasuredFees(metrics)` stays false and every fee/IL consumer skips the modeled ratio — see step 3 for the full known-flag split and the modeled-ratio exclusion from every ENTER gate. Data-API-exclusive safety signals stay null under either secondary source and the screener's fail-open null handling is unaffected. DexScreener and gecko are consumed through their Effect `Context.Tag` services (thin live layers wrapping the HTTP clients) symmetric with `meteoraDatapi`, with request pacing and provider breakers kept at the HTTP-client layer.
2. Safety screening early-rejects the pool with a recorded rejected decision + audit + warning: (a) **Blacklist gates, never exempted** — Data API `is_blacklisted=true` → reject; `blacklist.checkPool` hits the token or deployer blacklist → reject. Both stay fail-closed and are NOT exempted by the stablecoin allowlist or the token-risk overlay (the mint authority from `adapter.getMintAuthorities` doubles as the deployer fallback for `checkPool`). (b) **Freeze gate + stablecoin allowlist** — a leg is freeze-enabled when the Data API reports `freeze_authority_disabled=false` OR the on-chain freeze authority is set; every freeze-enabled leg is **exempt** when its mint is in `STABLECOIN_MINTS` (default USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, USDT `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`, PYUSD `2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo`; `STABLECOIN_MINTS=""` disables the allowlist entirely). (c) **Token-risk overlay for untrusted freeze legs** — an untrusted freeze-enabled leg consults the token-risk overlay (lazy: only when `JUPITER_TOKEN_RISK_ENABLED` and a leg actually needs adjudication): Jupiter `audit.isSus` → reject is checked FIRST, before any exemption (aggregated RugCheck+Blockaid — the only hard reject the overlay drives; a Jupiter-flagged token is rejected even if the Data API or Jupiter verifies it elsewhere), then Data API `is_verified` → exempt, Jupiter `isVerified` → pass, unknown → `FREEZE_SMART_SCREENING=true` passes the pool to the quality pipeline (warning memory + audit note) or strict reject otherwise with an actionable config hint. The pool is rejected only when an untrusted leg has freeze enabled and neither the allowlist nor the overlay clears it. Positive signals fail closed; transport/IO errors (blacklist load, RPC metadata fetch, Data API down, token-risk fetch) fail open with a warning and leave the decision unchanged.
3. `strategy.computeMetrics` produces pure metrics (fee/IL, volume authenticity, bin utilization, TVL velocity vs the previous `pool_snapshots` row). Metrics whose inputs are unavailable are reported as explicit "unknown" (`hasMeasuredVolume(metrics)` / `hasMeasuredFees(metrics)` / `binUtilizationKnown` on `PoolMetrics`); unknown metrics skip their pre-filter/EXIT gates with a warning and block ENTER (fail-closed), never fabricate 1.0. The known flags SPLIT by what each source actually measures: `hasMeasuredVolume(metrics)` is true exactly when `isMeasuredStatsSource(statsSource)` (datapi OR the shared geckoterminal secondary tag — DexScreener/GeckoTerminal — all publish REAL volume/TVL), but `hasMeasuredFees(metrics)` is **datapi-only**: fees are measured ONLY from the Data API's real per-pool fee data, while secondary-source fees are a binStep base-rate MODEL on real volume (`pool_fee_percentage` is null for every CL pool). Consequently the modeled secondary-source ratio is EXCLUDED from every consumer — the `fee/IL < 0.5` EXIT, the `[fee-il-gate]` hard ENTER floor, the ×1.5 ENTER candidate requirement, the `weightedEntryScore` fee term, and paper fee accrual all **skip it rather than acting on it** — and under `statsSource: "heuristic"` (fabricated volume AND fees) BOTH flags are false so neither volume nor fee gates act on fabricated numbers — a made-up-low ratio neither forces an exit nor blocks entry. Exclusion, not directional trust: the Data API exposes per-pool `baseFeePct`, so the generic `0.0025 + binStep/1e4` model can OVERSTATE a pool's real base fee — the modeled ratio can OVERSTATE economics — so it gets no vote in EITHER direction. A high-quality secondary-source pool can still ENTER via the volume candidate path on the MEASURED conditions (its volume IS real), with the fee signal absent (neither helps nor hurts). The volume-authenticity fee-rate-band component is skipped when fees are unmeasured (`checkVolumeAuthenticity(pool, feesMeasured = statsSource === "datapi")`): the generic fee model exceeds the 2% upper band for high-binStep pools (binStep > 175) and would otherwise subtract its 0.2 penalty from REAL volume authenticity — so under either secondary source only the real volume/TVL-ratio and low-TVL-wash components score, and the modeled fee rate cannot push a healthy pool under the strict `volumeAuth > 0.8` ENTER gate or into a volume-authenticity EXIT. `binUtilizationKnown` is source-independent (on-chain bins). The `[fee-il-gate]` ENTER skip under heuristic does not admit the pool: the volume candidate gate requires `hasMeasuredVolume(metrics)`, so a heuristic pool still cannot enter (it is held, not rejected for a fabricated ratio).
4. Pre-filter skips pools below `MIN_POOL_TVL_USD`, `VOLUME_AUTH_THRESHOLD` or `MIN_BIN_UTILIZATION`.
5. `memory.getRelevantContext` recalls recent warnings/patterns (errors swallowed).
6. Decision rules evaluate per position, in order: `EXIT` → `REBALANCE` → `HOLD`, then at most one `ENTER` per pool. Deterministic `EXIT` conditions (TVL drop, low fee/IL, volume authenticity, volatility gate, trailing stop) only fire for pools with a tracked position — positionless pools take the ENTER/HOLD path only. Pool-level EXIT triggers exit every position on the pool; the trailing stop, OOR tracking and REBALANCE evaluation run independently per position (see Multiple positions per pool). An OOR or low-yield EXIT puts the pool behind a re-entry cooldown (`OOR_COOLDOWN_MS`, escalating to `REPEAT_OOR_COOLDOWN_MS` after repeated OOR exits); with `FEE_DENSITY_COOLDOWNS` on, the low-yield cooldown is linearly interpolated between the static `OOR_COOLDOWN_MS` and `FEE_DENSITY_COOLDOWN_MIN_MS` by the Data-API-measured fee density (`fees24hUsd / tvlUsd` per day), so high-fee-density pools re-enter sooner while thin pools stay cooled down — modeled (DexScreener/gecko) and fabricated (heuristic) fees are excluded, and the duration falls back to the static cooldown whenever measured fees are unavailable.
7. `risk.evaluate` gates execution per decision: `EXIT` is always approved first (capital protection beats the confidence gate), then the confidence gate and remaining structural checks. `HOLD` skips risk evaluation entirely (it executes nothing; rejections used to spam warning memory and suppress the good-HOLD branch). Portfolio value for the drawdown/allocation/size gates is `walletBalanceUsd + Σ openPositions.currentValueUsd`; the per-pool gates measure the pool's AGGREGATE exposure across all its positions.
8. `audit.recordDecision` logs every decision (errors swallowed).
9. Execution updates the in-memory `trackedPositions` Map (keyed by position identity, not pool address) and persists to SQLite via `db.savePosition`. EXIT soft-closes the targeted row via `db.closePosition(positionId, …)` (sets `closed_at` + `realized_pnl_usd`, row kept for history). An unknown close stays tracked as pending exposure until chain resolution; chain absence closes the retained row with `realized_pnl_usd = NULL`. `db.deletePosition` is reserved for true cleanup (stale paper rows and identity replacement).

### Market-scan mode (universe-driven trading, no manual watchlist)

When `MARKET_SCAN_ENABLED=true`, `WATCHLIST_POOLS` becomes an OPTIONAL manual overlay: the engine continuously scans the Meteora universe and trades the best pools without any whitelist.

- **Universe refresh** (`MARKET_SCAN_REFRESH_INTERVAL_MS`, default 30 min): `adapter.discoverPoolsTopPages` fetches the top-N pages (`MARKET_SCAN_UNIVERSE_PAGES`, default 3) on BOTH axes (TVL-desc + fee/TVL-desc, deduped; `MARKET_SCAN_UNIVERSE_SORT=fee` keeps the single-axis fee fetch) in one call — no rotating-page semantics, no 50-row slice. A fetch merging <50% of the previous fetch (partial page failures isolate to `[]` in the adapter) keeps the last ranked set instead of silently truncating the universe.
- **Market gate** (`engine/market-gate.ts`, pure): admits pools by TVL (`MARKET_SCAN_MIN_TVL_USD`), annualized fee APR (`MARKET_SCAN_MIN_FEE_APR`, fees24h×365/tvl×100), volume turnover (`MARKET_SCAN_MIN_TURNOVER`/`MAX_TURNOVER`, defaults 0.02–50x, guard against dead/wash pools), bin-step band (`MARKET_SCAN_MIN_BIN_STEP`/`MAX_BIN_STEP`), and a token-safety pre-filter (verified/freeze-disabled/holders via the Data API list payload — stablecoins and SOL always pass; metadata absent fails open). Ranked by the STABLE fee APR (min across fee/TVL windows — the admission spike guard's basis; 24h fees at half credit when <2 windows are usable) × a liquidity factor capped at 1.0 (no depth bonus above ~$1M TVL — production data shows >$500k pools are breakeven churn at our sizes). The raw 24h `feeAprPct` is still carried on the rank for consumers that need it.
- **Active set**: the top-K (`MARKET_SCAN_TOP_K`, capped by `MARKET_SCAN_MAX_POOLS`) are rebuilt into `marketScanPools` every refresh; `rebuildPoolsToScan()` assembles the per-cycle scan set = watchlist ∪ market top-K ∪ eligible autonomous candidates ∪ fallen-angel candidates ∪ held-position pools (exits never stall). Pools that stop qualifying drop out next cycle.
- **Trade execution**: market pools are NOT gated by candidate eligibility — they flow straight into the per-pool scan loop where the FULL existing gate chain runs before any ENTER (blacklist/freeze/token-risk, metrics, pre-filter, fee/IL, volume auth, bin utilization, risk gates, allocation). The ENTER "unmanaged pool" guard accepts `marketScanPools`; idle-redeploy and per-cycle reconcile include them too.
- **Candidates**: when `autonomousTokenMode != off`, the ranked market pools also feed the existing `token_candidates` lifecycle (health scans → eligible) for observability.
- **Cadence**: `SCAN_INTERVAL_MS` bounds decision frequency; a 60 s interval with `MAX_OPEN_POSITIONS` raised enables high-frequency in/out (hundreds of round-trips/day) once capital supports it. Cycle duration grows with the active set — keep `MARKET_SCAN_TOP_K` in the tens for sub-minute cycles.

### Market-runner lane (high-yield rotation, paper-first)

When `MARKET_SCAN_RUNNER_ENABLED=true`, a market-scan pool whose **measured** (datapi) fee APR clears `MARKET_SCAN_RUNNER_MIN_FEE_APR` (default 500%) enters with the **LAUNCH posture** — time-boxed, dip-anchored below-market band, 0.25 drawdown stop, scale-in — instead of the flat normal posture. The engine then holds HIGH-YIELD pools (memecoin runners at 1,500-10,000% APR) rather than flat majors. Classification is measured-only (`pool.statsSource === "datapi"`): modeled secondary/heuristic fees never route a pool into the runner posture (same exclusion as paper fee accrual). Runner entries carry `positionMode: "launch"` so the launch lifecycle (timebox/decay/drawdown/scale-in) governs them, and they consume the launch cap.

**Drift-aware admission.** The runner lane is drift-gate-exempt at the generic ENTER gate (the dip-ladder fills ON dips by design), but it enforces its OWN drift floor: `MARKET_SCAN_RUNNER_MIN_DRIFT_BINS` (default `-8`, mirroring the normal-lane `MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS`) rejects a runner whose net active-bin drift sits below the floor with an audited `[runner-drift-gate]` decision — a sustained decliner is never admitted even when its APR is enormous (the 2026-08 field incident: the lane bought a pool already bleeding for hours at −20 bins and tripped the daily drawdown pause). Unknown drift (no bin history) fails OPEN — it cannot prove a decline, so a cold-start pool still qualifies; `0` disables the floor. The floor lives in `isMarketRunnerPool` (`engine/market-runner.ts`), so the drift-exempt bypass can no longer admit a pool the normal lane would have rejected.

**Persistence gate.** Runner admission AND rotation superiority must persist across `MARKET_SCAN_RUNNER_CONFIRM_CYCLES` (default 2) consecutive above-floor APR observations — a per-pool observation ring (`aprob:<pool>` in the metadata table, newest-first, max 4, stale-gap-aware, MEASURED (datapi) observations ONLY — a modeled gecko APR never satisfies the persistence proof). A single-cycle fee spike never qualifies a pool (rule: meaningful fee production across multiple consecutive observations).

**Net-fee rotation.** When the portfolio is full (`MAX_OPEN_POSITIONS`) and a market runner is available, `MARKET_SCAN_ROTATION_ENABLED` exits the **lowest-APR held position** (confidence 1) when the runner's NET APR ≥ the worst held NET APR × `MARKET_SCAN_ROTATION_APR_MULT` (default 5). Both sides are discounted by their capture share (position size vs pool TVL — small entries on deep pools collect a fraction of the headline APR), conversion cost (`FEE_CAPTURE_CONVERSION_COST_PCT`) and harvest cost (`FEE_CAPTURE_HARVEST_COST_USD`) via `engine/fee-capture.ts` — the comparison is size-aware and deliberately conservative. The exit is deterministic and the ENTER is consumed the same cycle (no exit-and-reenter in one pass); the freed slot admits the runner next cycle. **Rotation arm** (`MARKET_SCAN_ROTATION_ARM_MS` TTL, `rotarm:<pool>` in metadata): the EXIT executes only while the arm is fresh AND the runner still qualifies — cancel-and-preserve when the challenger evaporated (`[rotation-canceled]` warn, incumbent kept). Held positions whose APR is unmeasured (zero/unknown) are never rotation targets — fail-closed, a fabricated low APR must not sell a real position. Defaults are OFF (paper-first); the paper instance enables the lane.

### High-frequency rotation (200-300 positions/day)

The engine is not position-count-limited by code: `MAX_OPEN_POSITIONS` has a default of 3 but **no upper clamp** (`validatedNumber` clamps upward only when a max is passed), so 10-30 concurrent positions are configurable today; the risk/allocation gates are config-driven. What throttles rotation is a set of conservative defaults plus RPC cost — the fast-churn profile:

| Setting | Default (slow) | Fast-churn value |
|---|---|---|
| `SCAN_INTERVAL_MS` | `600000` (10 min) | `10000`-`60000` (min 10 s) |
| `MAX_OPEN_POSITIONS` | `3` | `10`-`30` (no upper clamp) |
| `MAX_ENTRY_SIZE_USD` | `500` | `2000`+ (per-position cap) |
| `OOR_COOLDOWN_MS` | `14400000` (4 h) | `0` |
| `REPEAT_OOR_COOLDOWN_MS` | `43200000` (12 h) | `0` |
| `FEE_DENSITY_COOLDOWNS` | `true` | `false` (or keep — floor is configurable to 0) |
| `MIN_REBALANCE_INTERVAL_MS` | `86400000` (24 h) | `0` |
| `TRAILING_STOP_CONFIRM_CYCLES` | `2` | `1` |
| `MARKET_SCAN_TOP_K` / `MAX_POOLS` | `30` / `60` | `100`-`200` / `200`-`500` |
| `MARKET_SCAN_MIN_FEE_APR` | `25` | `25`-`50` (hot pools only) |

Systemic constraints, not config: (1) **RPC budget** — ~4-8 calls per pool per cycle (pool state, bins, positions, value marks, wallet, prices); 60 pools @ 60 s ≈ 4-8 RPS is fine on Helius paid tiers, 500 pools @ 10 s ≈ 100-200 RPS breaks standard tiers — active set × interval is the real scale equation; (2) **exit-and-re-enter on the same pool is blocked in one pass** (re-entry next cycle, 1 ENTER per pool per cycle); (3) the ENTER quality gates (volume auth > 0.8, fee/IL ≥ 1.2, bin utilization, token-risk) reject most pools most cycles — throughput = pools passing gates × cycles/day, so a high `MARKET_SCAN_MIN_FEE_APR` matters more than raising caps; (4) sync advisor mode serializes the cycle (see Agent runtime overlay — use the async `/propose` queue for high throughput). The `Scan cycle complete` log reports session rotation metrics (`rotation.entriesExecuted`, `rotation.exitsExecuted`, `rotation.avgPositionAgeMin`) so throughput is measurable.

### Wallet balance (walletBalanceUsd)

`walletBalanceUsd` is a **per-cycle chain reconciliation**, not an incremental ledger. It is read **once at the top of `runScanCycle`** (before the per-pool loop) in `program.ts` and reused for every pool's risk/sizing context in that cycle — a transient read never fails an individual pool, and one cycle shares one consistent figure for `portfolioValueUsd = walletBalanceUsd + Σ openPositions.currentValueUsd` and the `min(walletBalanceUsd * 0.5, …)` size cap.

- **What it counts (live):** native SOL lamports (`getBalance`) plus **every SPL token account the wallet holds across BOTH the Token Program and Token-2022** — two unfiltered `getParsedTokenAccountsByOwner` reads, zero-amount (rent-only) ATAs skipped, amounts accumulated per mint. This includes wSOL ATAs (distinct storage from native SOL, so no double-count) and the pool-token residues / single-sided-entry leftovers / reward mints the old SOL+USDC-only read left invisible.
- **Valuation is fail-closed:** all discovered mints plus native SOL are priced in ONE batched `fetchTokenPrices(allMints, { useFallback: false })` (Jupiter accepts the csv; the price chain handles caching). A token with **no resolvable USD price is SKIPPED** with a one-time-per-process warn — there is deliberately **NO fallback price** in the wallet path (the old hardcoded `$165` SOL fallback is how a SOL-heavy wallet over-reported by ~$27). Shrinking the measured portfolio only pauses new entries; EXITs stay free and sizing keeps its own min floor, so capital is protected. An RPC/parse error in the read fails the Effect (the caller degrades).
- **Live read failure degrades, never fails a pool:** on a failed wallet read the cycle reuses the last known value (stale) with **one** `console.error` warn for that cycle, and keeps evaluating every pool. Paper mode (and walletless live) uses `config.paperPortfolioUsd` and never touches the chain read. The previous per-pool "live + no EXIT pending + read failed → fail the pool" branch is removed.
- **Post-attempt refresh:** after any live ENTER/EXIT attempt, including a failed or unknown result, the cycle re-reads the wallet before sizing later pools. A failed re-read blocks further entries for that cycle. An unknown close also blocks further entries even when the re-read succeeds, because returned cash and retained pending exposure may overlap until chain resolution.
- **Cache + invalidation:** the 30s adapter cache (`cachedWalletBalance`) is invalidated after every mutating tx and on every `enterPosition` / `exitPosition` attempt, including broadcast/confirmation failure. `enterPosition` still invalidates **AFTER** a successful `confirmTransaction` before measuring entry overhead — invalidating too early re-fills the cache with the pre-tx balance — and an `ensuring` invalidation covers every failure path.

### Batch wallet-reserve gate (SOL-funded entries, issue #170)

In SOL-funded mode (autonomous `canary`/`live`), entries buy pool-token deficits with native-SOL swaps. Without a batch-level check, the first 1-2 swaps of a qualifying batch drain the wallet and every later entry fails `INSUFFICIENT_BALANCE_AFTER_SWAP` → `consecutiveExecutionFailures` trips the `execution_failures` safety pause → the whole agent pauses (zero fees earned during the pause, repeat-cycle re-pause). The gate:

- **Per-cycle SOL budget:** read once at the top of `runScanCycle` via `adapter.getNativeSolBalance()`; `freeEntrySolLamports` = wallet SOL − `GAS_RESERVE_LAMPORTS` (the gas reserve is never spendable). A failed read leaves the budget UNKNOWN and the gate skips entries fail-closed — never commit SOL the engine cannot confirm exists. Refreshed from chain after every live ENTER/EXIT attempt (a failed ENTER may still have landed a partial prep swap; an EXIT may return SOL), failing closed to 0 on read failure.
- **Per-entry estimate** (`estimateEntrySolLamports` in `engine/entry-sol-budget.ts`): the existing `MIN_SOL_FOR_ENTRY_LAMPORTS` (0.18 SOL) per-entry floor (gas + rent + ATA + priority fee) plus the SOL-funded portion of the position size (`× 1.01` slippage buffer; the whole entry in solFunded mode, else the pool's SOL leg half) plus the `SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS` wSOL-wrap buffer when the pool has a native-SOL leg. Over-estimating is safe — the gate only skips. The USD→lamports conversion keys off the **live SOL price** (conservatively floored at `config.solPriceUsd` — a lower price prices the same USD at more lamports), read once per cycle alongside the balance; a failed live-price read fails closed like a failed balance read. Practical consequence: the per-entry requirement is `0.18 + 0.05 (wrap) + size × 1.01 / SOL price` SOL, so it scales with BOTH the entry cap and the SOL price rather than being a fixed dollar floor — ≈0.42 SOL ≈ $44 at a $20 cap with SOL at $105, ≈0.30 SOL at a $5 cap, but ≈0.35–0.9 SOL when the cap is raised toward the $500 default. There is no universal "you need $X" number: compare free SOL against the formula for the configured cap. A wallet that cannot fund even one entry has all entries skipped — the correct fail-closed outcome, not a pause. Top up SOL, lower `MAX_ENTRY_SIZE_USD`, or raise the wallet before autonomous mode funds entries.
- **Skip, never fail:** an ENTER that does not fit the budget is SKIPPED with an audited `[wallet-reserve]` decision (riskResult `approved: false`) + warning memory; an applied agent proposal follows the failed-execution contract (retained for retry next cycle). It is **not** counted as a pool failure and does **not** arm the entry-failure backoff (the pool re-qualifies next cycle) — capacity-limited skips can never trip the `execution_failures` pause. The gate runs in the in-slot ENTER tail (after risk approval, before `executeLive`) and in the idle-redeploy pass's live path.
- **Pause-breaker exemption (SOL-funded mode only):** in `solFundedEntryMode`, an ENTER failing with a funding-condition error (`isInsufficientTokenBalanceError`: insufficient token balance / `INSUFFICIENT_USDC_BALANCE` / `INSUFFICIENT_BALANCE_AFTER_SWAP` / insufficient SOL) is treated as capacity-limited — it does not increment `consecutiveExecutionFailures` nor `cycle.poolsFailed` (the existing 30min-6h entry-failure backoff still arms). The `execution_failures` pause fires only on genuine swap/execution errors. Plain live (USDC-funded) mode is NOT exempted: the batch gate does not run there, so funding failures keep their pause-breaker teeth.
- **Ordering:** the existing scan order already funds the highest-APR qualifiers first in market-scan mode (`marketScanPools` is inserted in `feeAprPct × liquidityFactor` rank at refresh — this PR adds no re-sorting), so the budget is spent on the best pools before lower-ranked ones are skipped; watchlist pools (user-approved) scan before the market universe by design.

### Position persistence

`trackedPositions` is only an in-memory cache, keyed by **position identity** (`PositionRecord.positionId`): the on-chain position pubkey for live positions, a stable synthetic `paper-<pool>-<uuid>` id for paper positions. At startup `program.ts` loads active rows plus durable pending-close rows into the Map by `position_id`, and every state change (ENTER, EXIT, REBALANCE, trailing-stop update, fee claim) is written back to SQLite per position row. `getAllPositions` excludes rows with `paper_exited_at`, `closed_at`, or `close_pending_verification_at` set; pending rows are restored separately so they still count as exposure and capacity. History queries (`getClosedPositions`) return closed and paper-exited rows. Every per-position DB method (`getPosition`, `closePosition`, `markPaperExited`, `deletePosition`, `updatePositionValue`) takes the position id — pool addresses are no longer unique keys.

### Multiple positions per pool (Wave 10)

DLMM natively supports many positions per pool (a tight+wide range pair is a normal power-user strategy), and so does Prism: a pool may hold up to `MAX_POSITIONS_PER_POOL` positions (default 2; set 1 for legacy single-position behavior), and `MAX_OPEN_POSITIONS` still caps total open positions portfolio-wide.

- **Key model.** The `positions` table is keyed by `position_id` (migration v18 rebuilds the table; live rows keep their pubkey, legacy paper rows get `paper-<pool>` synthetic ids). `position_events` gained a `position_id` column (backfilled from `position_pubkey`) so lifecycle events stay attributable per position, paper included.
- **Risk gate 2 rework.** The old duplicate-pool guard ("Already holding position in pool — use REBALANCE instead") is replaced by the per-pool position-count cap: ENTER is rejected only when the pool is at `MAX_POSITIONS_PER_POOL`. Per-pool exposure is bounded by the allocation framework across the SUM of that pool's positions: `evaluatePerPoolAllocation` and risk gate 6 both compute `poolCap = maxPerPoolAllocationPct × portfolioValue − Σ poolPositions.currentValueUsd` and cap/reject the proposed size against the remaining headroom.
- **Decision loop.** `evaluatePool` returns one decision per held position plus at most one ENTER per pool-cycle. The ENTER slot is skipped when any position of the pool exits in the same cycle (never exit-and-reenter in one pass). `AgentDecision.positionId` carries the target position through risk evaluation and execution; untargeted EXIT/REBALANCE decisions resolve to the pool's single position or fail closed when ambiguous.
- **Reconcile.** `reconcilePositions` matches on-chain positions to rows by `position_pubkey`: a tracked live position missing from the wallet's authoritative on-chain set is closed with `realized_pnl_usd = NULL` and a resolution event, while its ledger row is retained; range drift syncs onto the record with the same pubkey; a newly discovered on-chain position on a watched pool adds a new row (a second position on an already-tracked pool is discovered, not skipped). Data API fallback is add-only and never closes or removes a row.
- **Events & alerts.** `position_events` rows carry both `pool_address` and `position_id`; per-position flows (OOR tracking, range-consumption warnings, fee claims, exits) target the right row. Telegram alert cooldowns key on `type + pool + positionId` for position-originated alerts so two positions on one pool throttle independently.
- **CLI.** `prism portfolio` and `prism portfolio history` list every position individually, each labeled with a `Position:` identity line (pubkey or synthetic id); summaries aggregate across all positions. `prism status` is unchanged in shape.

### PnL accounting

Each position row carries `entry_price_usd` (pool `currentPrice` at ENTER), `entry_amount_x_usd` / `entry_amount_y_usd` (USD value of each leg at entry — 50/50 for a two-sided entry, full-size/zero for a single-sided entry, as executed and reported by the adapter), `cumulative_fees_claimed_usd`, `closed_at` and `realized_pnl_usd`. Every lifecycle transition also appends to the append-only `position_events` log (`ENTER` / `EXIT` / `REBALANCE` / `CLAIM` / `COMPOUND` with value, fees, price and metadata — ENTER metadata records `depositMode` and `strategyShape`).

`depositedUsd` is the cost basis. Auto-compounded fees become new cost basis when redeposited (they were already counted in `cumulative_fees_claimed_usd` when claimed, so total-PnL math stays continuous); `currentValueUsd` and `highestValueUsd` adjust in lockstep via `applyCompoundToCostBasis` in `engine/pnl.ts` so PnL is not distorted. `highestValueUsd` tracks the trailing-stop EQUITY peak (mark + banked fees/rewards net of recompounded amounts — `trailingEquityUsd` in `engine/cycle/launch-helpers.ts`), so the trailing stop and launch drawdown measure drawdown on the same stock the loss-cap uses; the fee-blind mark-only peak crystallized round trips on fee-positive positions. Launch-mode positions are exempt from the generic trailing stop (the launch lifecycle's own drawdown owns their downside — a dip-anchored runner sits underwater by design pre-fill). Pure analytics live in `engine/pnl.ts`: unrealized PnL = `currentValueUsd + cumulativeFeesClaimedUsd + cumulativeRewardsClaimedUsd − depositedUsd` (rewards added in Wave 8 — see Farm rewards); HODL benchmark = `entryAmountXUsd × (currentPrice / entryPrice) + entryAmountYUsd`; fee APR = fees / cost basis annualized by position age (fee-pure — never includes rewards); time-in-range is approximated as `1 − (current OOR stint / age)` (recovered past stints are not tracked and count as in-range time — a documented overestimate).

**Both sides of realized PnL must be LIKE-MEASURED.** The exit measures the whole wallet delta (principal + swept fees + the **rent refund** for the position, its bin arrays and its ATAs); the entry therefore measures the same delta and stores the gap beyond the deposit in `entry_overhead_usd`. The exit subtracts it (`netWithdrawnUsd`) before realized is computed. Do not "simplify" this away: from 2026-08-09 (#205) to 2026-11-26 the exit measured the delta while the entry recorded only `positionSizeUsd`, so **every clean close booked ~0.045 SOL of refunded rent as profit** (+16% on a $20 position). That inverted the sign of the ledger and disarmed `REALIZED_PNL_HALT`, `POOL_PNL_KILL_SWITCH`, rule attribution and the agent overlay for three months. `prism audit-pnl` re-derives every close and fails on drift; `entryOverheadUsd === null` on a live close after 2026-08-09 means the row's realized value is gross of rent and must be treated as unknown (`--apply-rent-backfill` voids it to NULL).

Positions opened before migration v16 have NULL entry fields: analytics and the CLI degrade gracefully (no HODL benchmark / IL-vs-HODL — shown as `n/a` — and PnL falls back to the legacy `currentValueUsd − depositedUsd` model). The CLI surfaces all of this in `prism portfolio` (per-position + totals), `prism portfolio history` (realized PnL from `closed_at` rows) and `prism status`; the current price for the HODL benchmark comes from the latest `pool_snapshots` row. A zero entry leg is **not** NULL: single-sided entries produce a HODL benchmark from the held leg alone (`entryAmountXUsd × price ratio + 0`, or flat `entryAmountYUsd` for a Y-only entry).

**Realized PnL is computed from the exit withdrawal, not a mark.** `adapter.exitPosition` snapshots the position immediately before the close batch and returns the withdrawn/pending-fee atomics (principal + unswept fees via the `*ExcludeTransferFee` variants) plus a mint-based USD valuation; the live EXIT realizes `realized = withdrawnUsd (incl. unswept fees + recompounded) + PRIOR cumulativeFeesClaimedUsd + cumulativeRewardsClaimedUsd − depositedUsd`. The exit sweep is credited into `cumulativeFeesClaimedUsd` / `cumulativeRewardsClaimedUsd` AFTER that computation (a `fee_claims` row + CLAIM event tagged `metadata.kind = "exit_sweep"` / `"exit_sweep_reward"`) — only for fee-APR / display / event continuity, never as a realized input — so recompounded fees (in both the withdrawal and the basis) and prior claims each count exactly once across every `FEE_DESTINATION` mode. **Live close costs are then debited:** `withdrawnUsd` is a mint-priced valuation taken BEFORE the tokens are swapped back to quote, so `liveCloseCostsUsd` (`engine/fee-capture.ts`) subtracts one exit-swap leg (`RUNNER_SWAP_COST_PCT`; entry slippage already appears as a smaller position than the cash spent, so charging the entry leg again would double-count), the entry + exit transactions (`HARVEST_TX_COST_USD_EST`) and per-day claim transactions (`FEE_CAPTURE_HARVEST_COST_USD`), recording the total as `modeledCostsUsd` on the EXIT event. The autonomous settlement path passes `swapCostPct: 0` (its `outputUsd` is post-swap) and debits only gas + claims. A manual `prism close` applies the same model. Before this the live figure was gross of every transaction cost — the number `REALIZED_PNL_HALT` and the per-pool kill switch read. When the withdrawal USD cannot be priced (any leg unpriced or amounts absent), realized is recorded as **NULL** (n/a) — never 0, never the last mark — with the raw atomic amounts + `lastMarkUsd` + `pricing: "unresolved"` in the EXIT event metadata, and a one-time warning memory entry; the close transaction is never blocked by pricing (closing bleeding liquidity outranks the ledger). A failed on-chain close flags the pool into `reconcileRequestedPools` so the next cycle's reconcile re-reads the wallet's real positions and drops a half-closed row (the phantom-row guard).

**Claim cadence.** `claimFees` prices the net claim mint-based inside the adapter (`netFeesUsd`, consumed as `netFeesUsd ?? 0` so an unpriceable claim fails the compound gate closed). A zero-fee claim cycle does NOT re-arm the `feeClaimIntervalMs` gate, but a negative-poll cache stamps the next attempt (≤1h, or the claim interval when shorter) so zero-fee positions don't burn 3 position fetches per scan forever; `FEE_CLAIM_INTERVAL_MS` gates the live compounding frequency. The harvest gate fails CLOSED on unpriceable pending fees (skip this cycle; unswept fees still credit at exit) — only a missing `getClaimableFeesUsd` method fails open. DLMM claim/rebalance txs are base-fee-only (no priority-fee instruction anywhere): `REBALANCE_GAS_COST_SOL` defaults to a measured 0.00003 SOL and `HARVEST_TX_COST_USD_EST` to $0.001 — the old $1.50/$1 phantom-gas values made compounding a no-op. Entry-prep swap costs (slippage + Jupiter `meta.fee`) are priced per receipt in `entry-prep-service` and summed into `entry_overhead_usd` by `bookedPrepCostUsd` in `program.ts` — prep settles before the adapter snapshot, so without this the cost never entered PnL.

**Paper fee accrual.** Paper positions never claim on-chain, so each scan accrues a notional fee — pool `fees24hUsd` × concentration-aware share (`activeShareEstimate`: proportional TVL slice × range concentration, so a narrow $10 leg accrues more than a wide $10 leg) × a binary in-range gate × elapsed/24h (one scan interval on the first cycle, capped at 2× the scan interval after) — into `cumulativeFeesClaimedUsd` as a CLAIM event (`metadata.kind = "paper_accrual"`), giving paper realized PnL real meaning. Accrual is deliberately GROSS: conversion/harvest/round-trip costs debit once at close (`paperCloseCostsUsd`, recorded as `modeledCostsUsd` on the EXIT event) so floored per-cycle netting can never hide excess costs. Paper marks use the range-aware CLMM value over the persisted valuation anchor (`valuation_anchor_*`, seeded at ENTER and re-stamped at REBALANCE — re-centering without re-stamping fabricates P&L); anchorless rows fall back to the entry anchor, single-sided shapes to HODL. Accrual requires a MEASURED stats source — `pool.statsSource === "datapi"` (the ONLY source of measured per-pool fees): gecko fees are a binStep base-rate MODEL on real volume (`pool_fee_percentage` is null for CL pools) and when both real sources are down `getPoolState` supplies a positive modeled `fees24hUsd` under `statsSource: "heuristic"` — the gate…

### Entry strategy shapes and single-sided deposits

Live position creation uses the Meteora SDK's native deposit distributions via `ENTRY_STRATEGY_TYPE` (default `spot`): `spot` (uniform), `curve` (concentrated around the active bin), `bidask` (edge-weighted), or `auto`. With `auto`, the decision loop resolves the shape per pool from recent volatility metrics (`recommendStrategyShape` in `engine/strategy-service.ts`): a dominant trend (|net bin drift| ≥ max(3, 2σ)) → `bidask`, high-volatility chop (σ ≥ `VOLATILITY_EXIT_STDDEV`) → `spot`, calm/mean-reverting → `curve`. The adapter maps the shape to the SDK `StrategyType` enum (`toSdkStrategyType`); a bare `auto` reaching the adapter without a resolved shape falls back to `spot` (the adapter has no volatility context). The W6 atomic rebalance deliberately keeps `StrategyType.Spot`: it redeposits the position's existing (arbitrary-ratio) holdings, and Spot's uniform imbalanced distribution is the only shape that makes no price-direction assumption about the redeposit.

**Single-sided entry.** When the wallet cannot fund one leg's half of a two-sided deposit but the other leg alone covers the full position size, `enterPosition` takes the SDK single-sided deposit path (`StrategyParameters.singleSidedX` + a zero amount on the missing leg) instead of failing: the entire position size is deposited in the held token (never silently downsized). Precedence vs the `AUTO_SWAP_ENTRY` USDC top-up: single-sided native deposit wins whenever it is feasible (the held token is one of the pair and covers the full size — no swap slippage, and it works even when the missing leg is USDC itself, which the swap path cannot top up); the auto-swap remains the fallback for every other deficit shape (both legs missing, or the held leg short of full size). Entry fails closed with a clear error when neither path is possible. Paper entries derive their range from the same `strategy.recommendBinRange()` live uses (no hardcoded width), so paper validates the real entry behavior.

**Volatility-adaptive range width (Wave 9).** Range half-widths are resolved once per pool-cycle by `resolveRangeHalfWidth` in `engine/strategy-service.ts` and shared by the entry (paper + live) and rebalance paths. The static baseline is `ENTRY_RANGE_HALF_WIDTH_BINS` when set (> 0), else the binStep tier (25/20/15). `VOLATILITY_ADAPTIVE_RANGES` defaults to `true` (set `false` to opt out into static widths): when on, the baseline scales with measured realized volatility: `halfWidth = base × clamp(σ / 2, 0.5, 2)` where σ is the active-bin stddev already computed for the volatility exit gate — high-vol regimes widen (fewer forced rebalances), calm regimes narrow (fee concentration). The result is always clamped to [5 bins, floor(`MAX_REBALANCE_RANGE_BINS` / 2)] so the full range never exceeds the risk cap; raise `MAX_REBALANCE_RANGE_BINS` (e.g. 100) to unlock the full 2× widening for fine-binStep pools. Cold start (fewer than 2 bin snapshots, σ = 0) returns the bounded baseline — no fabricated jumps during warmup. When adaptation is disabled the legacy binary high-vol widening (`VOLATILITY_WIDE_HALF_WIDTH_BINS` on the rebalance path) is preserved unchanged. Width and W7 shape are orthogonal knobs — `recommendStrategyShape` is untouched.

### Farm rewards (liquidity mining)

DLMM farms stream up to 2 reward tokens to active-bin liquidity. Prism is farm-aware in three places:

- **Claiming.** `adapter.claimRewards(poolAddress, positionPubKey)` claims LM rewards via the SDK's `claimAllLMRewards` (LM-only — never `claimAllRewardsByPosition`, which would also move swap fees through a path the engine does not account for). It rides the same periodic cadence as swap-fee claims (the per-position `feeClaimIntervalMs` gate in `claimAllFees`) and is gated by `FARM_REWARDS_ENABLED` (default `true`). The shared `lastFeeClaimAt` gate timestamp means "last on-chain claim of either kind": a successful reward claim re-arms it, so a zero-swap-fee farm position claims once per interval instead of re-firing every scan cycle (the fee path only updates it on non-zero claims). Skip semantics, not errors: (a) the pool's `concreteFunctionType` is `LimitOrder` (post-0.12.0 pools are LimitOrder-xor-LiquidityMining) with nothing pending, or (b) the position has no pending `rewardOne`/`rewardTwo` — so repeated cycles are idempotent no-ops and nothing is ever double-claimed. Legacy pools predate `concreteFunctionType` and read 0 (`LimitOrder`); a position with objectively pending rewards still claims — real yield is never abandoned on a legacy field default. Amounts recorded are the pending `rewardOne`/`rewardTwo` read immediately before the claim, mapped to mints via `lbPair.rewardInfos[0]`/`[1]`.
- **Accounting.** Rewards are tracked **separately** from swap fees: `cumulative_rewards_claimed_usd` (migration v17) accumulates only the USD-priced portion of claims, while `cumulative_fees_claimed_usd` stays fee-pure (fee APR never includes farm yield). Each claim appends a `CLAIM` row to `position_events` with `fees_usd = NULL` and `metadata.kind = "lm_reward"` carrying the raw `{mint, amountAtomic, amountUsd}` entries and tx signatures. A reward whose mint price is unavailable is still claimed and recorded with `amountUsd: null` (plus a warning memory entry) — claiming never blocks on pricing. Total PnL (unrealized and realized) includes claimed rewards; `prism portfolio` and `prism status` show a `Rewards:` line when the total is positive.
- **Scoring.** The Data API's `has_farm` + `farm_apr` (annualized percent — note the API's adjacent `apr` is a daily rate; `farm_apr` is not) flow through `enrichPoolWithDatapi` onto `PoolState.hasFarm`/`farmAprPct` and into `PoolMetrics.farmAprPct` (null = no farm or unknown; 0 = farm with no current rate). `weightedEntryScore` adds a bounded farm term, `min(farmAprPct / FARM_APR_SCORE_REFERENCE_PCT (100), 1) × FARM_SCORE_WEIGHT (1)`, so a farm pool outranks an otherwise-identical non-farm pool. The term is a fixed constant, deliberately outside the Darwinian `SignalWeights`, so weight evolution cannot inflate farm yield above fee/IL quality signals.

### Fee accumulation (Wave 13)

After a successful fee claim, `FEE_DESTINATION=compound` redeposits as before; `accumulate-quote` and `accumulate-sol` convert the claimed fee through the typed Jupiter adapter seam and retain the proceeds instead of recompounding. Paper mode records the accumulation without calling Jupiter. Live conversion is fail-closed for missing wallets, missing or malformed routes, zero output, quote/build/confirmation failures, or unsupported destinations.

### IL protection

`IL_PROTECTION_ENABLED` (default `true`) is the master switch for two gates that keep impermanent loss from quietly eating fees:

- **Entry fee/IL floor.** When IL protection is on, ENTER is rejected with an audited `[fee-il-gate]` decision when the known `feeIlRatio < MIN_FEE_IL_RATIO` (default `1.2`). `feeIlRatio` is never null — `strategy-service.ts` returns a 0-20 value (0 when there are no fees or zero TVL, 20 when fees accrue with zero estimated IL) — so the numeric compare is unknown-free and fail-closed on 0: a pool whose expected fees cannot cover its estimated IL never enters. The modeled ratio (datapi-only `hasMeasuredFees(metrics)`) is likewise excluded from the other two ENTER gates when unknown — the ×1.5 candidate requirement (conditionally true) and the `weightedEntryScore` fee term (dropped from the plain weighted sum) — so a modeled number, which can OVERSTATE economics, votes in neither direction; gecko pools enter on measured volume/bin-util/TVL conditions with the fee signal absent.
- **IL-dominance fast EXIT.** For a tracked position it fires only when ALL hold: IL protection on; the position is out of range (`outOfRangeSince != null`, so fees have stopped accruing and IL is actively bleeding); entry legs are known (`computeHodlValueUsd` non-null — pre-v16 rows with NULL entry legs fail-open and skip); `hodlValue − currentValue > 0`; that IL exceeds `cumulativeFeesClaimedUsd × IL_DOMINANCE_EXIT_FACTOR` (default 2); and it exceeds `IL_DOMINANCE_MIN_USD` (default 5). `currentValueUsd` is the heuristic `estimatePositionValue` mark refreshed per cycle, not an oracle price; the HODL benchmark is the real on-chain entry legs. It rides the W15 fast-EXIT seam: an `il_dominance` critical alert position-scoped plus a position-targeted EXIT at confidence 1, inserted after the W15 branch and ahead of the TVL-drop EXIT.
- **Token-risk ENTER gate.** When `JUPITER_TOKEN_RISK_ENABLED`, ENTER is also rejected with an audited `[token-risk]` decision when either leg carries a hard-risk signal — Jupiter `audit.isSus` (aggregated RugCheck+Blockaid) or `organicScoreLabel: "low"`. Advisory and fail-open: unknown, disabled, or failed signals never block entry. It reuses the per-cycle token-risk cache, so a second consult costs no network call when the screening seam already fetched the mints.

### Token-risk overlay (Jupiter + Data API)

The token-risk overlay (`engine/token-risk-service.ts`) is advisory corroboration on top of the existing Data API `is_blacklisted` / `freeze_authority_disabled` + on-chain authority + blacklist pipeline; the only hard reject it drives is Jupiter's aggregated `audit.isSus` flag on UNTRUSTED mints, and it is checked FIRST — before the Data API `is_verified` exemption, so a Jupiter-flagged token is rejected even if it is verified elsewhere. It reads the Jupiter Tokens API V2 (`api.jup.ag/tokens/v2/search`, batched ≤100 mints/request, keyless or with `JUPITER_API_KEY` for a higher rate limit) plus the Meteora Data API `is_verified` field. Everything is fail-open: unknown mints, fetch failures, and a disabled switch leave decisions unchanged — on a fetch failure the overlay logs a single warning and serves the last cached (possibly stale) signals, and it never blocks the scan cycle. Like the depeg detector it is a module-function design with an injectable `fetchImpl` (plain exported functions, not an Effect `Context.Tag` service) so adding it does not ripple through the test layers. Trust boundary: a verified freeze-authority token still retains on-chain freeze authority — if the issuer exercises it, position exit can be blocked mechanically; exempting verified freeze tokens beyond the `STABLECOIN_MINTS` majors is an operator trust decision.

### Depeg and liquidity-drain alerts (Wave 15)

Allowlisted stablecoin depeg detection and sudden snapshot TVL/volume drain detection produce position-scoped fast `EXIT` signals. They use the existing W5 alert transport, per-rule cooldowns, and fail-open delivery behavior; an alert-delivery failure never blocks the scan cycle.

### Copy-trading signals (Wave 16)

Opt-in copy signals accept only configured wallet allowlists and fresh, validated, deduplicated observations. Retries fail open, the confidence boost is capped at `0.05`, and an incoming signal cannot downgrade `EXIT`; signals are applied before the unchanged risk gates. Copy signals are advisory input, not execution authority.

### Limit-order status (Wave 14)

W14 remains blocked and is not implemented. The current Meteora SDK path provides no trusted linkage between a placed limit order and the engine's position, no reliable fill or expiry reconciliation, no freshness-bearing quote that can safely drive the order lifecycle, and no safe post-withdraw sizing contract for redeposit. Until those lifecycle facts are available from a supported SDK/API path, Prism must not place or cancel limit orders or claim W14 acceptance.

### Agent runtime overlay

When `AGENTIC_MODE=true`, the engine can talk to a local agent harness (Hermes via ACP, OpenClaw via Gateway WebSocket). It exposes:

- **MCP server** over stdio — tools `prism_status`, `prism_positions`, `prism_decisions`, `prism_config`, plus proposal tools when enabled. Enable with `AGENT_MCP_ENABLED=true`.
- **HTTP fallback** on `127.0.0.1:AGENT_HTTP_PORT` — endpoints `/health`, `/status`, `/positions`, `/decisions`, `/config`, and (when proposal mode allows) `/propose` + `/approve`.

**Proposal modes** (`AGENT_PROPOSAL_MODE`, default `veto`):

| Mode | Applied to execution? | Authority |
| --- | --- | --- |
| `veto` | Yes (overlay only) | May **reduce confidence** or force `HOLD` only. Legacy safety overlay. |
| `suggest` | No | Advisory log only; never changes the decision. |
| `supervised` | Only human-approved queue | `ENTER`/`REBALANCE` require an approved queued proposal (`AGENT_APPROVAL_TOKEN`). Deterministic `EXIT` stays free. No sync-advisor apply. |
| `full` | Yes, after validation | May change action except non-`ENTER`→`ENTER` and safety-`EXIT` downgrades. `HOLD`→`REBALANCE` still must pass min-interval / gas / recovery gates. |

Defaults stay fail-closed (`AGENTIC_MODE=false`, mode `veto`, empty tokens). `/approve` requires a distinct `AGENT_APPROVAL_TOKEN` (no fallback to the proposal enqueue token). No remote LLM API keys are used.

Veto-fetch failures log the underlying gateway error (Effect wraps rejections in `UnknownException`; the cause is unwrapped so the real reason surfaces) and the per-pool warn is throttled to one warn per `AGENT_PROPOSAL_STALE_MS` window (suppressed occurrences drop to debug). The gateway transport is no longer selected when `AGENT_GATEWAY_TOKEN` is empty: an explicit `AGENT_RUNTIME=openclaw` with an empty token emits one actionable startup warning ("AGENT_GATEWAY_TOKEN is required for the OpenClaw gateway runtime; decision review disabled") and disables veto review, while `auto` falls back to the Hermes/ACP transport when available (info-logged) and otherwise falls through. `getStatus().connected` is truthful — it reports `false` when the startup connect actually failed. Fail-open semantics are preserved: a transport or fetch failure never alters the decision.

### Proactive Telegram alerts

`engine/alert-service.ts` (`AlertService`) maps engine events to alert types (`position_out_of_range`, `range_warning`, `exit_executed`, `risk_rejection`, `fee_milestone`) and POSTs them to `POST /v1/alerts` with the registered API key. The API worker stores each alert in the `alerts` D1 table and forwards it to the bot worker (`POST /internal/deliver-alert`, `BOT_API_SECRET`-authenticated) which pushes the Telegram message. Per-rule cooldowns and the fee-milestone accumulator persist in the SQLite `metadata` table (keys `alert_cooldown:*`, `alert_fee_total_usd`, `alert_fee_next_milestone_usd`) so restarts do not reset throttling. The service **fails open**: delivery errors are logged and swallowed, never blocking a scan cycle. Alerts are a user-requested utility, not telemetry — `PRISM_FEEDBACK_OPT_OUT` does not affect them. Opt-outs: `ALERTS_ENABLED=false` engine-side, `/alerts off` per-user bot-side (users `alerts_enabled` flag).

## Code style and conventions

- **No `any` types.** Use `unknown` and narrow. The repo intentionally contains one `as any` in `engine/adapter-service.ts` for parsed mint account data; do not add more.
- **Strict TypeScript.** Read compiler errors carefully — `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `noImplicitOverride` are enabled.
- **Logging.** Prefer `createLogger(component)` from `engine/logger.ts`. It writes structured JSON to `logs/audit-trail.jsonl`. Some legacy files still use raw `console.*`; match the file you are editing, and do not introduce new raw `console.log` in new code.
- **Effect patterns.** Keep side effects inside services. Use `Effect.catchAll` / `Effect.catchAllCause` for recoverable errors. Use `Effect.gen` for sequential logic.
- **Risk gates.** Add new checks as numbered blocks in `engine/risk-service.ts` `evaluateRisk()` and return early on the first rejection. Do not accumulate flags.
- **Paper trading first.** Any new execution path must work in paper mode before being wired to live on-chain code.
- **BigInt JSON.** Use `stringifySafe` from `engine/bigint-json.ts` whenever serializing values that may contain SDK-originated `bigint`s.
- **Formatting.** Run `bun run format` before finishing. CI enforces `oxfmt --check`.

## Testing

- **The gate is `bun run verify`** (`scripts/verify.sh`): the toolchain matrix
  (`check:toolchain`) + import boundaries (`check:boundaries` — engine never
  imports cli/ops/bench, only `run-engine.ts` imports `program.ts`), typecheck
  (incl. `noUnusedLocals`/`noUnusedParameters`) + lint + format, the full vitest suite, `bend PROOF.bend`,
  everystate on every fixed config (`LedgerFixed`, `PolicyFixed`, `TaExhaustionFixed`,
  `TaExhaustionWin`, `TaExhaustionToxic`, `ResilienceFixed`), and everystate on every buggy
  config (`LedgerBuggy`, `PolicyBuggy`, `TaExhaustionBuggy`, `ResilienceBuggy`) which **must
  fail**. The buggy configs are the negative controls — if one ever passes, the model stopped
  detecting the regression it exists for. A change that cannot pass all gates is not done.
- CI runs `bun run verify:tla` so every fixed model and every negative control executes on every
  change. everystate is a lockfile-pinned devDependency with a native launcher, so the gate needs
  no JDK and downloads no mutable jar.
- Formal assets: `native/bend/{kernels,LAWS,PROOF}.bend` (strategy + PnL + selection + hold +
  TA-exhaustion policy + entry-momentum laws, proved by closed evaluation; a wrong constant makes
  `bend` exit 1) and `native/tla/`: `Ledger.tla` (accounting + rolling halt), `Policy.tla`
  (EXIT/HOLD/ROTATE decision table, 10,648 observations), `TaExhaustion.tla` (the TA gate's temporal
  contract: no unqualified loss close — a measured fee/IL above the floor is the only exception and
  the gate defaults off — plus the hold floor, honest-gate liveness, and a must-fail pre-#237
  control), and `Resilience.tla` (the RPC retry budget + circuit breaker, matching the runtime's two
  classifiers: `isRpcNetworkError` strikes on rate limits, HTTP 4xx/5xx and transport failures,
  `isRetriableError` retries the rate-limited class only, a caller-side error does neither, and a
  refused call never opens the breaker). Each has a fixed config that must pass and a buggy config
  that must fail — the buggy configs are the regression each model exists for. Bend's `Nat` is unary:
  keep kernel arithmetic in small units (hours, not seconds) or the prover will not finish.
- Add a law/spec **before or with** a policy change, not after: the negative-control config is what
  proves the model still detects the failure it was written for.
- Engine tests live in `bench/**/*.test.ts`. There is no `tests/` directory for the engine.
- Notable suites beyond the unit/property bulk: `bench/e2e-backtest.test.ts` spawns the real
  CLI (seeded synthetic backtest) and golden-checks the committed snapshot in
  `bench/__snapshots__/e2e-backtest-seed42.json` plus a runtime artifact in `bench/tmp-e2e/`;
  `bench/pnl-cycle-audit.test.ts` covers the per-cycle ledger invariant; `bench/launch-helpers.test.ts`
  covers the helpers extracted from `program.ts` into `engine/cycle/launch-helpers.ts`.
- Agent-facing prose is gated too: `bun run docs:audit` checks that documented paths, scripts and env vars still exist and that `CLAUDE.md` stays a symlink to `AGENTS.md`. Add a check there instead of restating code in a doc.
- Engine tests **require Bun**. `vitest.config.ts` throws a clear error if `typeof Bun === "undefined"`.
- Most engine tests build isolated Effect layers, e.g. `Layer.merge(AuditLive, DbLive(":memory:"))`.
- `bench/audit.test.ts` writes to `bench/tmp-audit/` — do not commit it.
- Coverage is configured in `vitest.config.ts`:
  - Thresholds: `statements 75`, `branches 60`, `functions 75`, `lines 75`.
  - Excluded from coverage: `engine/index.ts`, `engine/types.ts`, `engine/services.ts`, `engine/logger.ts`, `engine/adapter-service.ts`, `engine/program.ts`, `engine/acp-transport.ts`, `engine/agent-detection.ts`, `engine/agent-transport.ts`, `engine/gateway-transport.ts`, `engine/hermes-api-transport.ts`, `engine/openclaw-webhook-transport.ts`, `engine/run-engine.ts`, `engine/load-env.ts`. The transport/entrypoint modules need external processes, WebSockets, or live HTTP; the rationale lives in the comments next to each exclusion in `vitest.config.ts`.
- Cloudflare worker tests live in `cloudflare/workers/**/*.test.ts` but are NOT a CI check: the `cloudflare-tests` job was deleted after the 2026-09-18 sunset gated it off (`if: false`) — Cloudflare compute is undeployed and the workers are frozen pending the data-export decision. Do not re-add the job without undeprecating the workers.
- The `mcp-server` subproject uses Node's built-in test runner with `tsx`.

## Security and privacy

- **`.env` permissions.** `setup.ts` writes `.env` with mode `0o600` and backs up any existing file.
- **Credentials.** API keys are stored in `${PRISM_CONFIG_DIR:-~/.config/prism}/credentials.json` with `0o600`.
- **Wallet keys.** `WALLET_PRIVATE_KEY` is optional. Without it, `adapter.hasWallet()` returns false and live execution is a no-op. Paper trading is the default and is the only path verified end-to-end.
- **Direct-execution guard.** `engine/index.ts` exits unless invoked through the CLI (`prism dev` / `bun cli/index.ts dev`) or `PRISM_ALLOW_DIRECT=true` is set.
- **Install telemetry.** Anonymous install pings are sent at install, setup, dev-start and register. They use a random local UUID stored in `~/.config/prism/install-id` and include no PII. Set `PRISM_API_URL` to a non-existent host to block pings.
- **Feedback.** `prism feedback` submits authenticated records to Prism Cloud D1 and keeps a local SQLite record for deduplication/outage recovery. Opt out with `PRISM_FEEDBACK_OPT_OUT=true`.
- **Auto-update integrity.** The updater verifies SHA-256 checksums before applying a release. GPG signatures are generated but **not yet verified client-side**.
- **Secret sanitization.** `engine/error-reporter.ts` strips sensitive values from telemetry.
- **Telegram bot ↔ API shared secret.** `BOT_API_SECRET` (wrangler secret, set on BOTH workers with the same value) authenticates the bot to the API via the `X-Bot-Api-Secret` header. `/v1/register-telegram`, `/v1/whoami-telegram`, `/v1/agent-status` and the telegram-binding path of `/v1/register` fail closed (401) when it is missing or unset. Plain CLI `/v1/register` (no `telegram_id`) does not need it.
- **Telegram webhook fails closed.** The bot worker rejects every webhook POST unless `TELEGRAM_WEBHOOK_SECRET` is set AND the `X-Telegram-Bot-Api-Secret-Token` header matches it (constant-time comparison). Set the same value in Telegram's `setWebhook?secret_token=...`.
- **Telegram link codes.** Codes are `LINK-` + 16 hex chars (64-bit CSPRNG), expire after 10 minutes (`expires_at` is unixepoch INTEGER in D1), allow 5 confirm attempts before burning, are limited to 10 confirm attempts/hour/IP, and requesting a new code invalidates the user's outstanding codes.
- **Group-chat refusals.** The bot only answers `/register`, `/whoami`, `/status`, `/link` and link-code confirmations in private chats, and HTML-escapes user-controlled text in `parse_mode: HTML` replies.

## Configuration

`engine/config-service.ts` is the canonical source for every environment
variable and its default; `docs/environment.md` is the human reference. Do not
restate the table here (it drifted silently for years).

## Common gotchas

- `WATCHLIST_POOLS` is parsed as comma-separated Solana public keys during configuration loading; invalid entries fail closed with the variable name and offending values. Numeric settings clamp to their configured bounds and emit a structured warning; non-finite values use the documented fallback.
- The former `RevenueService`/`ReferralService` Effect tags were deleted (no production consumer; the referral impl was a dummy stub). The revenue tier/fee pure functions live in `engine/revenue.ts`. `RevenueConfigService` remains wired for fee-share configuration.

- **`bun run dev` is guarded.** Use `prism dev` or `bun cli/index.ts dev`. Set `PRISM_ALLOW_DIRECT=true` only if you deliberately need direct execution.
- **`LOG_LEVEL` does not silence output.** `engine/logger.ts` never reads it: every level emits and writes to `logs/audit-trail.jsonl`.
- **Coverage thresholds apply only to included files.** Several large engine modules are excluded from coverage.
- **Embeddings default to fallback.** The ONNX backend downloads ~80MB on first use and can crash with BigInt serialization errors in Node; the engine automatically falls back.
- **Bundled blacklists are empty.** `engine/data/deployer-blacklist.json` and `engine/data/token-blacklist.json` ship as `[]`. Override with `DEPLOYER_BLACKLIST_PATH` / `TOKEN_BLACKLIST_PATH`.
- **Live discovery is opt-in.** Keep `ENABLE_POOL_DISCOVERY=false` and configure `WATCHLIST_POOLS` with approved pools. Automatic discovery also excludes Meteora launchpad pools.
- **Deployer blacklist uses the mint-authority fallback.** Each cycle the engine fetches on-chain mint authorities (`adapter.getMintAuthorities`, 1h cache) and passes the mint authority to `blacklist.checkPool()` as the deployer fallback; Metaplex update-authority metadata is not fetched. Pools flagged by the Data API (`is_blacklisted`) or by the token/deployer blacklist are rejected before metric evaluation and are NEVER exempted. Freeze-authority screening is now allowlist-aware: freeze-authority tokens on `STABLECOIN_MINTS` (default USDC/USDT/PYUSD) are exempted; other freeze-enabled tokens pass when the Data API or Jupiter verifies them, when `FREEZE_SMART_SCREENING=true` (with a warning memory + audit note), and are rejected otherwise with an actionable config hint. See IL protection and Token-risk overlay.
- **ENTER caps per cycle.** At most one ENTER per pool per cycle, up to `MAX_POSITIONS_PER_POOL` positions on that pool (default 2) and `MAX_OPEN_POSITIONS` positions in total. A pool that exited a position in the same cycle never re-enters in that pass; the aggregate per-pool exposure gate (`MAX_PER_POOL_ALLOCATION_PCT` across the sum of the pool's positions) can still cap or reject the new entry.
- **Live rebalances are atomic.** `adapter.rebalancePosition` uses the Meteora SDK's atomic path (`simulateRebalancePosition` → `dlmm.rebalancePosition` → init-bin-array tx, then one rebalance tx) instead of close+reopen: the position account and its `positionPubKey` are preserved, so entry accounting and cumulative fees survive, and there is no zero-exposure window. The reshaped size is the position's current on-chain liquidity (full withdraw + redeposit) plus an explicit `topUp` only from auto-compound (just-claimed net fees) — never paper config. Fees are still claimed by the engine's own claim path first, so the atomic instruction runs with `shouldClaimFee=false` (no double-claim). The gate is simulation-first: live `simulateRebalance` returns the position's real claimable fees and the quoted bin-array/bitmap rent (paper mode keeps a pool-level heuristic via `estimatePaperRebalanceBenefit`). Simulation/transport failure fails closed (no rebalance that cycle); an execution failure flags the pool for the next cycle's reconcile, which also re-syncs a tracked position's range when the same on-chain position has drifted.
- **Live entry balance policy.** Live entries fail closed when the wallet cannot fund the entry; they are not silently downsized. When exactly one leg is short but the held leg covers the full position size, entry takes the SDK single-sided deposit path (full size in the held token) instead of failing — see Entry strategy shapes and single-sided deposits.
- **Live entry retry policy.** Deterministic insufficient-token failures are exponentially backed off per pool (30 minutes to 6 hours) to avoid repeating doomed entries and amplifying RPC load.
- **Scan metrics.** Cycle logs report `decided`, `executed`, and `failed` pools separately; `decided` is not a success count.
- **Scan failure semantics.** `failed` counts processing or execution failures; risk and backoff gates are rejected decisions recorded in the audit trail, not execution failures.
- **sqlite-vec extension.** Source installs rely on `scripts/generate-vec-embed.ts` to create `engine/sqlite-vec-embedded.ts`; bundled installs provide the native extension via `PRISM_VEC0_PATH`.
- **`prism doctor` fails on dead vector memory.** The `memory` check runs the sqlite-vec availability probe and reports FAIL (driving exit 1) when vector memory cannot load, with platform-specific remediation (macOS `brew install sqlite`; Linux/Docker `libsqlite3-0` / `sqlite-libs`; otherwise verify `PRISM_VEC0_PATH` and the shipped `lib/vec0.*`). The companion `native-bindings` check is WARN-only. The `bigint: Failed to load bindings` warning it references no longer fires at startup: release bundles alias `bigint-buffer` (a `@solana/web3.js` dependency) to its bindings-free pure-JS `dist/browser.js` entry (`tsdown.config.ts` / `tsdown.cli.config.ts`), so `require('bindings')` is never bundled, and source runs install a startup `console.warn` filter (`engine/bigint-warning-filter.ts`) as defense-in-depth. The pure-JS path is bit-for-bit identical to the native addon, so this is a no-op functionally; the doctor check now documents why a user might still see a single debug line, not a warning. Root cause fixed this release: `vec_memory` declared `REAL` auxiliary columns that vec0 (TEXT/INTEGER/DOUBLE/BLOB only) could never construct, so the table silently failed to create and memory recall/recording was dead on every install; the aux columns are now `DOUBLE`.
- **Backtest fidelity (Wave 11).** Replay uses the shared decision/risk kernel for position identity, per-pool and portfolio caps, trailing-stop behavior, memory inputs, and dynamic sizing. Replay now also wires the live price-drift anchor (oldest tick in the trailing 26h window → `snapshotPriceDrift`, so fee/IL uses measured drift instead of the binStep proxy) and honest fee accrual (datapi ticks only, mirroring live paper accrual; synthetic fixtures opt in via `accrueUnmeasuredFees`). Snapshots persist capture enrichments since schema v30 (leg mints, farm flags, Data-API fee/TVL windows 1h/12h/24h, per-pool base fee %, bin-utilization/reserves scalars computed from the freshly fetched bins) — `snapshotsToTicks` restores them onto tick pools; legacy rows stay unknown. The replay kernel still implements only IL-dominance + trailing + risk (ENTER quality chain, exit suite, sizing/cash ledger, cooldowns, modeled close costs are wired in follow-up PRs per the formal-audit plan — sweep rankings are not live-trustworthy until kernel parity lands). It remains an offline simulation: it does not submit live transactions, reproduce RPC/SDK transport timing, or forecast execution quality, slippage, or fills. Treat results as deterministic strategy regression and parity checks, not a performance forecast.
- **Screener bin-utilization filter is bounded.** Discovery data comes from the Data API without per-bin data, so `minBinUtilization` is enforced only for the first 10 screened candidates via an on-chain `getBinArray` probe; the rest pass through and the per-pool scan loop re-applies the gate.
- **Risk size cap follows `MAX_PER_POOL_ALLOCATION_PCT`.** The per-position cap in `risk-service.ts` is the configured allocation pct (default 40%), not a hardcoded constant.
- **`.env.example` is stale in places.** Always verify env vars against `engine/config-service.ts`.

## Where to look first

- New to the codebase: `engine/index.ts` → `engine/run-engine.ts` → `engine/program.ts` → `engine/services.ts` → `engine/config-service.ts`.
- Adding a service: `engine/services.ts` (Tag) + new `engine/x-service.ts` (Layer) + `buildLayer()` in `engine/program.ts`.
- Adding a risk check: `engine/risk-service.ts` `evaluateRisk()`.
- Changing decision rules: the `evaluatePool` block inside `engine/program.ts`.
- Adding a Cloudflare route: `cloudflare/workers/api/index.ts`.
- Adding a Telegram command: `cloudflare/workers/telegram-bot/index.ts`.
- Deploying Cloudflare: `cloudflare/README.md`.

# AGENTS.md

- Do not preserve backward compatibility. Remove obsolete paths instead of adding compatibility layers, fallbacks, or migrations.
- Choose the simplest implementation that fully meets the current requirements. Avoid speculative abstractions, configuration, and indirection.
- Grow the system in layers. Start from the smallest version that works end to end, and add each new capability on top of a product that already works. Never trade a working product for unfinished complexity.
- Keep components modular and concerns clearly separated.
- Prefer established, well-maintained libraries when they reduce overall complexity or improve reliability. Do not reimplement common functionality without a clear reason.
- Lean on the dependencies already in the project before writing your own implementation or adding packages. Do not assume a library lacks a capability without checking its documentation and types.
- Make architectural decisions for the long term. Do not accept a stopgap that only works for now and is meant to be replaced later.
- Highly prefer E2E tests as the sole testing mechanism. Use them to verify complex features work. At the end of E2E tests, produce a verifiable and repeatable artifact. 
- If you must test a system in isolation, FIRST write all the ways it could fail, THEN write the code.
