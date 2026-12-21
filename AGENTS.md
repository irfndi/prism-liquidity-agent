# AGENTS.md

Notes for AI agent harnesses (any CLI/MCP-capable harness: OpenCode, pi, Claude Code, Gemini CLI, OpenClaw, Hermes, acpx, custom agents) and OpenCode sessions working in `prism-liquidity-agent`. Read this before editing — several older docs (`README.md`, `ARCHITECTURE.md`) describe stale designs (in-process MCP hot path, Chroma, sync advisor transports, etc.). `CLAUDE.md` and `GEMINI.md` are relative symlinks to this file; the current code is the source of truth.

## Start here

- Operating Prism (skill): `skills/prism/SKILL.md` (also linked at `.agents/skills/prism`).
- Machine-readable index: `llms.txt`.
- Harness transports (CLI proposal queue / MCP / read-only HTTP): `docs/agent-harness.md`.
- Config truth: `engine/config-service.ts`; human reference: `docs/environment.md`.

## TL;DR for agent harnesses

You do **not** need to deploy Cloudflare resources — API/Telegram Workers are undeployed (manual-only, no auto deploy). D1/KV/R2/Vectorize **data stays** until exported and verified. A Helius API key is optional (any Solana RPC works; keyless public RPC is the default), but recommended for rate limits.

```bash
git clone https://github.com/irfndi/prism-liquidity-agent.git
cd prism-liquidity-agent
bun install

# Optional — only needed for opt-in cloud features (telemetry, D1 feedback, Telegram).
# Setup and dev work without it (local-first).
# prism register

# Required — writes .env and configures the agent (secrets via env, never argv)
SOLANA_RPC_URL=... prism setup --non-interactive
# or: HELIUS_API_KEY=... prism setup --non-interactive

# Start paper trading
prism dev
```

Setup and dev are local-first: no registration required. A registered API
account only owns opt-in cloud features (telemetry, cloud feedback, account
operations); Telegram remains optional.

## Native hybrid (direction)

Design of record: `docs/plan/2026-09-18-rust-bend-hybrid.md` (+ follow-ups in `docs/plan/`).

- **Rust host + Lean kernels + temporary TS engine** — TS (`engine/`, `cli/`, `bench/`) stays source of truth until parity is green. **No Cloudflare** compute; local-first product path.
- **Local-first setup**: no register/cloud account required; Helius key (+ optional System One / Cloudflare credentials) in `.env`.
- **Lean workflow**: encode invariants as theorems in `native/lean/PrismFormal/Laws.lean` over kernels in `native/lean/PrismFormal/Kernels.lean`, and run `bun run verify:lean` before commit (drives `lake build` in `native/lean`; zero `sorry`); the compiled `prism-kernels` exe is the probe surface prismd + parity tests shell. TLA+ verification is pure Everystate with ZERO Java (`bun run verify:tla`; no JDK, no mutable jar download). Maintain the pstack `.opencode/skills/verify-*` skills alongside any guarded change (see Testing).
- **System One (Clef-2) is soft-only**: calibrated probabilistic judgments via the Cloudflare Workers AI REST endpoint called directly from the local process (no Worker deployment); shadow-only by default, deepen only on measured expectancy lift — vendor benchmarks are not proof; never drives ENTER/EXIT and never overrides hard EXITs/LAWS (the one paper-only soft gate is the stress halve, see System One below).
- **Box ops**: one binary, many profiles (`~/.config/prism-*`); measure CPU/RSS after every deploy.
- **Cloudflare data (D1/KV/R2/Vectorize) stays** until exported and verified — never destroy in this wave.

## Commands

`package.json` is the source of truth for scripts (`bun run <script>`); CI
(`.github/workflows/ci.yml`) is the source of truth for what gates a merge.

```bash
bun install
bun run lint          # bun check --no-script + oxlint
bun run format        # oxfmt --write
bun run test          # vitest (REQUIRES Bun)
bun run test:tear     # deterministic @anomaly/tear simulations
bun run test:mutation # curated mutation smoke gate (weekly + on-demand)
bun run test:lint-rules # anti-slop Oxlint rule tests (REQUIRES Node >= 22 — RuleTester refuses Bun; CI lint job pins Node)
bun run docs:audit    # agent-facing doc claims vs repo truth
bun run verify:lean   # Lean 4 kernels + proofs (lake build)
bun run verify:tla    # pure Everystate TLA+ (ZERO Java; fixed + negative controls)
bun run verify        # full gate: toolchain, boundaries, lint/format/docs, Lean, tests, Rust, TLA+
```

`bun run dev` routes through the CLI (`cli/index.ts dev`, watch mode).
Running `engine/index.ts` directly is guarded: use `prism dev`
(or `bun cli/index.ts dev`) instead. `PRISM_ALLOW_DIRECT=true` overrides the guard.
Cloudflare is a separate Bun subproject with its own `package.json`;
`cloudflare/README.md` covers it. The harness MCP server ships in-tree as
`prism mcp` (`cli/mcp.ts`) — there is no standalone MCP subproject.

### Versioning (Changesets)

A PR that changes shipped code carries a changeset file under `.changeset/`
(`bun run changeset`), or the `skip-changeset` label, or is docs/CI/test-only
— enforced by `scripts/check-changeset.ts` in `.github/workflows/changeset-gate.yml`.
Pushes to `main` open/update a Version Packages PR that bumps `package.json`
and writes the generated `CHANGELOG.md` entry; a human then tags `vX.Y.Z`
manually, which triggers `.github/workflows/release.yml` (the sole
publisher). Nothing publishes to npm (the package is private and the version
workflow cannot publish), creates tags, or deploys. Policy and procedure:
`docs/versioning.md`. Never hand-add an unreleased version heading to
`CHANGELOG.md` — the generator owns those headings.

## Runtime architecture

### Entry points

- `engine/index.ts` — short bootstrap that imports `run-engine.js` and blocks accidental direct execution.
- `engine/run-engine.ts` — loads config, sets up error reporting, redirects stdout/stderr to `logs/engine.log`, and runs `program` with `buildLayer(config)`.
- `engine/program.ts` — the main scan loop and decision logic. It is a single large `Effect.gen` block.
- `cli/index.ts` — Commander program that registers all subcommands.

### Effect-TS service wiring

All engine side effects are exposed through `Context.Service` services defined in `engine/services.ts`.

To add a service:

1. Define the API in `engine/services.ts` as a `Context.Service` class.
2. Implement `YourServiceLive` in a new `engine/your-service.ts` returning a `Layer`.
3. Add it to the `AllServices` union and to the `Layer.merge` chain in `engine/program.ts` `buildLayer()`.
4. Consume it with `yield* YourService` inside the `Effect.gen` block.

Do not import service implementations directly in program logic. `Layer.provide` is used where cross-layer dependencies exist; `Layer.merge` does **not** resolve cross-layer dependencies.

### Decision loop (per cycle, per pool)

1. `adapter.getPoolState` + `adapter.getBinArray` fetch on-chain data (real per-bin reserves via `dlmm.getBinsAroundActiveBin`). Pool tvl/volume/fees are then resolved through a **four-tier source pipeline** and tagged with the winning `statsSource`: **(1) datapi** — `meteoraDatapi.getPoolData` overlays real TVL/volume/fees from the Meteora Data API (`statsSource: "datapi"`; the ONLY source of safety signals — blacklist/freeze/verified/farm); **(2) dexscreener** — when datapi returns null and `DEXSCREENER_ENABLED !== false`, `getDexscreenerPoolStats` overlays real 24h volume (`volume.h24`) and liquidity TVL (`liquidity.usd`) from DexScreener's keyless public API (`statsSource: "geckoterminal"`, the shared measured-secondary tag); **(3) geckoterminal** — when datapi and dexscreener return null and `GECKO_TERMINAL_ENABLED !== false`, `getGeckoPoolStats` overlays real 24h volume (`volume_usd.h24`) and reserve TVL (`reserve_in_usd`) from GeckoTerminal's keyless public API (`statsSource: "geckoterminal"`); **(4) heuristic** — the adapter's `tvlUsd × modeled-turnover` fabrication (`statsSource: "heuristic"`), the last-resort safety net for total API outage. Any tier that 404s/429s/times out/fails-to-parse falls through to the next (gecko returns null on every failure, one warning per fetch). GeckoTerminal's own `pool_fee_percentage` is **null for every concentrated-liquidity pool** (live-verified 2026-07-22 across meteora/orca/raydium-clmm/pancake/raydium-v4), so gecko `fees24hUsd = realVolume × baseFeeRate` where `baseFeeRate = 0.0025 + binStep/1e4` is the pool's binStep-derived base fee (the same model the adapter uses) applied to REAL volume. Gecko stats are therefore a measured volume/TVL overlay with a MODELED fee: `hasMeasuredVolume(metrics)` treats gecko as real, but `hasMeasuredFees(metrics)` stays false and every fee/IL consumer skips the modeled ratio — see step 3 for the full known-flag split and the modeled-ratio exclusion from every ENTER gate. Data-API-exclusive safety signals stay null under either secondary source and the screener's fail-open null handling is unaffected. DexScreener and gecko are consumed through their Effect `Context.Service` services (thin live layers wrapping the HTTP clients) symmetric with `meteoraDatapi`, with request pacing and provider breakers kept at the HTTP-client layer.
2. Safety screening early-rejects the pool with a recorded rejected decision + audit + warning: (a) **Blacklist gates, never exempted** — Data API `is_blacklisted=true` → reject; `blacklist.checkPool` hits the token or deployer blacklist → reject. Both stay fail-closed and are NOT exempted by the stablecoin allowlist or the token-risk overlay (the mint authority from `adapter.getMintAuthorities` doubles as the deployer fallback for `checkPool`). (b) **Freeze gate + stablecoin allowlist** — a leg is freeze-enabled when the Data API reports `freeze_authority_disabled=false` OR the on-chain freeze authority is set; every freeze-enabled leg is **exempt** when its mint is in `STABLECOIN_MINTS` (default USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, USDT `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`, PYUSD `2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo`; `STABLECOIN_MINTS=""` disables the allowlist entirely). (c) **Token-risk overlay for untrusted freeze legs** — an untrusted freeze-enabled leg consults the token-risk overlay (lazy: only when `JUPITER_TOKEN_RISK_ENABLED` and a leg actually needs adjudication): Jupiter `audit.isSus` → reject is checked FIRST, before any exemption (aggregated RugCheck+Blockaid — a Jupiter-flagged token is rejected even if the Data API or Jupiter verifies it elsewhere; GoPlus hard-risk signals (`goPlusHardRisk`, `GOPLUS_TOKEN_RISK_ENABLED`) likewise reject before verified exemptions), then Data API `is_verified` → exempt, Jupiter `isVerified` → pass, unknown → `FREEZE_SMART_SCREENING=true` passes the pool to the quality pipeline (warning memory + audit note) or strict reject otherwise with an actionable config hint. The pool is rejected only when an untrusted leg has freeze enabled and neither the allowlist nor the overlay clears it. Positive signals fail closed; transport/IO errors (blacklist load, RPC metadata fetch, Data API down, token-risk fetch) fail open with a warning and leave the decision unchanged. (d) **Mint-authority runner exemption (AX-R, default off)** — with `MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER=true`, a market-scan runner pool (datapi-measured fee APR ≥ `MARKET_SCAN_RUNNER_MIN_FEE_APR`, persistence-confirmed, not an APR self-outlier) whose live-mint-authority leg has freeze authority disabled and holders ≥ `MARKET_SCAN_MIN_HOLDERS` is exempted from the renounce reject; the launch entry is then clamped to `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD` (default $25; 0 disables the exemption and rejects instead of clamping) with a `[mint-authority-cap]` audit tag — blacklist/freeze/token-risk gates downstream are unchanged. The renounce reject itself stays market-scan-only, but a runner pool admitted via another managed path carries the same size cap when the exemption conditions hold.
3. `strategy.computeMetrics` produces pure metrics (fee/IL, volume authenticity, bin utilization, TVL velocity vs the previous `pool_snapshots` row). Metrics whose inputs are unavailable are reported as explicit "unknown" (`hasMeasuredVolume(metrics)` / `hasMeasuredFees(metrics)` / `binUtilizationKnown` on `PoolMetrics`); unknown metrics skip their pre-filter/EXIT gates with a warning and block ENTER (fail-closed), never fabricate 1.0. The known flags SPLIT by what each source actually measures: `hasMeasuredVolume(metrics)` is true exactly when `isMeasuredStatsSource(statsSource)` (datapi OR the shared geckoterminal secondary tag — DexScreener/GeckoTerminal — all publish REAL volume/TVL), but `hasMeasuredFees(metrics)` is **datapi-only**: fees are measured ONLY from the Data API's real per-pool fee data, while secondary-source fees are a binStep base-rate MODEL on real volume (`pool_fee_percentage` is null for every CL pool). Consequently the modeled secondary-source ratio is EXCLUDED from every consumer — the `fee/IL < 0.5` EXIT (which additionally requires `binUtilizationKnown`), the `[fee-il-gate]` hard ENTER floor, the ×1.5 ENTER candidate requirement, the `weightedEntryScore` fee term, paper fee accrual, the paper rebalance benefit estimate, and ENTER/REBALANCE/HOLD confidence (`entryConfidenceForMetrics`/`laneConfidenceFromMetrics` derive unmeasured-fee confidence from known signals — volume authenticity + bin utilization + momentum — never the modeled ratio) all **skip it rather than acting on it** — and under `statsSource: "heuristic"` (fabricated volume AND fees) BOTH flags are false so neither volume nor fee gates act on fabricated numbers — a made-up-low ratio neither forces an exit nor blocks entry. Exclusion, not directional trust: the Data API exposes per-pool `baseFeePct`, so the generic `0.0025 + binStep/1e4` model can OVERSTATE a pool's real base fee — the modeled ratio can OVERSTATE economics — so it gets no vote in EITHER direction. A high-quality secondary-source pool can still ENTER via the volume candidate path on the MEASURED conditions (its volume IS real), with the fee signal absent (neither helps nor hurts). The volume-authenticity fee-rate-band component is skipped when fees are unmeasured (`checkVolumeAuthenticity(pool, feesMeasured = statsSource === "datapi")`): the generic fee model exceeds the 2% upper band for high-binStep pools (binStep > 175) and would otherwise subtract its 0.2 penalty from REAL volume authenticity — so under either secondary source only the real volume/TVL-ratio and low-TVL-wash components score, and the modeled fee rate cannot push a healthy pool under the strict `volumeAuth > 0.8` ENTER gate or into a volume-authenticity EXIT. `binUtilizationKnown` is source-independent (on-chain bins) but requires STOCKED bins: with no stocked bin the IL concentration multiplier falls back to its minimum (1×), so the flag reports unknown rather than a fabricated known-zero. The `[fee-il-gate]` ENTER skip under heuristic does not admit the pool: the volume candidate gate requires `hasMeasuredVolume(metrics)`, so a heuristic pool still cannot enter (it is held, not rejected for a fabricated ratio).
4. Pre-filter skips pools below `MIN_POOL_TVL_USD`, `VOLUME_AUTH_THRESHOLD` or `MIN_BIN_UTILIZATION`.
5. `memory.getRelevantContext` recalls recent warnings/patterns (errors swallowed).
6. Decision rules evaluate per position, in order: `EXIT` → `REBALANCE` → `HOLD`, then at most one `ENTER` per pool. Deterministic `EXIT` conditions (TVL drop, low fee/IL, volume authenticity, volatility gate, trailing stop) only fire for pools with a tracked position — positionless pools take the ENTER/HOLD path only. The trailing stop is equity-based (mark + banked fees net of recompounded vs the equity peak) and exempts launch-mode positions (the launch lifecycle's own drawdown owns their downside). Pool-level EXIT triggers exit every position on the pool; the trailing stop, OOR tracking and REBALANCE evaluation run independently per position (see Multiple positions per pool). An OOR or low-yield EXIT puts the pool behind a re-entry cooldown (`OOR_COOLDOWN_MS`, escalating to `REPEAT_OOR_COOLDOWN_MS` after repeated OOR exits); with `FEE_DENSITY_COOLDOWNS` on, the low-yield cooldown is linearly interpolated between the static `OOR_COOLDOWN_MS` and `FEE_DENSITY_COOLDOWN_MIN_MS` by the Data-API-measured fee density (`fees24hUsd / tvlUsd` per day), so high-fee-density pools re-enter sooner while thin pools stay cooled down — modeled (DexScreener/gecko) and fabricated (heuristic) fees are excluded, and the duration falls back to the static cooldown whenever measured fees are unavailable. **AX-X expectancy guards (984-close taxonomy):** (a) **Min ticket** — the effective minimum is `max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity × MIN_ENTRY_SIZE_PCT)` (percentage floor default `0` = off); a FINALIZED entry size (post risk-cap/allocation, enforced in the shared execution tail for normal/launch/hot-window/fallen-angel lanes and at the redeploy final-size check; SOL-budget resizes floor at the effective minimum too) that is positive but below the minimum is skipped with an audited `[min-ticket]` decision + warning memory — never raised to meet the floor, never an execution failure/backoff (sub-$10 PF 0.58, $10–25 PF 0.77, $25–100 PF 1.03 on-chain). The **percentage** ceiling is dynamic and GLOBAL across every ENTER lane (normal, launch, hot-window, fallen-angel, idle-redeploy): every finalized ENTER is capped at `equity × MAX_ENTRY_SIZE_PCT` (`0` = off), while the static `MAX_ENTRY_SIZE_USD` remains the conservative-lane absolute cap and lane-specific maxima (hot/launch/idle-redeploy) still apply. (b) **Single-sided meme block** — a BALANCE-DRIVEN single-sided deposit into a non-major leg (major = SOL mint or `STABLECOIN_MINTS`) is refused: entry-prep falls through to auto-swap funding first (`singleSidedNativeDeposit`), and the adapter fails closed with `[single-sided-meme]` when prep is skipped (`resolveHeldLegSingleSided`). The FORCED single-sided-X shape is deliberately exempt — funding tokenX (routinely the memecoin leg) via SOL swaps IS the runner/launch dip-entry design; falling-knife runner entries are instead caught at the lane gates. (c) **Falling-knife drift supplement** — the runner/launch drift gates still fail OPEN on unknown bin drift (cold ring), EXCEPT when the known ~24h snapshot change (≥20h anchor span in `engine/scan-set.ts` `windowPriceChangePct`) shows a drop beyond −25% on a pool with a non-major leg (`isKnownFallingKnife`); true cold starts (no 20h history) stay fail-open, and known drift always governs. (d) **Per-pool consecutive-loss breaker** — `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES` (default 0 = off, independent of `POOL_PNL_KILL_SWITCH_ENABLED`) arms the same persisted pool cooldown after N consecutive PRICED losing closes on one pool (`findConsecutiveLossTrips` in `engine/pool-pnl-kill-switch.ts`; NULL realized neither counts nor breaks the streak, a priced win/flat resets it), with `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS` defaulting to the trailing-sum cooldown. (e) **Exit-impact probe** — for hot-window/runner-launch ENTERs only (normal lane unchanged), after sizing is finalized in the shared execution tail, the worst-case exit leg (100% of the deposit for single-sided/SOL-funded shapes, else the non-major leg's half, priced from `PoolState` token prices) is quoted as a Jupiter sell (`engine/exit-impact.ts`, quote-only via the typed `quoteSwap` seam, never submitted); quoted impact `1 − output/spot` strictly above `EXIT_IMPACT_MAX_PCT` (default 0.05, `EXIT_IMPACT_ENABLED` default true) SKIPS the entry with an audited `[exit-impact]` decision + warning memory — capacity-style (no execution failure/backoff), mirroring `[wallet-reserve]`. Quote failure/unpriceable legs fail OPEN with a warn + reasoning audit note. Field basis (2026-12-14): WEIGHTS/SOL hot entries lost 15.7% selling the converted meme leg vs spot on a binStep-100 pool while marks showed −$0.39. `binStep > 20` is deliberately NOT gated (evidence dominated by one −$5.32/37-pos bucket). (f) **Settlement sale-impact guard + hot loss re-entry block** — before submitting a settlement sale, the quoted SOL out is compared against the token leg's spot value (`settlementQuoteShortfallPct`); a shortfall over `SETTLEMENT_MAX_IMPACT_PCT` (default 5%) sells only the largest probed prefix (½/¼/⅛, ≤3 extra quotes; the ⅛ floor sells anyway rather than stranding) and re-queues the remainder as a fresh pending job under the same expiry — Jupiter's reported `priceImpactBps` (adapter-capped at 100bps) did NOT catch the 2026-12-14 WEIGHTS sale's 15.7% spot shortfall, so the guard keys on quoted-vs-spot. An unpriceable spot leg fails open to the plain sale; unquotable sizes stay retryable with amounts intact. Separately, a hot-window ENTER is blocked for `HOT_WINDOW_REENTRY_BLOCK_MS` (default 1h, 0 disables) after a losing hot close on the same pool, evaluated at ENTER time from the closed row (`getLatestHotWindowLossCloseAt`) so settlement-actualized losses count.
7. `risk.evaluate` gates execution per decision: `EXIT` is always approved first (capital protection beats the confidence gate), then the confidence gate and remaining structural checks. `HOLD` skips risk evaluation entirely (it executes nothing; rejections used to spam warning memory and suppress the good-HOLD branch). Portfolio value for the drawdown/allocation/size gates is `walletBalanceUsd + Σ openPositions.currentValueUsd`; the per-pool gates measure the pool's AGGREGATE exposure across all its positions.
8. `audit.recordDecision` logs every decision (errors swallowed).
9. Execution updates the in-memory `trackedPositions` Map (keyed by position identity, not pool address) and persists to SQLite via `db.savePosition`. EXIT soft-closes the targeted row via `db.closePosition(positionId, …)` (sets `closed_at` + `realized_pnl_usd`, row kept for history). An unknown close stays tracked as pending exposure until chain resolution; chain absence closes the retained row with `realized_pnl_usd = NULL`. `db.deletePosition` is reserved for true cleanup (stale paper rows and identity replacement).

### Market-scan mode (universe-driven trading, no manual watchlist)

When `MARKET_SCAN_ENABLED=true`, `WATCHLIST_POOLS` becomes an OPTIONAL manual overlay: the engine continuously scans the Meteora universe and trades the best pools without any whitelist.

- **Universe refresh** (`MARKET_SCAN_REFRESH_INTERVAL_MS`, default 30 min): `adapter.discoverPoolsTopPages` fetches the top-N pages (`MARKET_SCAN_UNIVERSE_PAGES`, default 3) on BOTH axes (TVL-desc + fee/TVL-desc, deduped; `MARKET_SCAN_UNIVERSE_SORT=fee` keeps the single-axis fee fetch) plus, in dual-axis mode, ONE newest-first page (`pool_created_at:desc`, `MARKET_SCAN_UNIVERSE_CREATED_AXIS` default true) so <1h-old pools enter the fetched universe before they rank — in one call, no rotating-page semantics, no 50-row slice. A fetch merging <50% of the previous fetch (partial page failures isolate to `[]` in the adapter) keeps the last ranked set instead of silently truncating the universe.
- **Market gate** (`engine/market-gate.ts`, pure): admits pools by TVL (`MARKET_SCAN_MIN_TVL_USD`), annualized fee APR (`MARKET_SCAN_MIN_FEE_APR`, fees24h×365/tvl×100), volume turnover (`MARKET_SCAN_MIN_TURNOVER`/`MARKET_SCAN_MAX_TURNOVER`, defaults 0.02–50x, guard against dead/wash pools), bin-step band (`MARKET_SCAN_MIN_BIN_STEP`/`MARKET_SCAN_MAX_BIN_STEP`), and a token-safety pre-filter (verified/freeze-disabled/holders via the Data API list payload — stablecoins and SOL always pass; metadata absent fails open). Ranked by the STABLE fee APR (min across fee/TVL windows — the admission spike guard's basis; 24h fees at half credit when <2 windows are usable) × a liquidity factor capped at 1.0 (no depth bonus above ~$1M TVL — production data shows >$500k pools are breakeven churn at our sizes). The raw 24h `feeAprPct` is still carried on the rank for consumers that need it.
- **Persisted safety exclusions (#591)** (`engine/universe-safety-exclusion.ts`): a positionless pool rejected by a deterministic pre-runner gate on a successful mint read (unsafe Token-2022 extensions, or a charging transfer fee while `ALLOW_TRANSFER_FEE_TOKENS` is off) persists a 24h exclusion in the metadata table (`univ-safety-excl:<pool>`, count-bounded, expired rows pruned at load). The entry is fingerprint-bound to the pool's exact mints + the transfer-fee flag, so expiry, a mint change, or a config flip forces a full re-screen; transient mint-read failures and runner-exemption-dependent (mint-authority) verdicts never persist. While active, the market gate rejects the pool before ranking (freeing TOP_K slots, `[universe-safety-exclusion]` reason), `rebuildPoolsToScan()` drops it from the scan set, and datapi/token-risk/active-slice prefetches skip it — zero pool/mint RPC and no repeat audit per cycle. Held positions always bypass exclusion and keep full exit evaluation; exclusion can only ever exclude, never admit.
- **Active set**: the top-K (`MARKET_SCAN_TOP_K`, capped by `MARKET_SCAN_MAX_POOLS`) are rebuilt into `marketScanPools` every refresh; `rebuildPoolsToScan()` assembles the per-cycle scan set = watchlist ∪ market top-K ∪ eligible autonomous candidates ∪ fallen-angel candidates ∪ held-position pools (exits never stall). Pools that stop qualifying drop out next cycle.
- **Trade execution**: market pools are NOT gated by candidate eligibility — they flow straight into the per-pool scan loop where the FULL existing gate chain runs before any ENTER (blacklist/freeze/token-risk, metrics, pre-filter, fee/IL, volume auth, bin utilization, risk gates, allocation). The ENTER "unmanaged pool" guard accepts `marketScanPools`; idle-redeploy and per-cycle reconcile include them too.
- **Candidates**: when `autonomousTokenMode != off`, the ranked market pools also feed the existing `token_candidates` lifecycle (health scans → eligible) for observability.
- **Cadence**: `SCAN_INTERVAL_MS` bounds decision frequency; a 60 s interval with `MAX_OPEN_POSITIONS` raised enables high-frequency in/out (hundreds of round-trips/day) once capital supports it. Cycle duration grows with the active set — keep `MARKET_SCAN_TOP_K` in the tens for sub-minute cycles. The scheduler paces start-to-start (next cycle anchored to the previous start; overruns start immediately with a WARN and never overlap), so effective cadence ≈ the configured interval when cycles fit — cycle-counted gates (trailing confirms, OOR grace, TA window sizing) therefore track wall-clock as configured. Held pools scan FIRST (`buildActiveScanSet` orders held pools before every candidate group), and the opt-in `SCAN_CYCLE_BUDGET_MS` (default `0` = off) caps the new-pool tail: once a cycle has consumed the budget, remaining new pools are skipped that cycle (`budgetSkipped` in the cycle-complete log) while held pools always evaluate — so EXIT timeliness never waits behind candidate scanning, and an overrun cycle sheds candidates instead of growing unbounded. Per-pool evaluation stays sequential (it mutates tracked positions, paper cash, APR rings and DB rows); there is no concurrent prefetch split. RPC 429s are dampened in `retryEffectWithBackoff` (a total retry-sleep budget per logical call, `Retry-After` honoured within it) and per-endpoint in `rpcCall` (a rate-limited leg is parked for its `Retry-After` window, fallback 30s, instead of being re-hammered pool-by-pool; all-legs-parked fails fast through the existing circuit-breaker-open channel, so fail-open callers are unchanged).

### Market-runner lane (high-yield rotation, paper-first)

When `MARKET_SCAN_RUNNER_ENABLED=true`, a pool admitted to the scan set via **any managed path** (watchlist, market top-K, eligible autonomous candidates, or the launch radar — the same set the ENTER unmanaged-pool guard accepts; bare market top-K membership left equally-hot watchlist pools on the normal lane `[ta-gate]`-blocked forever, field PUNCH/SOL ~8600% APR 161×) whose **measured** (datapi) fee APR clears `MARKET_SCAN_RUNNER_MIN_FEE_APR` (default 500%) enters with the **LAUNCH posture** — time-boxed, dip-anchored below-market band, 0.25 drawdown stop, dip scale-in (plus opt-in winner scale-in: `LAUNCH_WINNER_SCALE_IN_ENABLED`, default off — size up when price rises a full step above anchor with positive equity, band re-centered at market) — instead of the flat normal posture. The engine then holds HIGH-YIELD pools (memecoin runners at 1,500-10,000% APR) rather than flat majors. Classification is measured-only (`pool.statsSource === "datapi"`): modeled secondary/heuristic fees never route a pool into the runner posture (same exclusion as paper fee accrual). Runner entries carry `positionMode: "launch"` so the launch lifecycle (timebox/decay/drawdown/scale-in) governs them, and they consume the launch cap. Runner identity (`launchRunner`) is stamped only from dispatch lane provenance (`isRunnerLaunchEntry` / the paper SOL deep-bid research lane / the idle-redeploy runner lane), never from a dip offset alone — normal-lane TA limit-proxy/support and TP-rearm dip entries stay non-runners (#599; pending-ENTER reconcile carries the explicit provenance captured at submission). Runner-only consumers additionally require proper runner identity (`isLaunchRunnerPosition`: flag AND launch mode), so legacy mislabeled rows do not leak scale-in/bonus-stage/chase-up behavior. Scale-in top-ups are sized in the leg(s) the target band actually consumes (`scaleInBandLeg`/`scaleInTopUpLegUsd` in `engine/launch-position.ts`): wholly-below (upper edge at or under the active bin) dip bands fund tokenY only (the SDK's `depositOnlyY` with favorX=false), wholly-above bands tokenX only, and centered winner bands split both legs — and the fresh capital is credited to the matching entry leg(s) on both the live and paper ledgers (#600). Lean twins: `runner_provenance`, `scale_in_band_side_c`, `scale_in_topup_x_c`/`scale_in_topup_y_c` in `native/lean/PrismFormal/Kernels.lean` with parity vectors in `bench/lean-parity.test.ts`.

**Drift-aware admission.** The runner lane is drift-gate-exempt at the generic ENTER gate (the dip-ladder fills ON dips by design), but it enforces its OWN drift floor: `MARKET_SCAN_RUNNER_MIN_DRIFT_BINS` (default `-8`, mirroring the normal-lane `MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS`) rejects a runner whose net active-bin drift sits below the floor with an audited `[runner-drift-gate]` decision — a sustained decliner is never admitted even when its APR is enormous (the 2026-08 field incident: the lane bought a pool already bleeding for hours at −20 bins and tripped the daily drawdown pause). Unknown drift (no bin history) fails OPEN — it cannot prove a decline, so a cold-start pool still qualifies; `0` tolerates no negative drift. Accepted range is −100..0 (values below −100 clamp to −100, so there is no numeric disable — −100 is the effective floor). The same floor also drives the launch lane's `[launch-drift-gate]` when launch scanning is enabled, so lowering it for runners loosens launch admission too. The floor lives in `isMarketRunnerPool` (`engine/market-runner.ts`), so the drift-exempt bypass can no longer admit a pool the normal lane would have rejected.

**Persistence gate.** Runner admission AND rotation superiority must persist across `MARKET_SCAN_RUNNER_CONFIRM_CYCLES` (default 2) consecutive above-floor APR observations — a per-pool observation ring (`aprob:<pool>` in the metadata table, newest-first, max 4, stale-gap-aware, MEASURED (datapi) observations ONLY — a modeled gecko APR never satisfies the persistence proof). A single-cycle fee spike never qualifies a pool (rule: meaningful fee production across multiple consecutive observations).

**Normal-lane challenger rotation.** `NORMAL_LANE_ROTATION_ENABLED` (default false) lets a fully-vetted normal candidate (expected-profit + token-risk gates re-checked with real empirical time-in-range; slot-aware sizing when `ENTRY_SIZING_MODE=slot-aware`) replace the worst measured normal incumbent when the global open-position cap is blocking and the candidate's NET APR ≥ the worst normal held NET APR × `NORMAL_LANE_ROTATION_APR_MULT` (default 3). The arm carries `kind: "normal"` and the real candidate `timeInRangePct`; EXIT execution re-validates the recomputed challenger NET APR using that persisted in-range fraction (cancel-and-preserve on decay), alongside age maturity `MIN_YIELD_EXIT_AGE_MS`.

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
| `MARKET_SCAN_MIN_FEE_APR` | `100` | `25`-`50` (hot pools only; code default is 100) |

Systemic constraints, not config: (1) **RPC budget** — ~4-8 calls per pool per cycle (pool state, bins, positions, value marks, wallet, prices); 60 pools @ 60 s ≈ 4-8 RPS is fine on Helius paid tiers, 500 pools @ 10 s ≈ 100-200 RPS breaks standard tiers — active set × interval is the real scale equation; (2) **exit-and-re-enter on the same pool is blocked in one pass** (re-entry next cycle, 1 ENTER per pool per cycle); (3) the ENTER quality gates (volume auth > 0.8, fee/IL ≥ 1.2, bin utilization, token-risk) reject most pools most cycles — throughput = pools passing gates × cycles/day, so a high `MARKET_SCAN_MIN_FEE_APR` matters more than raising caps; (4) harness proposals never serialize the cycle — they are async DB-queue writes the daemon polls next cycle (see Agent runtime overlay), so proposer throughput is not a scan-cycle constraint. The `Scan cycle complete` log reports session rotation metrics (`rotation.entriesExecuted`, `rotation.exitsExecuted`, `rotation.avgPositionAgeMin`) so throughput is measurable.

### Wire-byte hygiene

- **Meter first, then claim.** `engine/wire-meter.ts` counts HTTP/RPC request and response bytes per `host|METHOD|template` (hostname only, never full URLs or Helius keys; loopback excluded; `PRISM_WIRE_METER=0` disables; `settleWireMeterResponses` before a cycle snapshot). It wraps global `fetch` and the fetch injected into every Solana `Connection` (SDK-internal reads included); per-cycle logs carry the snapshot. Prove wire reductions with the meter instead of asserting them.
- **Sliced RPC reads and batching.** Read only the slices/bounded pages a decision needs (`getBinsAroundActiveBin`, derived `MARKET_SCAN_UNIVERSE_PAGE_SIZE` budgets, capped crawls), and batch independent work into single calls (batched `fetchTokenPrices`, batched Jupiter token-risk ≤100 mints, `Effect.all` with explicit concurrency where independent). Avoid whole-account/whole-universe fetches on hot paths.
- **RPC pool strategy, batch-capability learning, and the V2 wallet cache (free-tier resilience, #614).** `RPC_POOL_STRATEGY=sticky` (default) keeps healthy traffic on the primary leg(s) and uses configured fallbacks only while every primary is cooling/open; `spread` (opt-in) load-balances across every healthy primary+fallback leg via the `engine/adapter/live/context.ts` pool — for multi-provider keyless free pools, never a substitute for per-leg pacing. An endpoint that rejects a JSON-RPC batch array is *learned* batch-incapable (`supportsBatch = false`, no breaker strike, no 30 s rate-limit park) and skipped only for batch calls, rotating to a batch-capable leg (the caller falls back to individual reads if none exists) — so one batch-hostile free endpoint cannot cascade circuit-open across the pool; single calls on that leg are unaffected. On Helius endpoints, wallet position discovery uses raw `getProgramAccountsV2` (cursor pagination, `engine/adapter/live/program-accounts.ts`) with fallback to legacy `getProgramAccounts` on unsupported-method/params errors, and the wallet position head+tail snapshot is cached and shared by reconcile, external-close reconcile, and the ATA-reclaim exclusion read for half the scan interval (capped at 4 minutes, generation-guarded and invalidated on every mutating tx) — never serve it across a mutation.
- **Compression and streaming.** Responses may be compressed — the meter counts decompressed body bytes without buffering the caller's stream; do not buffer or re-read large responses just to measure them. Prefer endpoints/bodies that stay small over paginating after the fact.

### Wallet balance (walletBalanceUsd)

`walletBalanceUsd` is a **per-cycle chain reconciliation**, not an incremental ledger. It is read **once at the top of `runScanCycle`** (before the per-pool loop) in `program.ts` and reused for every pool's risk/sizing context in that cycle — a transient read never fails an individual pool, and one cycle shares one consistent figure for `portfolioValueUsd = walletBalanceUsd + Σ openPositions.currentValueUsd` and the `min(walletBalanceUsd * 0.5, …)` size cap.

- **What it counts (live):** native SOL lamports (`getBalance`) plus **every SPL token account the wallet holds across BOTH the Token Program and Token-2022** — two unfiltered `getParsedTokenAccountsByOwner` reads, zero-amount (rent-only) ATAs skipped, amounts accumulated per mint. This includes wSOL ATAs (distinct storage from native SOL, so no double-count) and the pool-token residues / single-sided-entry leftovers / reward mints the old SOL+USDC-only read left invisible.
- **Valuation is fail-closed:** all discovered mints plus native SOL are priced in ONE batched `fetchTokenPrices(allMints, { useFallback: false })` (Jupiter accepts the csv; the price chain handles caching). A token with **no finite USD valuation is SKIPPED**; it warns once while it remains unpriced across snapshots and can warn again after it resolves and becomes unpriced later. The throughput warning reports the current wallet snapshot's unpriced mint count. There is deliberately **NO hardcoded fallback price** in the wallet path (the old hardcoded `$165` SOL fallback is how a SOL-heavy wallet over-reported by ~$27). A transient provider miss bridges with the mint's **last observed live price within a 1-hour grace window** (field incident 2026-12-15: one price-provider miss dropped a held token to $0, collapsing wallet equity ~40% and falsely arming `daily_drawdown` after an empty-reap); never-priced mints and prices older than 1h stay excluded, and the grace never applies to entry-leg sizing (`fetchEntryPrices` still requires live prices). Shrinking the measured portfolio only pauses new entries; EXITs stay free and sizing keeps its own min floor, so capital is protected. An RPC/parse error in the read fails the Effect (the caller degrades). The adapter's static price-fallback map is stablecoins-only (USDC/USDT/USDS at $1) — SOL/JitoSOL/JUP were removed (the old `$165` SOL entry sized SOL legs at a stale price), so an unresolved volatile price resolves to 0 and entry-leg sizing fails closed; `SOL_PRICE_USD` (default 150) remains only the config fallback for consumers with no live/cycle price, while scale-in reservations and in-scope gas-USD sites use the cycle effective price `min(config, live)` — realized-PnL SOL denomination is NOT such a consumer: it keys off the full validated live cycle price (`liveCycleSolPriceUsd`, fetched every live cycle; unknown → SOL twin NULL, issue #620).
- **Live read failure degrades, never fails a pool:** on a failed wallet read the cycle reuses the last known value (stale) with **one** `console.error` warn for that cycle, and keeps evaluating every pool. Paper mode (and walletless live) uses `config.paperPortfolioUsd` and never touches the chain read. The previous per-pool "live + no EXIT pending + read failed → fail the pool" branch is removed.
- **Post-attempt refresh:** after any live ENTER/EXIT attempt, including a failed or unknown result, the cycle re-reads the wallet before sizing later pools. A failed re-read blocks further entries for that cycle. An unknown close also blocks further entries even when the re-read succeeds, because returned cash and retained pending exposure may overlap until chain resolution.
- **Cache + invalidation:** the 30s adapter cache (`cachedWalletBalance`) is invalidated after every mutating tx and on every `enterPosition` / `exitPosition` attempt, including broadcast/confirmation failure. `enterPosition` still invalidates **AFTER** a successful `confirmTransaction` before measuring entry overhead — invalidating too early re-fills the cache with the pre-tx balance — and an `ensuring` invalidation covers every failure path.

### Batch wallet-reserve gate (SOL-funded entries, issue #170)

In SOL-funded mode (autonomous `canary`/`live`), entries buy pool-token deficits with native-SOL swaps. Without a batch-level check, the first 1-2 swaps of a qualifying batch drain the wallet and every later entry fails `INSUFFICIENT_BALANCE_AFTER_SWAP` → `consecutiveExecutionFailures` trips the `execution_failures` safety pause → the whole agent pauses (zero fees earned during the pause, repeat-cycle re-pause). The gate:

- **Per-cycle SOL budget:** read once at the top of `runScanCycle` via `adapter.getNativeSolBalance()`; `freeEntrySolLamports` = wallet SOL − `GAS_RESERVE_LAMPORTS` (the gas reserve is never spendable). A failed read leaves the budget UNKNOWN and the gate skips entries fail-closed — never commit SOL the engine cannot confirm exists. Refreshed from chain after every live ENTER/EXIT attempt (a failed ENTER may still have landed a partial prep swap; an EXIT may return SOL), failing closed to 0 on read failure.
- **Per-entry estimate** (`estimateEntrySolLamports` in `engine/entry-sol-budget.ts`): the existing `MIN_SOL_FOR_ENTRY_LAMPORTS` (0.18 SOL) per-entry floor (gas + rent + ATA + priority fee) plus the SOL-funded portion of the position size (`× 1.01` slippage buffer; the whole entry in solFunded mode, else the pool's SOL leg half) plus the `SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS` wSOL-wrap buffer when the pool has a native-SOL leg. Over-estimating is safe — the gate only skips. The USD→lamports conversion keys off the **live SOL price** (conservatively floored at `config.solPriceUsd` — a lower price prices the same USD at more lamports), read once per cycle alongside the balance; a failed live-price read fails closed like a failed balance read. Practical consequence: the per-entry requirement is `0.18 + 0.05 (wrap) + size × 1.01 / SOL price` SOL, so it scales with BOTH the entry cap and the SOL price rather than being a fixed dollar floor — ≈0.42 SOL ≈ $44 at a $20 cap with SOL at $105, ≈0.30 SOL at a $5 cap, but ≈0.35–0.9 SOL when the cap is raised toward the $500 default. There is no universal "you need $X" number: compare free SOL against the formula for the configured cap. A wallet that cannot fund even one entry has all entries skipped — the correct fail-closed outcome, not a pause. Top up SOL, lower `MAX_ENTRY_SIZE_USD`, or raise the wallet before autonomous mode funds entries.
- **Skip, never fail:** an ENTER that does not fit the budget is SKIPPED with an audited `[wallet-reserve]` decision (riskResult `approved: false`) + warning memory; an applied agent proposal follows the failed-execution contract (retained for retry next cycle). It is **not** counted as a pool failure and does **not** arm the entry-failure backoff (the pool re-qualifies next cycle) — capacity-limited skips can never trip the `execution_failures` pause. The gate runs in the in-slot ENTER tail (after risk approval, before `executeLive`) and in the idle-redeploy pass's live path.
- **Pause-breaker exemption (SOL-funded mode only):** in `solFundedEntryMode`, an ENTER failing with a funding-condition error (`isEntryFundingConditionError`: insufficient token balance / `INSUFFICIENT_USDC_BALANCE` / `INSUFFICIENT_BALANCE_AFTER_SWAP` / insufficient SOL, or a pre-chain `SWAP_QUOTE_FAILED` that cannot cover the token deficit) is treated as capacity-limited — it does not increment `consecutiveExecutionFailures` nor `cycle.poolsFailed` (the existing 30min-6h entry-failure backoff still arms, stopping same-pool retry storms). The `execution_failures` pause fires only on genuine swap/execution errors. Plain live (USDC-funded) mode is NOT exempted: the batch gate does not run there, so funding failures keep their pause-breaker teeth.
- **Ordering:** the existing scan order already funds the highest stable-APR qualifiers first in market-scan mode (`marketScanPools` is inserted in stable-APR rank at refresh), so the budget is spent on the best pools before lower-ranked ones are skipped; watchlist pools (user-approved) scan before the market universe by design.

### Position persistence

`trackedPositions` is only an in-memory cache, keyed by **position identity** (`PositionRecord.positionId`): the on-chain position pubkey for live positions, a stable synthetic `paper-<pool>-<uuid>` id for paper positions. At startup `program.ts` loads active rows plus durable pending-close rows into the Map by `position_id`, and every state change (ENTER, EXIT, REBALANCE, trailing-stop update, fee claim) is written back to SQLite per position row. `getAllPositions` excludes rows with `paper_exited_at`, `closed_at`, or `close_pending_verification_at` set; pending rows are restored separately so they still count as exposure and capacity. History queries (`getClosedPositions`) return closed and paper-exited rows. Every per-position DB method (`getPosition`, `closePosition`, `markPaperExited`, `deletePosition`, `updatePositionValue`) takes the position id — pool addresses are no longer unique keys.

**Storage lifecycle (AX-T).** Bounded stores for small boxes: `pool_snapshots` prune daily at `SNAPSHOT_RETENTION_DAYS` (14), `audit` decisions daily at `AUDIT_RETENTION_DAYS` (30), and `signal_snapshots` daily at `SIGNAL_SNAPSHOT_RETENTION_DAYS` (30), and **closed** venue paper-book rows (`raydium_paper_positions`/`orca_paper_positions`/`dlmm_pro_paper_positions`) daily at `PAPER_BOOK_RETENTION_DAYS` (30; open rows are never pruned) — all via bounded 2000-row chunks capped at 5 chunks per table per prune tick so large backlogs drain without a WAL spike (`prism db compact` prunes the same closed paper rows offline). The audit table is the fastest-growing table (one row per pool proposal per cycle with a COMPACT metrics projection — scalars only, `bins: []`, ~0.7 KB/row since AX-PERF; the pre-compaction full-bin blob was ~900MB/15d on live before retention). Vec memories expire in the daily retention block (`pruneMemory`) with category TTLs (warning 7d / pattern 30d / outcome 90d) plus a hard 30d max-age prune and a 5000-row cap, deleted in chunks, and `insertMemory` dedupes identical unexpired entries. DB open applies `journal_size_limit = 64 MiB`, and retention runs `PRAGMA optimize` + `wal_checkpoint(PASSIVE)` + `incremental_vacuum(200)` (when `auto_vacuum = INCREMENTAL`). `logs/audit-trail.jsonl` rotates at `PRISM_AUDIT_LOG_MAX_MB` (64 MiB default) to gzip archives keeping `PRISM_AUDIT_LOG_MAX_FILES` (3 default); `logs/engine.log` rotates at startup the same way. All log/DB files are mode `0600`. `prism db compact` performs offline chunked compaction/pruning + `VACUUM` + incremental auto_vacuum conversion and refuses while `dev.lock` is active. `positions`/`position_events` are never pruned; freed pages return via freelist reuse/incremental vacuum.

### Multiple positions per pool (Wave 10)

DLMM natively supports many positions per pool (a tight+wide range pair is a normal power-user strategy), and so does Prism: a pool may hold up to `MAX_POSITIONS_PER_POOL` positions (default 2; set 1 for legacy single-position behavior), and `MAX_OPEN_POSITIONS` still caps total open positions portfolio-wide.

- **Key model.** The `positions` table is keyed by `position_id` (migration v18 rebuilds the table; live rows keep their pubkey, legacy paper rows get `paper-<pool>` synthetic ids). `position_events` gained a `position_id` column (backfilled from `position_pubkey`) so lifecycle events stay attributable per position, paper included.
- **Risk gate 2 rework.** The old duplicate-pool guard ("Already holding position in pool — use REBALANCE instead") is replaced by the per-pool position-count cap: ENTER is rejected only when the pool is at `MAX_POSITIONS_PER_POOL`. Per-pool exposure is bounded by the allocation framework across the SUM of that pool's positions: `evaluatePerPoolAllocation` and risk gate 6 both compute `poolCap = maxPerPoolAllocationPct × portfolioValue − Σ poolPositions.currentValueUsd` and cap/reject the proposed size against the remaining headroom.
- **Decision loop.** `evaluatePool` returns one decision per held position plus at most one ENTER per pool-cycle. The ENTER slot is skipped when any position of the pool exits in the same cycle (never exit-and-reenter in one pass). `AgentDecision.positionId` carries the target position through risk evaluation and execution; untargeted EXIT/REBALANCE decisions resolve to the pool's single position or fail closed when ambiguous.
- **Reconcile.** `reconcilePositions` matches on-chain positions to rows by `position_pubkey`: a tracked live position missing from the wallet's authoritative on-chain set is closed with `realized_pnl_usd = NULL` and a resolution event, while its ledger row is retained; range drift syncs onto the record with the same pubkey; a mint-prefix token symbol snapshotted at adoption (`mint.slice(0, 4)`) is rewritten from the pool's current mints/symbols and persisted in the same pass; a newly discovered on-chain position adds a new row — on any pool while `RECONCILE_ADOPT_EXTERNAL_POSITIONS` is on (default; manual UI trades included), on scan-set pools only while it is off (unwatched positions warn once per pubkey per process) — and a second position on an already-tracked pool is discovered, not skipped. **Paper mode never adopts** (`paperMode` threaded into reconcile): a paper profile carrying a wallet key must not leak live chain positions into the paper book even on scan-set pools. Data API fallback is add-only and never closes or removes a row; its crawl pages until `hasNext` is false / `totalCount` is reached (10-page cap) and **fails** on HTTP/network errors (never a fake-success empty portfolio), so chain-fail + DataAPI-fail returns `succeeded: false` and keeps every tracked position unresolved. **TX-history backfill** (`TX_HISTORY_RECONCILE_ENABLED`, default off, live-only; `engine/tx-history-reconcile.ts`): reconcile is point-in-time, so a position opened AND closed between reconciles (or during downtime) leaves no row — the opt-in sweep pages wallet signatures from a metadata watermark (`tx_history_last_signature`/`_ts`, advanced only on a complete sweep — and any sweep with an unread transaction in the window defers every write, so a provisional close picked from an incomplete fold can never become unrecoverable on replay), decodes DLMM instructions (top-level + inner), and inserts closed-missed rows (`closedAt` set, `realized_pnl_usd`/`_sol` NULL, token-delta atomics + signatures in ENTER/EXIT event metadata — no fabricated historical pricing), respecting the same adoption/scan-set policy and never touching `trackedPositions`. The sweep runs over a dedicated deduped multi-RPC pool (`TX_HISTORY_RPC_URL` + `TX_HISTORY_RPC_FALLBACK_URL`, defaulting to the adapter's `SOLANA_RPC_URL` + `SOLANA_RPC_FALLBACK_URL` when unset/empty, so keyless PublicNode/Pocket-style history endpoints never share quota with wallet-holding reads), with per-leg 429 parking/rotation and pool-wide start-to-start pacing (`TX_HISTORY_RPC_MIN_INTERVAL_MS`, default 250ms, covering retries/rotation while leaving adapter pacing untouched), and works **keyless** over standard JSON-RPC: with no Helius host/key (or when enhanced fails) it candidate-detects by DLMM instruction decode and computes wallet token deltas from `getTransaction` `meta.pre/postTokenBalances` — Helius enhanced is an optional accelerator, never a requirement, so zero-paid-key boxes backfill over the free public RPC legs (rate limits/no SLA; a dead leg parks and fails over instead of wedging the watermark).
- **Events & alerts.** `position_events` rows carry both `pool_address` and `position_id`; per-position flows (OOR tracking, range-consumption warnings, fee claims, exits) target the right row. Telegram alert cooldowns key on `type + pool + positionId` for position-originated alerts so two positions on one pool throttle independently.
- **CLI.** `prism portfolio` and `prism portfolio history` list every position individually, each labeled with a `Position:` identity line (pubkey or synthetic id); summaries aggregate across all positions. `prism status` adds a `capitalEfficiency` block (deployed/idle cash, deployment %, slot utilization, largest-position share) to JSON/human output; ratios stay null when the wallet/equity is unknown.

### PnL accounting

Each position row carries `entry_price_usd` (pool `currentPrice` at ENTER), `entry_amount_x_usd` / `entry_amount_y_usd` (USD value of each leg at entry — 50/50 for a two-sided entry, full-size/zero for a single-sided entry, as executed and reported by the adapter), `cumulative_fees_claimed_usd`, `closed_at` and `realized_pnl_usd`. Every lifecycle transition also appends to the append-only `position_events` log (`ENTER` / `EXIT` / `REBALANCE` / `CLAIM` / `COMPOUND` with value, fees, price and metadata — ENTER metadata records `depositMode` and `strategyShape`).

`depositedUsd` is the cost basis. Auto-compounded fees become new cost basis when redeposited (they were already counted in `cumulative_fees_claimed_usd` when claimed, so total-PnL math stays continuous); `currentValueUsd` and `highestValueUsd` adjust in lockstep via `applyCompoundToCostBasis` in `engine/pnl.ts` so PnL is not distorted. `highestValueUsd` tracks the trailing-stop EQUITY peak (mark + banked fees/rewards net of recompounded amounts — `trailingEquityUsd` in `engine/cycle/launch-helpers.ts`), so the trailing stop and launch drawdown measure drawdown on the same stock the loss-cap uses; the fee-blind mark-only peak crystallized round trips on fee-positive positions. Launch-mode positions are exempt from the generic trailing stop (the launch lifecycle's own drawdown owns their downside — a dip-anchored runner sits underwater by design pre-fill). Pure analytics live in `engine/pnl.ts`: unrealized PnL = `currentValueUsd + cumulativeFeesClaimedUsd + cumulativeRewardsClaimedUsd − depositedUsd` (rewards added in Wave 8 — see Farm rewards); HODL benchmark = `entryAmountXUsd × (currentPrice / entryPrice) + entryAmountYUsd`; fee APR = fees / cost basis annualized by position age (fee-pure — never includes rewards); time-in-range is approximated as `1 − (current OOR stint / age)` (recovered past stints are not tracked and count as in-range time — a documented overestimate).

**Both sides of realized PnL must be LIKE-MEASURED.** The exit measures the whole wallet delta (principal + swept fees + the **rent refund** for the position, its bin arrays and its ATAs); the entry therefore measures the same delta and stores the gap beyond the deposit in `entry_overhead_usd`. The exit subtracts it (`netWithdrawnUsd`) before realized is computed. Do not "simplify" this away: from 2026-08-09 (#205) to 2026-11-26 the exit measured the delta while the entry recorded only `positionSizeUsd`, so **every clean close booked ~0.045 SOL of refunded rent as profit** (+16% on a $20 position). That inverted the sign of the ledger and disarmed `REALIZED_PNL_HALT`, `POOL_PNL_KILL_SWITCH_ENABLED`, rule attribution and the agent overlay for three months. `prism audit-pnl` re-derives every close and fails on drift; `entryOverheadUsd` **null or a stored 0** on a live close after 2026-08-09 means the row's realized value is gross of rent and must be treated as unknown (`hasMeasuredEntryOverhead` in `engine/pnl.ts` — a funded entry always pays rent, so 0 is a legacy unmeasured value from before `computeEntryOverheadUsd` returned null instead of a fabricated 0; `--apply-rent-backfill` voids it to NULL). If the rolling realized-PnL halt (`REALIZED_PNL_HALT_*`) deadlocks at 0 open positions — entries paused, so no new closes can net the window back above threshold — `prism resume --pnl-halt` records an override baseline (`realized_pnl_halt_override_at` metadata): only closes after the baseline count toward the halt, and only fresh post-override losses re-arm it (raising the threshold by hand is no longer needed).

Positions opened before migration v16 have NULL entry fields: analytics and the CLI degrade gracefully (no HODL benchmark / IL-vs-HODL — shown as `n/a` — and PnL falls back to the legacy `currentValueUsd − depositedUsd` model). The CLI surfaces all of this in `prism portfolio` (per-position + totals), `prism portfolio history` (realized PnL from `closed_at` rows) and `prism status`; the current price for the HODL benchmark comes from the latest `pool_snapshots` row. A zero entry leg is **not** NULL: single-sided entries produce a HODL benchmark from the held leg alone (`entryAmountXUsd × price ratio + 0`, or flat `entryAmountYUsd` for a Y-only entry).

**Realized PnL is computed from the exit withdrawal, not a mark.** `adapter.exitPosition` snapshots the position immediately before the close batch and returns the withdrawn/pending-fee atomics (principal + unswept fees via the `*ExcludeTransferFee` variants) plus a mint-based USD valuation (the SOL leg is measured from the native-balance delta, so the post-close read FORCES a fresh balance — the pre-close forced read populates the 30s cache with the pre-close value, and serving it post-close measures an exact-zero SOL withdrawal; field-verified 2026-12-12 on a FAUCAT/SOL close that booked −95% phantom. Defense-in-depth: an exact-zero native delta against a positive SOL snapshot falls back to the SDK snapshot as unmeasured, while a zero snapshot still measures as a genuine empty leg); the live EXIT realizes `realized = withdrawnUsd (incl. unswept fees + recompounded) + PRIOR cumulativeFeesClaimedUsd + cumulativeRewardsClaimedUsd − depositedUsd`. The exit sweep is credited into `cumulativeFeesClaimedUsd` / `cumulativeRewardsClaimedUsd` AFTER that computation (a `fee_claims` row + CLAIM event tagged `metadata.kind = "exit_sweep"` / `"exit_sweep_reward"`) — only for fee-APR / display / event continuity, never as a realized input — so recompounded fees (in both the withdrawal and the basis) and prior claims each count exactly once across every `FEE_DESTINATION` mode. **Live close costs are then debited:** `withdrawnUsd` is a mint-priced valuation taken BEFORE the tokens are swapped back to quote, so `liveCloseCostsUsd` (`engine/fee-capture.ts`) subtracts one exit-swap leg (`RUNNER_SWAP_COST_PCT`; entry slippage already appears as a smaller position than the cash spent, so charging the entry leg again would double-count), the entry + exit transactions (`HARVEST_TX_COST_USD_EST`) and per-day claim transactions (`FEE_CAPTURE_HARVEST_COST_USD`), recording the total as `modeledCostsUsd` on the EXIT event. The autonomous settlement path passes `swapCostPct: 0` (its `outputUsd` is post-swap) and debits only gas + claims. A manual `prism close` applies the same model. Before this the live figure was gross of every transaction cost — the number `REALIZED_PNL_HALT` and the per-pool kill switch read. When the withdrawal USD cannot be priced (any leg unpriced or amounts absent), realized is recorded as **NULL** (n/a) — never 0, never the last mark — with the raw atomic amounts + `lastMarkUsd` + `pricing: "unresolved"` in the EXIT event metadata, and a one-time warning memory entry; the close transaction is never blocked by pricing (closing bleeding liquidity outranks the ledger). **Both-legs-or-NULL is the invariant at every close site** (ledger, attributed settlement fill-in, manual `prism close`; field-verified 2026-12-12 after DB rows booked −100% of deposit on flat round trips and +rent on others): realized is either fully priced — both withdrawn legs priced at exit-time prices, overhead like-measured (`hasMeasuredEntryOverhead`), priced swept rewards credited / unpriced ones nulling — or NULL. A priced gross below the measured overhead resolves to NULL, never the floored $0 `netWithdrawnUsd` would book; a settlement group fills realized only when every job that intended to sell a positive amount confirmed with positive USD output. `prism audit-pnl` additionally flags the full-loss signature (net withdrawn ≈ $0 while EXIT metadata records a material gross withdrawal) as drift, since the plain identity balances on those rows. A failed on-chain close flags the pool into `reconcileRequestedPools` so the next cycle's reconcile re-reads the wallet's real positions and drops a half-closed row (the phantom-row guard).

**Dual-denominated realized PnL (USD + SOL).** Since migration v33 every position also carries `entry_sol_price_usd` (the FULL validated live cycle SOL price captured at ENTER — never the budget-capped `min(config, live)` SOL-reserve estimate and never the `SOL_PRICE_USD` config fallback, in USDC-funded mode too; an unavailable/non-positive live price stamps NULL so the SOL twin stays NULL; paper stamps the config price; discovered external rows stay NULL) and `realized_pnl_sol`, computed at every close site (live ledger, attributed settlement, paper, manual `prism close`) by `computeRealizedPnlSol` in `engine/pnl.ts` as `proceedsUsd / exitSolPrice − basisUsd / entrySolPrice`, where proceeds/basis are the SAME components that path's USD identity uses — for live closes the adapter's `withdrawnUsd` is already net of `entryOverheadUsd` (`netWithdrawnUsd`), so the SOL basis is `depositedUsd` only (never subtract overhead twice). This strips SOL beta out of strategy PnL: deposit 0.276 SOL and withdraw 0.276 SOL reads USD +7.4% on a SOL rally but SOL-denominated 0. `realizedPnlSol` is NULL exactly when the USD figure is NULL (unpriced withdrawal, unknown overhead, empty reap) or either SOL price is missing/non-positive — legacy rows are never backfilled. Approximation: prior claimed fees/rewards are converted at the EXIT SOL price, not at claim-time prices (claim-time SOL amounts are not retained). The rolling halt (`REALIZED_PNL_HALT_*`) can denominate in SOL via `REALIZED_PNL_HALT_SOL_THRESHOLD` (< 0 enables; 0 = USD path unchanged): the window sums `realizedPnlSol` with nulls filtered before slicing, so SOL moves never trip or clear a SOL halt. `prism portfolio` / `prism portfolio history` / `prism status` surface the SOL figures alongside USD (`totalRealizedPnlSol` in the summary JSON).

**SOL-denominated daily drawdown (2026-12-15).** A SOL twin of the daily USD baseline/pause now exists (`engine/sol-equity.ts`, design in `docs/plan/2026-12-15-sol-denominated-drawdown-and-pnl.md`): `SOL_DAILY_DRAWDOWN_TELEMETRY_ENABLED` (default `true`, observability only) seeds a SOL day baseline at rollover — measured USD equity / **live** SOL price minus today's SOL realized sum (`getDailyRealizedPnlSumSol`), persisted as additive metadata keys (`equitySol`/`solPriceUsd`, empty sentinel when unknown) — and computes daily SOL drawdown beside USD. The conversion price is never the `SOL_PRICE_USD` config fallback (a constant denominator would duplicate the USD gate) and never the wallet's 1h last-known grace; unknown price → SOL figures null, USD untouched. `SOL_DAILY_DRAWDOWN_ENABLED` (default `false`, needs operator approval + paper calibration) with `MAX_SOL_DAILY_DRAWDOWN_PCT` (default `0`) arms the same `daily_drawdown` pause on a known SOL breach (additive union with the USD gate; auto-resolution requires both clear). Sizing remains USD-denominated and trailing-stop peaks remain USD — SOL ticket sizing and a SOL trailing peak are documented approval-required follow-ups, not implemented. Lean twin: `solDailyDrawdownBreached` in `native/lean/PrismFormal/Kernels.lean`.

**Autonomous settlement proceeds composition (migrations v35 + v39).** Each exit stores the direct SOL leg returned by the close transaction in `positions.settlement_close_sol_proceeds_usd`, valued at the EXIT SOL price (v35), and since v39 also stores the full direct-leg total in `positions.settlement_direct_leg_proceeds_usd`: the native SOL delta at exit (SOL-leg unwrap + position/bin rent refund − exit tx fees) valued at the exit SOL price, plus each allowlisted-stablecoin withdrawn leg (and stablecoin swept reward) at exit pricing — the adapter's `directLegProceedsUsd`, `null` when any direct component is unmeasurable/unpriceable. Stablecoin legs are direct cash and are never submitted as settlement swap jobs (only non-stable, non-SOL legs and non-stable rewards are job-sold, so job outputs and direct legs never double-count). A settlement job's `outputUsd` is the post-swap SOL balance delta for its non-SOL input leg; finalization sums confirmed job outputs with the stored direct-leg total when present, else the legacy v35 close-SOL proceeds, then subtracts measured entry overhead once and close gas/claim costs (settlement execution costs cancel: they gross the post-swap output back to its pre-swap input value) — and a priced gross below the measured overhead stays NULL rather than booking the floored remainder. This keeps close proceeds and swap outputs from double-counting the SOL leg while retaining the `both-legs-or-NULL` rule: every positive-intent job must be confirmed with a positive finite output, and the direct-leg component must be finite too (a new-style row whose adapter reported `directLegProceedsUsd: null` stamps both columns NULL so the group stays NULL; legacy rows with a NULL v39 column keep the v35 composition). Field 2026-12-14 (CLAUDIA/USDC): the SOL-only component was $0, so actualization dropped the $6.73 direct USDC leg and the $1.22 rent-refund SOL inflow while still subtracting the full $1.4522 entry overhead — booked −$8.99 vs −$0.85 chain truth; the v39 total composes both legs. Finalization fills a NULL realized value from the group; empty reaps remain n/a. **Settlement actualization (AX-X):** when the group fully prices and its derived realized differs from a non-NULL booked figure by more than $0.05 (the audit epsilon), finalization REVISES the booked figure to the sale-derived actual — spot withdrawal pricing cannot see settlement slippage (field 2026-12-14: a hot-pool close booked −$0.39 off spot while the actual sale lost ~$4.9). Revision requires measured entry overhead and the EXIT event's withdrawn-net value; the db layer rewrites the EXIT event's `modeledCostsUsd` to the residual that keeps the `deriveRealizedUsd` identity exact (flagged with a warn, never clamped, when the residual goes negative beyond $0.05), stamps `settlementActualized` provenance plus the actual USD/SOL figures on the EXIT metadata, corrects a signal outcome that still holds the booked value, and appends a `CLAIM` event with `metadata.kind = "settlement_actualized"` (from/to/delta/jobIds). Historical rows closed before this change are not revised. The SOL-denominated fill/actualization derives proceeds from the exact finalized USD PnL plus basis so both denominations use the same components.

**Claim cadence.** `claimFees` prices the net claim mint-based inside the adapter (`netFeesUsd`, consumed as `netFeesUsd ?? 0` so an unpriceable claim fails the compound gate closed). A zero-fee claim cycle does NOT re-arm the `feeClaimIntervalMs` gate, but a negative-poll cache stamps the next attempt (≤1h, or the claim interval when shorter) so zero-fee positions don't burn 3 position fetches per scan forever; `FEE_CLAIM_INTERVAL_MS` gates the live compounding frequency. The harvest gate fails CLOSED on unpriceable pending fees (skip this cycle; unswept fees still credit at exit) — only a missing `getClaimableFeesUsd` method fails open. DLMM claim/rebalance txs are base-fee-only (no priority-fee instruction anywhere): `REBALANCE_GAS_COST_SOL` defaults to a measured 0.00003 SOL and `HARVEST_TX_COST_USD_EST` to $0.001 — the old $1.50/$1 phantom-gas values made compounding a no-op. Entry-prep swap costs (slippage + Jupiter `meta.fee`) are priced per receipt in `entry-prep-service` and summed into `entry_overhead_usd` by `bookedPrepCostUsd` in `program.ts` — prep settles before the adapter snapshot, so without this the cost never entered PnL. Prep wallet deltas read the adapter's `getTokenBalance`, which queries BOTH token programs (a bare mint filter defaults to legacy Token Program and read Token-2022 output mints as $0 — field-verified 2026-12-14 on a CLAUDIA prep that acquired 946.312333 tokens invisibly, poisoning `entry_overhead_usd` to NULL).

**Paper fee accrual.** Paper positions never claim on-chain, so each scan accrues a notional fee — resolved share × fee base × a binary in-range gate × elapsed/24h (one scan interval on the first cycle, capped at 2× the scan interval after) — into `cumulativeFeesClaimedUsd` as a CLAIM event (`metadata.kind = "paper_accrual"`, carrying the resolution inputs `share`/`baseFeesUsd`/`source`/`poolPerBinUsd`/`rangeBinsUsd`/`positionPerBinUsd`/`concentration`/`binsFallbackReason` for audit), giving paper realized PnL real meaning. Since #324 the share is MEASURED whenever the cycle's fetched bin reserves can be valued (`resolvePaperAccrualShare`/`measuredActiveShare` in `engine/fee-capture.ts`): the position's per-bin liquidity (size spread over its range) against the pool's USD reserves at the ACTIVE bin (range-mean when the active bin was not fetched) × trailing-24h fees. When bins are unavailable/unpriceable (no leg price, no decimals) the chain falls back to the multi-window stable daily fees (`stableDailyFeesUsd`) × proportional slice with concentration CAPPED at 5× (`PAPER_ACCRUAL_MAX_CONCENTRATION`), and only a total outage of both reaches the legacy uncapped `activeShareEstimate` × trailing-24h path unchanged. The legacy model's uncapped concentration (25–50× for typical narrow ranges) overstated paper fees ~5–15×; paper PnL series therefore reset comparability at this change. Replay (`ops/backtest.ts` `resolveReplayFeeShare`) resolves through the same chain — ticks carry no decimals/prices, so replay lands on the stable-capped tier when fee windows exist. Accrual is deliberately GROSS: conversion/harvest/round-trip costs debit once at close (`paperCloseCostsUsd`, recorded as `modeledCostsUsd` on the EXIT event) so floored per-cycle netting can never hide excess costs. Paper marks use the range-aware CLMM value over the persisted valuation anchor (`valuation_anchor_*`, seeded at ENTER and re-stamped at REBALANCE — re-centering without re-stamping fabricates P&L); anchorless rows fall back to the entry anchor, single-sided shapes to HODL. Accrual requires a MEASURED stats source — `pool.statsSource === "datapi"` (the ONLY source of measured per-pool fees): gecko fees are a binStep base-rate MODEL on real volume (`pool_fee_percentage` is null for CL pools) and when both real sources are down `getPoolState` supplies a positive modeled `fees24hUsd` under `statsSource: "heuristic"` — the gate…

### Entry strategy shapes and single-sided deposits

Live position creation uses the Meteora SDK's native deposit distributions via `ENTRY_STRATEGY_TYPE` (default `spot`): `spot` (uniform), `curve` (concentrated around the active bin), `bidask` (edge-weighted), or `auto`. With `auto`, the decision loop resolves the shape per pool from recent volatility metrics (`recommendStrategyShape` in `engine/strategy-service.ts`): a dominant trend (|net bin drift| ≥ max(3, 2σ)) → `bidask`, high-volatility chop (σ ≥ `VOLATILITY_EXIT_STDDEV`) → `spot`, calm/mean-reverting → `curve`. The adapter maps the shape to the SDK `StrategyType` enum (`toSdkStrategyType`); a bare `auto` reaching the adapter without a resolved shape falls back to `spot` (the adapter has no volatility context). The W6 atomic rebalance deliberately keeps `StrategyType.Spot`: it redeposits the position's existing (arbitrary-ratio) holdings, and Spot's uniform imbalanced distribution is the only shape that makes no price-direction assumption about the redeposit.

**Single-sided entry.** When the wallet cannot fund one leg's half of a two-sided deposit but the other leg alone covers the full position size, `enterPosition` takes the SDK single-sided deposit path (`StrategyParameters.singleSidedX` + a zero amount on the missing leg) instead of failing: the entire position size is deposited in the held token (never silently downsized). Precedence vs the `AUTO_SWAP_ENTRY` USDC top-up: single-sided native deposit wins whenever it is feasible (the held token is one of the pair and covers the full size — no swap slippage, and it works even when the missing leg is USDC itself, which the swap path cannot top up); the auto-swap remains the fallback for every other deficit shape (both legs missing, or the held leg short of full size). Entry fails closed with a clear error when neither path is possible. Paper entries derive their range from the same `strategy.recommendBinRange()` live uses (no hardcoded width), so paper validates the real entry behavior.

**Volatility-adaptive range width (Wave 9).** Range half-widths are resolved once per pool-cycle by `resolveRangeHalfWidth` in `engine/strategy-service.ts` and shared by the entry (paper + live) and rebalance paths. The static baseline is `ENTRY_RANGE_HALF_WIDTH_BINS` when set (> 0), else the binStep tier (25/20/15). `VOLATILITY_ADAPTIVE_RANGES` defaults to `true` (set `false` to opt out into static widths): when on, the baseline scales with measured realized volatility: `halfWidth = base × clamp(σ / 2, 0.5, 2)` where σ is the active-bin stddev already computed for the volatility exit gate — high-vol regimes widen (fewer forced rebalances), calm regimes narrow (fee concentration). The result is always clamped to [5 bins, min(floor(`MAX_REBALANCE_RANGE_BINS` / 2), 34)] — `MAX_SINGLE_POSITION_WIDTH_BINS=70` caps the half-width at 34 regardless of `MAX_REBALANCE_RANGE_BINS` (whose 200 default already exceeds it, so raising that knob does not widen further). Cold start (fewer than 2 bin snapshots, σ = 0) returns the bounded baseline — no fabricated jumps during warmup. When adaptation is disabled the legacy binary high-vol widening (`VOLATILITY_WIDE_HALF_WIDTH_BINS` on the rebalance path) is preserved unchanged. Width and W7 shape are orthogonal knobs — `recommendStrategyShape` is untouched.

### Farm rewards (liquidity mining)

DLMM farms stream up to 2 reward tokens to active-bin liquidity. Prism is farm-aware in three places:

- **Claiming.** `adapter.claimRewards(poolAddress, positionPubKey)` claims LM rewards via the SDK's `claimAllLMRewards` (LM-only — never `claimAllRewardsByPosition`, which would also move swap fees through a path the engine does not account for). It rides the same periodic cadence as swap-fee claims (the per-position `feeClaimIntervalMs` gate in `claimAllFees`) and is gated by `FARM_REWARDS_ENABLED` (default `true`). The shared `lastFeeClaimAt` gate timestamp means "last on-chain claim of either kind": a successful reward claim re-arms it, so a zero-swap-fee farm position claims once per interval instead of re-firing every scan cycle (the fee path only updates it on non-zero claims). Skip semantics, not errors: (a) the pool's `concreteFunctionType` is `LimitOrder` (post-0.12.0 pools are LimitOrder-xor-LiquidityMining) with nothing pending, or (b) the position has no pending `rewardOne`/`rewardTwo` — so repeated cycles are idempotent no-ops and nothing is ever double-claimed. Legacy pools predate `concreteFunctionType` and read 0 (`LimitOrder`); a position with objectively pending rewards still claims — real yield is never abandoned on a legacy field default. Amounts recorded are the pending `rewardOne`/`rewardTwo` read immediately before the claim, mapped to mints via `lbPair.rewardInfos[0]`/`[1]`.
- **Accounting.** Rewards are tracked **separately** from swap fees: `cumulative_rewards_claimed_usd` (migration v17) accumulates only the USD-priced portion of claims, while `cumulative_fees_claimed_usd` stays fee-pure (fee APR never includes farm yield). Each claim appends a `CLAIM` row to `position_events` with `fees_usd = NULL` and `metadata.kind = "lm_reward"` carrying the raw `{mint, amountAtomic, amountUsd}` entries and tx signatures. A reward whose mint price is unavailable is still claimed and recorded with `amountUsd: null` (plus a warning memory entry) — claiming never blocks on pricing. Total PnL (unrealized and realized) includes claimed rewards; `prism portfolio` and `prism status` show a `Rewards:` line when the total is positive.
- **Scoring.** The Data API's `has_farm` + `farm_apr` (annualized percent — note the API's adjacent `apr` is a daily rate; `farm_apr` is not) flow through `enrichPoolWithDatapi` onto `PoolState.hasFarm`/`farmAprPct` and into `PoolMetrics.farmAprPct` (null = no farm or unknown; 0 = farm with no current rate). `weightedEntryScore` adds a bounded farm term, `min(farmAprPct / FARM_APR_SCORE_REFERENCE_PCT (100), 1) × FARM_SCORE_WEIGHT (1)`, so a farm pool outranks an otherwise-identical non-farm pool. The term is a fixed constant, deliberately outside the Darwinian `SignalWeights`, so weight evolution cannot inflate farm yield above fee/IL quality signals. Evolution training is provenance-gated since schema v34: `signal_snapshots` carry per-signal known-flags (`fee_il_known` datapi-only, `volume_auth_known` measured sources, `bin_util_known` stocked bins; legacy rows default 0 = unknown), and `computeSignalLift`/`computeQuartile` exclude a row from a leg's lift and sample count when that leg's flag is not known — modeled gecko/heuristic values never train, while a gecko row's measured volume/bin legs still can. Paper closes write signal outcomes only through the same finite-non-null guard as live, and paper ladder legs sharing one snapshot keep the first closed leg's outcome (first-writer wins in the outcome UPDATE).

### Fee accumulation (Wave 13)

After a successful fee claim, `FEE_DESTINATION=compound` redeposits as before; `accumulate-quote` and `accumulate-sol` convert the claimed fee through the typed Jupiter adapter seam and retain the proceeds instead of recompounding. Paper mode records the accumulation without calling Jupiter. Live conversion is fail-closed for missing wallets, missing or malformed routes, zero output, quote/build/confirmation failures, or unsupported destinations. **Auto-compound pre-check (AX capital-efficiency):** with `AUTO_COMPOUND_FEES=true` in live mode, the claim is skipped entirely while pending fees are below the compound threshold, the position is out of range, the mark is stale, or per-pool allocation headroom is exhausted — fees stay pending in the position instead of sweeping to the wallet on every interval. Qualifying claims compound only up to the remaining per-pool headroom (partial top-up; uncapped remainder stays credited to cumulative fees), and `FEE_CLAIM_INTERVAL_MS` is the poll cadence. In paper mode the same gate/cap is simulated on accrued fees (moving compounded amounts into cost basis, current value, and the valuation anchor, recorded as a `COMPOUND` event with `kind: "paper_compound"` and excluded from liquid fee exit cash credit so they are never double-counted) so compounding can be A/B tested. `ENTRY_SIZE_WALLET_FRACTION` / `ENTRY_SIZE_TVL_FRACTION` configure the conservative sizing shares (defaults 0.5 / 0.005; threaded through wallet-fraction, launch/runner, idle-redeploy, and slot-aware sizing).

### IL protection

`IL_PROTECTION_ENABLED` (default `true`) is the master switch for two gates that keep impermanent loss from quietly eating fees:

- **Entry fee/IL floor.** When IL protection is on, ENTER is rejected with an audited `[fee-il-gate]` decision when the known `feeIlRatio < MIN_FEE_IL_RATIO` (default `1.2`). `feeIlRatio` is never null — `strategy-service.ts` returns a 0-20 value (0 when there are no fees or zero TVL, 20 when fees accrue with zero estimated IL) — so the numeric compare is unknown-free and fail-closed on 0: a pool whose expected fees cannot cover its estimated IL never enters. The modeled ratio (datapi-only `hasMeasuredFees(metrics)`) is likewise excluded from the other two ENTER gates when unknown — the ×1.5 candidate requirement (conditionally true) and the `weightedEntryScore` fee term (dropped from the plain weighted sum) — so a modeled number, which can OVERSTATE economics, votes in neither direction; gecko pools enter on measured volume/bin-util/TVL conditions with the fee signal absent.
- **IL-dominance fast EXIT.** For a tracked position it fires only when ALL hold: IL protection on; the position is out of range (`outOfRangeSince != null`, so fees have stopped accruing and IL is actively bleeding); entry legs are known (`computeHodlValueUsd` non-null — pre-v16 rows with NULL entry legs fail-open and skip); `hodlValue − currentValue > 0`; that IL exceeds `cumulativeFeesClaimedUsd × IL_DOMINANCE_EXIT_FACTOR` (default 2); and it exceeds `IL_DOMINANCE_MIN_USD` (default 5). `currentValueUsd` is the heuristic `estimatePositionValue` mark refreshed per cycle, not an oracle price; the HODL benchmark is the real on-chain entry legs. It rides the W15 fast-EXIT seam: an `il_dominance` critical alert position-scoped plus a position-targeted EXIT at confidence 1, inserted after the W15 branch and ahead of the TVL-drop EXIT.
- **Token-risk ENTER gate.** When `JUPITER_TOKEN_RISK_ENABLED`, ENTER is also rejected with an audited `[token-risk]` decision when either leg carries a hard-risk signal — Jupiter `audit.isSus` (aggregated RugCheck+Blockaid) or `organicScoreLabel: "low"`. Advisory and fail-open: unknown, disabled, or failed signals never block entry. It reuses the per-cycle token-risk cache, so a second consult costs no network call when the screening seam already fetched the mints.

### Token-risk overlay (Jupiter + Data API)

The token-risk overlay (`engine/token-risk-service.ts`) is advisory corroboration on top of the existing Data API `is_blacklisted` / `freeze_authority_disabled` + on-chain authority + blacklist pipeline; the hard rejects it drives are Jupiter's aggregated `audit.isSus` flag and GoPlus hard-risk signals on UNTRUSTED mints, and they are checked FIRST — before the Data API `is_verified` exemption, so a Jupiter-flagged token is rejected even if it is verified elsewhere. It reads the Jupiter Tokens API V2 (`api.jup.ag/tokens/v2/search`, batched ≤100 mints/request, keyless or with `JUPITER_API_KEY` for a higher rate limit) plus the Meteora Data API `is_verified` field. Everything is fail-open: unknown mints, fetch failures, and a disabled switch leave decisions unchanged — on a fetch failure the overlay logs a single warning and serves the last cached (possibly stale) signals, and it never blocks the scan cycle. Like the depeg detector it is a module-function design with an injectable `fetchImpl` (plain exported functions, not an Effect `Context.Service` service) so adding it does not ripple through the test layers. Trust boundary: a verified freeze-authority token still retains on-chain freeze authority — if the issuer exercises it, position exit can be blocked mechanically; exempting verified freeze tokens beyond the `STABLECOIN_MINTS` majors is an operator trust decision.

Expired cached verification is downgraded to unknown if refresh fails, so it cannot keep exempting a freeze-enabled mint past the cache TTL. Stale hard-risk signals such as `audit.isSus` remain available during an outage and continue to block.

### Depeg and liquidity-drain alerts (Wave 15)

Allowlisted stablecoin depeg detection and sudden snapshot TVL/volume drain detection produce position-scoped fast `EXIT` signals. They use the existing W5 alert transport, per-rule cooldowns, and fail-open delivery behavior; an alert-delivery failure never blocks the scan cycle.

### Copy-trading signals (Wave 16)

Opt-in copy signals accept only configured wallet allowlists and fresh, validated, deduplicated observations. Retries fail open, the confidence boost is capped at `0.05`, and an incoming signal cannot downgrade `EXIT`; signals are applied before the unchanged risk gates. Copy signals are advisory input, not execution authority.

### Limit-order status (Wave 14)

W14 remains blocked and is not implemented. The current Meteora SDK path provides no trusted linkage between a placed limit order and the engine's position, no reliable fill or expiry reconciliation, no freshness-bearing quote that can safely drive the order lifecycle, and no safe post-withdraw sizing contract for redeposit. Until those lifecycle facts are available from a supported SDK/API path, Prism must not place or cancel limit orders or claim W14 acceptance.

### Bear-market TA lane (AMA playbook)

`engine/ta-signals.ts` (pure, fail-open) turns the Meteora AMA bear-market playbook into gates: Gecko daily OHLCV bars (ascending) feed Bollinger %B + Supertrend(10,3) + Fibonacci-retracement support + ATH proximity; measured snapshot closes are the fallback feed (ATH unknown). The `[ta-gate]` ENTER damper blocks normal-lane entries only on a known extended top (%B ≥ 1 with Supertrend down) or broken support (below the 0.786 Fib level) — runner/launch lanes keep their own drift floors. `ENTRY_STRATEGY_TYPE=auto` additionally flips to `bidask` near ATH and `spot` at support; at support the entry range shifts halfway toward the support level (two-sided), and at very low turnover (`TA_LIMIT_PROXY_MAX_TURNOVER`) it becomes a below-market single-sided-X dip entry — the sanctioned limit-order *proxy*, never a W14 limit order. `[ta-profit-lock]` closes only in-profit positions at an extended top, so TA alone never forces a loss close. The market gate gained an established-coin floor (`MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD`, known mcap only, fail-open) beside the age/holder floors; `profiles/paper-bear.toml` is the low-risk paper profile (all speculative lanes off, $250 cap), installed via `prism config profile`. Replay parity: `taEnterBlocked` input in `engine/cycle/evaluate-pool.ts`; Lean twin `ta_enter_blocked` (`native/lean/PrismFormal/Kernels.lean`).

### Agent runtime overlay (external harness control)

Prism never connects back to a harness. Control flows one way: the external harness owns its loop, context compaction, and scheduling (cron/heartbeats); it drives Prism through the `prism` CLI and the in-tree MCP server. The daemon stays deterministic and local-first; harness writes are inert DB rows until the daemon validates them next cycle. Skill: `skills/prism/SKILL.md` (also linked at `.agents/skills/prism`); full journeys and safety invariants in `docs/agent-harness.md`.

- **CLI proposal queue (canonical write path)** — `cli/proposals.ts`:
  - `prism propose` — enqueue (JSON from `--file <path>` or stdin; `--dry-run` validates without enqueueing; `--id <proposalId>` is the client-supplied idempotency key — a retry with an existing id returns the stored row instead of duplicating). ENTER proposals must carry `positionSizeUsd`; REBALANCE proposals must carry `rebalanceParams` (`{lowerBinId, upperBinId}`).
  - `prism proposals` — list queued proposals (`--pool <address>`, `--status pending|approved|rejected` filters; stale pendings are pruned on read).
  - `prism approve <proposalId>...` / `prism reject <proposalId>...` — the human approval boundary. Approve refuses stale proposals (`stale` code) so an old intent can never be rubber-stamped into execution.
  - Stdout is always one JSON envelope; exit 0 = ok, 1 = failure with a `code` field (`invalid_proposal`, `not_found`, `not_pending`, `stale`, `queue_full`, `approved_exists`). Re-proposing a pool with a pending row replaces that pending row (`replaced` status + `replacedIds`); it never silently cancels a human-approved row (`approved_exists` rejection).
  - `prism close <positionId>` (unchanged) — direct on-chain EXIT + ledger close that bypasses the queue entirely; the incident path. Deterministic EXITs inside the scan loop likewise never require a proposal and are never blocked by approver absence.
- **MCP server** — `prism mcp` (`cli/mcp.ts`, official `@modelcontextprotocol/sdk`, stdio, DB-backed). The harness spawns it (OpenCode/pi/Claude Code…); reads work with the daemon stopped and writes land in the same `proposals` table the daemon polls. No wallet key is needed — proposals cannot sign or execute anything. Tools: `prism_status`, `prism_positions`, `prism_decisions`, `prism_policy` (read-only: mode + hard caps), `prism_propose` (write, idempotent `proposalId`), `prism_pending_proposals`. There is deliberately **no approve tool**: approval exists only as the `prism approve` CLI, so an LLM loop cannot self-approve.
- **HTTP status API** — read-only GET on `127.0.0.1:AGENT_HTTP_PORT` (`engine/http-status-server.ts`): `GET /health`, `/status`, `/positions`, `/decisions`, `/config`, `/agent-policy`. Non-GET returns 405; the old POST propose/approve endpoints are gone — writes go through the CLI/MCP DB queue. Loopback-only; reads are unauthenticated on 127.0.0.1 by design (single-user box).
- **Proposal queue** — SQLite table `proposals` (migration v38 in `engine/db.ts`). Rows carry `pending` → `approved`/`rejected` status plus `proposed_at`/`expires_at`, and expire by `AGENT_PROPOSAL_STALE_MS`. Writes never touch the scan loop synchronously.

**Proposal modes** (`AGENT_PROPOSAL_MODE`, default `autonomous`; any other value falls back to `autonomous` in `engine/config-service.ts`):

| Mode | Applied to execution? | Authority |
| --- | --- | --- |
| `autonomous` | Never | Deterministic chain alone. Proposals are stored and readable (queue/history) but never applied — the `prism propose` envelope says so explicitly. |
| `supervised` | Only human-approved rows | `ENTER`/`REBALANCE` require an approved, non-stale queued proposal matching the pool. Deterministic `EXIT` stays free (capital protection is never gated on approval). |

On apply, the daemon re-validates from scratch — a stored approval grants nothing by itself: `evaluateAgentProposal` (`engine/risk-service.ts`) runs structural gates (known action, pool match, no safety-EXIT downgrade, no non-ENTER→ENTER promotion), the confidence floor (`AGENT_PROPOSAL_MIN_CONFIDENCE`, with preserve/defensive-downgrade waivers), sizing (ENTER needs a positive `positionSizeUsd`, capped to the stricter of `AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT` and per-pool allocation), the rebalance range gate (integer bins, within `MAX_REBALANCE_RANGE_BINS`, containing the active bin when known), and position targeting (explicit id, deterministic target, or the pool's single position — otherwise fail closed). A proposal-applied ENTER additionally re-runs the deterministic hard floors (fee/IL, drift, launch drift) in `engine/program.ts` and is forced to HOLD on any hit, and the adjusted decision still passes the unchanged `risk.evaluate` chain. Proposals must target managed pools (watchlist, market-scan top-K, eligible autonomous candidates, launch radar, or held positions).

**Kept env** (every other `AGENT_*` overlay knob was deleted with the sync transports): `AGENT_HTTP_PORT` (default `0` = HTTP API disabled), `AGENT_PROPOSAL_MODE`, `AGENT_PROPOSAL_MAX_QUEUE_SIZE` (default `50`; enqueue beyond it is rejected `queue_full`), `AGENT_PROPOSAL_STALE_MS` (default `1800000` = 30 min — long enough for a human approval loop), `AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT` (default `0.4`), `AGENT_PROPOSAL_MIN_CONFIDENCE` (default `0.65`), `AGENT_INSTANCE_ID` (default `primary`; scopes autonomous-mode identities, not harness control).

### System One shadow judgments

System One (model `clef-2`) is a shadow/advisory consult, never a decision-maker (`engine/systemone-service.ts`, pure module with injectable fetch, fail-open on every error/timeout/429):

- One batched call per pool yields four judgments beside their deterministic heuristics: deposit distribution choice (`spot`/`curve`/`bidask`), toxic-flow, recovery-hold, and regime-stress probabilities. The engine logs System One vs heuristic deltas for calibration; judgments never drive ENTER/EXIT.
- Provider: Cloudflare Workers AI REST called directly from the local process (`https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/@cf/cloudflare/clef-2`) — no Worker deployment. Credentials: `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` (empty = skipped). All traffic paces through `engine/systemone-gate.ts` (sustained pacing plus an escalating 429 breaker).
- Cadence is decoupled from the scan loop by the verdict cache (`SYSTEMONE_CACHE_TTL_MS`, default `2700000` = 45 min, keyed per pool + regime bucket): cycles read cached verdicts, only misses spend model calls. Lowering the TTL raises cadence and cost; it never changes authority.
- The single soft gate: with `SYSTEMONE_STRESS_HALVE_ENABLED=true` (default `false`), a paper in-slot normal-lane ENTER whose regime-stress is at or above `SYSTEMONE_STRESS_HALVE_THRESHOLD` (default `0.35`) is halved in size — never vetoed, never applied to idle-redeploy, runner/launch, hot-window or other lanes, fail-open when the judgment is unusable. `SYSTEMONE_TIMEOUT_MS` defaults to `10000`; `SYSTEMONE_ENABLED` defaults to `false`.
- Clef-2 superiority over the deterministic heuristics is **not proven** — vendor benchmarks only. Deepening System One beyond shadow/half requires measured expectancy lift on Prism's own paper/live cohorts, never a benchmark claim.

### Raydium read-only market data (no trading venue)

Prism still trades ONLY Meteora DLMM. Raydium pools are observable through an
isolated, read-only data path and are never added to `marketScanPools`,
`launchScanPools`, `poolsToScan`, `trackedPositions`, risk gates, or execution:

- **Provider** — `engine/raydium-market-service.ts` (RaydiumMarketService tag)
  calls keyless Raydium API v3 `/pools/info/ids` and `/pools/info/list`,
  normalizes venue (`raydium-amm-v4` / `raydium-clmm` / `raydium-cpmm` from
  program id; unknown programs rejected), token mints/symbols/decimals, TVL,
  24h volume/fees, fee APR/APR/reward APR, fee/tick basics, and pool age. Age
  falls back to DexScreener `pairCreatedAt` when Raydium `openTime` is 0 (live
  CLMM pools). Requests are paced, bounded-TTL cached, deduped, circuit-broken,
  and fail-open (null/[]), no keys/secrets.
- **Observability** — `prism raydium [address]` (`cli/raydium.ts`) is the
  on-demand read-only surface; `prism raydium --stored` reads persisted
  snapshots. The opt-in engine radar (`RAYDIUM_RADAR_ENABLED=true`, default
  false) refreshes top pools every `RAYDIUM_RADAR_REFRESH_INTERVAL_MS` and
  writes only the dedicated `raydium_pool_snapshots` table (schema v41; pruned
  with snapshot retention). It is observability-only and logs `Raydium radar`;
  `pool_snapshots` stays Meteora-only so replay/TA/metrics never see Raydium
  data. See `docs/raydium-market-data.md`.
- **Paper-only CLMM prototype (no live execution)** —
  `engine/raydium-paper-service.ts` is a pure paper simulation lane gated by
  BOTH `RAYDIUM_PAPER_ENABLED=true` and `PAPER_TRADING=true`. It opens/exits
  simulated Raydium CLMM positions, accrues bounded fee estimates from
  Raydium's measured 24h fees, models IL with a constant-liquidity
  concentrated-LP mark, debits modeled close costs, and persists only the
  isolated `raydium_paper_positions` table (schema v43) using its own virtual
  portfolio ledger (`RAYDIUM_PAPER_PORTFOLIO_USD`) — never wallet keys, live
  execution, `positions`, `position_events`, `trackedPositions`, Meteora
  paper cash, or audit decisions. `prism raydium-paper` is the read-only
  report (`reset` subcommand clears the book with a generation bump, like
  DLMM Pro). Formal coverage lives in `native/tla/RaydiumPaper.tla` (+ fixed/buggy
  configs in `scripts/tla-verify.sh`) and the Lean `raydium_*` kernels/laws +
  `bench/lean-parity.test.ts`; the project check skill is
  `.opencode/skills/verify-raydium-paper/SKILL.md`. See
  `docs/raydium-paper-lane.md`.
- **Paper-only Orca Whirlpool prototype (no live execution)** —
  `engine/orca-paper-service.ts` mirrors the Raydium lane for Orca: gated by
  BOTH `ORCA_PAPER_ENABLED=true` and `PAPER_TRADING=true`, tick-derived native
  prices, DexScreener-enriched pool age, admission fail-closed on unknown
  decimals/active liquidity or Orca warning/blocked flags, and persistence
  only in the isolated `orca_paper_positions` table (schema v44) under its own
  virtual ledger (`ORCA_PAPER_PORTFOLIO_USD`) — never wallet keys, live
  execution, Meteora positions/paper cash/audit, or the Raydium book.
  Observations come from the read-only Orca API v2 provider
  (`engine/orca-market-service.ts`): configured `ORCA_PAPER_POOLS` by address,
  else the top-pools list. `prism orca-paper` is the read-only report (`reset`
  subcommand clears the book with a generation bump, like DLMM Pro). Formal
  coverage mirrors Raydium: `native/tla/OrcaPaper.tla` (+ fixed/buggy configs),
  Lean `orca_*` kernels/laws + `bench/lean-parity.test.ts`; check skill
  `.opencode/skills/verify-orca-paper/SKILL.md`. See `docs/orca-paper-lane.md`
  (including the approval-required live-adapter prerequisites: pinned SDK,
  position-NFT identity, exact tick math, collect/close semantics, settlement,
  reconcile/stale reads, loss-cap calibration).
- **Paper-only Meteora DLMM Pro prototype (no live execution)** —
  `engine/dlmm-pro-paper-service.ts` mirrors the Raydium/Orca lanes over the
  shared CLMM paper kernel: gated by BOTH `DLMM_PRO_PAPER_ENABLED=true` and
  `PAPER_TRADING=true` (the unified venue paper-lane config guard refuses any
  of the three paper lanes at load outside paper trading), fail-closed access
  admission (eligible + active + activation reached + circuit breaker clear +
  actions enabled), scheduled-fee admission/accrual averaged over the hold
  horizon (never a transient cliff print), tick-aligned range recording, and
  persistence only in the isolated `dlmm_pro_paper_positions` table (schema
  v49) under its own virtual ledger (`DLMM_PRO_PAPER_PORTFOLIO_USD`) with a
  reset-generation guard so `prism dlmm-pro-paper reset` can never be undone
  by an in-flight refresh — never wallet keys, live execution, Meteora
  positions/paper cash/audit, or the Raydium/Orca books. Observations come
  from the read-only DLMM Pro provider (`engine/dlmm-pro-market-service.ts`):
  configured `DLMM_PRO_PAPER_POOLS` by address, else the top-pools list.
  `prism dlmm-pro-paper status|list|history|reset` is the report/reset CLI.
  Formal coverage lives in `native/tla/DlmmProPaper.tla` (+ fixed/buggy
  configs in `scripts/tla-verify.sh`) and the Lean `dlmm_pro_*` kernels/laws +
  `bench/lean-parity.test.ts`; check skill
  `.opencode/skills/verify-dlmm-pro-paper/SKILL.md`. See
  `docs/dlmm-pro-paper-lane.md`. All three venue paper lanes share the
  lifecycle-owned background refresh loop (`engine/orca-paper-refresh-loop.ts`,
  forked from the program fiber at each lane's configured cadence and
  interrupted on shutdown); the post-cycle schedule call is deduped by the
  same interval + single-in-flight guard.
- **Live seam (disabled, not wired)** — `engine/venue-execution.ts` (venue-
  agnostic live contract: fail-closed gate, both-legs-or-NULL realized,
  direct-leg composition) + `engine/raydium-clmm-live.ts` (Raydium CLMM
  adapter behind an injected official-SDK-shaped port; the production port
  fails closed until `@raydium-io/raydium-sdk-v2` is pinned in a follow-up).
  `RAYDIUM_LIVE_ENABLED` defaults false and nothing is wired into the scan
  loop, so no Raydium transaction can be built or submitted. Formal: Lean
  `raydium_live_*`/`raydium_close_*` + `native/tla/RaydiumLive.tla`;
  skill `.opencode/skills/verify-raydium-live/SKILL.md`. Enable steps are
  approval-required — see `docs/raydium-live-clmm.md`.
- **Follow-up (deliberately out of scope)** — live venue execution (Raydium
  CLMM/CPMM/AMM v4 position adapters, on-chain tick/NFT state, settlement/
  signing, risk model calibration) is separate work; no Raydium transaction
  can be built or submitted from this module or the paper lane.

### Proactive Telegram alerts

`engine/alert-service.ts` (`AlertService`) maps engine events to alert types (`position_out_of_range`, `range_warning`, `exit_executed`, `risk_rejection`, `fee_milestone`) and POSTs them to `POST /v1/alerts` with the registered API key. The API worker stores each alert in the `alerts` D1 table and forwards it to the bot worker (`POST /internal/deliver-alert`, `BOT_API_SECRET`-authenticated) which pushes the Telegram message. Per-rule cooldowns and the fee-milestone accumulator persist in the SQLite `metadata` table (keys `alert_cooldown:*`, `alert_fee_total_usd`, `alert_fee_next_milestone_usd`) so restarts do not reset throttling. The service **fails open**: delivery errors are logged and swallowed, never blocking a scan cycle. Alerts are a user-requested utility, not telemetry — `PRISM_FEEDBACK_OPT_OUT` does not affect them. Opt-outs: `ALERTS_ENABLED=false` engine-side, `/alerts off` per-user bot-side (users `alerts_enabled` flag).

## Code style and conventions

- **No `any` types.** Use `unknown` and narrow. Production source has zero `any` casts; do not add any.
- **Strict TypeScript.** Read compiler errors carefully — `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `noImplicitOverride` are enabled.
- **Logging.** Prefer `createLogger(component)` from `engine/logger.ts`. It writes structured JSON to `logs/audit-trail.jsonl`. Some legacy files still use raw `console.*`; match the file you are editing, and do not introduce new raw `console.log` in new code.
- **Effect v4.2.1 patterns.** Keep side effects inside services. Use `Context.Service` for services, `Effect.gen` for sequential logic, `Effect.catch` / `Effect.catchCause` for recoverable errors, `Schema.TaggedError` for typed domain errors, and `Effect.tryPromise({ try, catch })` for promise boundaries. Never call `Effect.runPromise` inside an Effect and never use `try/catch` inside `Effect.gen` (use Effect combinators). Pass explicit concurrency to `Effect.all`; keep mutable state in `Ref` or service-scoped state rather than module-level globals. The pinned package ships Effect's own authoring guide at `node_modules/effect/AGENTS.md` — read it before adding a new service/layer pattern; it is the upstream reference for idioms this repo's rules summarize.
- **Codebase shape.** Prefer deep, cohesive modules and discriminated unions over flat/stringly-typed bags and god files; put new logic in a focused module rather than growing `engine/program.ts`. Delete dead code and unused exports — no compatibility shims or commented-out paths.
- **Risk gates.** Add new checks as numbered blocks in `engine/risk-service.ts` `evaluateRisk()` and return early on the first rejection. Do not accumulate flags.
- **Paper trading first.** Any new execution path must work in paper mode before being wired to live on-chain code.
- **BigInt JSON.** Use `stringifySafe` from `engine/bigint-json.ts` whenever serializing values that may contain SDK-originated `bigint`s.
- **Formatting.** Run `bun run format` before finishing. CI enforces `oxfmt --check`.

## Testing

- **The gate is `bun run verify`** (`scripts/verify.sh`): the toolchain matrix
  (`check:toolchain`) + import boundaries (`check:boundaries` — engine never
  imports cli/ops/bench, only `run-engine.ts` imports `program.ts`), typecheck
  (incl. `noUnusedLocals`/`noUnusedParameters`) + lint + format + docs audit
  (`docs:audit`), Lean proofs (`verify:lean`: `lake build` in `native/lean`,
  zero `sorry`, `prism-kernels main` == `300`), the full vitest suite, Rust host
  tests (when cargo is installed: `cargo fmt --check` + `cargo test` with
  `LEAN_BIN` pointing at the built kernels), pure Everystate TLA+ (`verify:tla`:
  **ZERO Java** — no JDK needed, no mutable jar download; everystate is a
  lockfile-pinned devDependency with a native launcher) on every config
  registered in `scripts/tla-verify.sh` (the registry is the durable census,
  not a name list or count here: read the header and registrations there).
  The script preflight-checks — before running anything — that every `.cfg`
  on disk is registered exactly once and every `.tla` has at least one
  must-pass and one must-fail control, then executes each config under a
  per-config timeout (`TLA_PER_CONFIG_TIMEOUT_S`, default 120) and ends with
  an executed-registry completeness check against every `.cfg` on disk, so an
  unregistered config fails the gate instead of silently dropping a model or
  negative control. Every `run_must_pass` fixed config **must hold** and
  every `run_must_fail` `*Buggy` control **must fail** (exit 12) by first
  violating exactly its named invariant — everystate halts at the first
  violated invariant, and the script checks the log names only that target.
  The buggy configs are the negative controls — if one ever passes, the model
  stopped detecting the regression it exists for. A change that cannot pass
  all gates is not done.
- **Test quality discipline.** No low-value, snapshot-only, copy-paste, or
  spy-only tests. Prefer E2E tests with a verifiable, repeatable artifact,
  `fast-check` property tests, `@anomaly/tear` deterministic simulations
  (`bun run test:tear`), Lean/Rust differential parity (`bench/lean-parity.test.ts`
  + Rust golden fixtures), and the curated mutation smoke gate
  (`bun run test:mutation`, weekly + on-demand). When testing a system in
  isolation, FIRST write down all the ways it can fail, THEN write the code.
- **Formal verification & pstack verify skills.** Every policy/accounting change
  carries a Lean law and/or TLA+ spec plus its negative-control config *before
  or with* the change (`bun run verify:lean`, `bun run verify:tla` — pure
  Everystate, ZERO Java). The pstack `.opencode/skills/verify-*` skills
  (e.g. `.opencode/skills/verify-raydium-paper/SKILL.md`) document the promise,
  harm, property locations, runnable check, failure map, scratch-break proof,
  scope limits, and a "Last confirmed in sync" coverage record: when touching a
  guarded area, run the skill's check, re-read the cited code/TLA/Lean, and move
  the marker forward only after they still describe the code. Never weaken a TLA
  invariant, delete a negative control, or lower a Lean law to get green.
- CI runs `bun run verify:tla` so every fixed model and every negative control executes on every
  change. everystate is a lockfile-pinned devDependency with a native launcher, so the gate needs
  no JDK and downloads no mutable jar.
- Formal assets: `native/lean/PrismFormal/Kernels.lean` + `native/lean/PrismFormal/Laws.lean`
  (strategy + PnL + selection + hold + TA-exhaustion policy + entry-momentum + both-legs-or-NULL
  booking + min-ticket + falling-knife + cycle-budget laws, proved in Lean 4 with no Mathlib
  dependency and zero `sorry`: ~510 closed `decide` pins plus quantified laws proved by
  definitional reduction after `intro`; a wrong constant makes `lake build` exit 1. The
  strength is uneven by design — not every law models TS behaviour: some kernels pin policy
  boundaries with no TS counterpart, and TS equivalence is claimed only where
  `bench/lean-parity.test.ts` carries a parity vector (123 parity tests at the last census).
  Lean's binary `Nat` has no unary-size limits; the cent/hour quantization caveats documented in
  `Kernels.lean` stay (they are parity bands vs the TS float code, not prover limits)) and
  `native/tla/`: `Ledger.tla` (accounting + rolling halt + v35 settlement-proceeds composition:
  the close-SOL leg added once to confirmed job outputs less overhead/close costs, NULL unless
  every positive-intent job confirmed with positive output; the settlement buggy config
  double-counts the close-SOL leg), `Policy.tla` (EXIT/HOLD/ROTATE decision table: safety
  precedence, no positive-carry exit, rotation gating), `TaExhaustion.tla` (the TA gate's temporal
  contract: profit-only — a losing or unknown projected P&L can never be closed by the TA path,
  measured fee/IL is not an exception — plus the hold floor, honest-gate liveness, and a must-fail
  pre-#237 control), and `Resilience.tla` (the RPC retry budget + circuit breaker + parked-leg
  selection, matching the runtime's three classes: `isRetriableError` retries rate-limit/timeout
  only, `isCircuitBreakerFailure` strikes rate-limit/timeout/endpoint only — capability,
  auth/quota and caller-side errors never strike — a terminal rate-limit/auth failure parks the
  leg, a parked leg is rotated past or, when every leg is parked, rejected without a call, and a
  refused call never opens the breaker; negative controls pin each exclusion), `TxHistory.tla`
  (the tx-history backfill sweep: the watermark advances only on a complete sweep — never past a
  failed fetch/decode — replay is idempotent via the known-row skip, and a complete sweep
  eventually reaches the head), `Reshape.tla` (anchor-relative redistribution trigger: null
  anchor / interval / in-range guards, trigger 0 disables, edge flip re-anchors), `StaleRead.tla`
  (stale position-read tracker: thresholds, boot grace anchors at first failure, mark-dependent
  exits suppressed while stale, adds blocked, forced exit at the effective threshold,
  `valueMarkKnown` vs stale distinction — only a verified mark raises the trailing-equity
  peak, accrues/compounds fees, or fires launch TP/drawdown, the mark-independent timebox
  still fires, and forced ⇒ eventually exit attempted; nine negative controls), and
  `W15FastExit.tla` (mark-independent depeg/drain/session/timebox/fee-IL exits fire under
  stale/unknown marks, cooldowns, and hostile ENTER-only gates — EXIT always approved —
  with suppress-while-stale and gate-block negative controls failing exactly
  `MarkIndependentExitNeverSuppressed`), and `Venue.tla` (multi-venue embedded-fee no-double-count + locked/partial exit never booked
  closed). `Settlement.tla` (v39/v35 direct-leg proceeds added once, sibling-wait finalization,
  actualization residual identity, dyadic chunk conservation), `SettlementLedger.tla` (a failed
  ledger read creates no orphan settlement job), `PositionsRisk.tla` (per-pool/global position
  caps, aggregate per-pool exposure, EXIT always allowed, ENTER-only gates never block
  REBALANCE, cooldown blocks ENTER only, no same-cycle re-entry), `Proposals.tla` (queue
  transitions/expiry/replace/queue-full, structural gates, mode application: autonomous never
  applies, EXIT never downgraded, non-ENTER never promoted), `ProposalConsumption.tla`
  (3-valued consumed marker, fail-closed unknown read, pendingVerification hold, at-most-once
  execution), `TxLanding.tla` (processed landing is provisional, durable errors are terminal,
  expiry only when proven non-execution, refusal isolation), `DailyDrawdownLatch.tla`
  (recovery-only resolution, unknown SOL state holds, resolve/arm exclusivity), `Cooldown.tla`
  (OOR escalation preserved across low-yield exits, fee-density band monotone, breaker/kill-switch
  horizon merge is max, cooldown blocks ENTER only and never EXIT, unreadable ledger blocks
  ENTER), `SystemOneBudget.tla` (atomic check+reserve and local-refusal rollback),
  `VersionPolicy.tla` (enter-only halt, non-ENTER never blocked, fail-open), `JupiterSwapV2.tla`
  (off/shadow never submit live V2; unknown fee, expired or unverified quotes fall back to v1;
  the v1 ComputeBudget instruction always fails the fee cap; RFQ bytes immutable),
  `CopySignalV2AndPack.tla` (strict strategy allowlist, paper-trading forced at install, Ed25519
  envelope verification, feedId binding and future-skew retention; local EXIT sovereign, weight
  only scales the follower cap down, invalid/expired/replayed signals fail open), `NetBleed.tla`
  (a negative-carry runner exit needs in-range, a genuine observation and a known
  strictly-negative signed net; grace-only, clamped-zero and unknown inputs never vote),
  `RunnerDipLifecycle.tla` (dip fill evidence gates the net-bleed, chase-up and relist paths),
  `RwaMarketHours.tla` (closed RWA sessions block ENTER and exit open positions
  mark-independently; open sessions never block), and `DlmmProPaper.tla` (paper-only fail-closed
  access, a failed close blocks entry, reset generations guard stale refreshes). Every registered
  fixed config must pass and every registered buggy config must fail by first violating its
  named invariant — the registrations in `scripts/tla-verify.sh` are the census (see the gate
  bullet above), and the buggy configs are the regression each model exists for.
  `RaydiumPaper.tla` (paper-only Raydium CLMM lane: paper-only gate, one-open-per-pool,
  slot cap, no same-cycle re-entry, signed-realized virtual cash book, realized close-cost
  identity, exit precedence; fixed configs `RaydiumPaperFixed`/`RaydiumPaperGateOff`/
  `RaydiumPaperDisabled` pass and `RaydiumPaperBuggy`/`RaydiumPaperOmitCostsBuggy`/
  `RaydiumPaperGateBuggy` fail exactly `AvailableCashMatchesSignedBook`/`RealizedMatchesIdentity`/
  `PaperOnlyGate`), and Lean `raydium_*` kernels (`raydium_paper_runs`, `raydium_candidate_admitted`,
  `raydium_exit_reason`/`raydium_exit_c`, `raydium_close_costs_c`, `raydium_realized_gain_c`/
  `raydium_realized_loss_c` + 52 laws) with TS parity vectors in `bench/lean-parity.test.ts`.
  `OrcaPaper.tla` mirrors it for the paper-only Orca Whirlpool lane (same
  invariants; fixed configs `OrcaPaperFixed`/`OrcaPaperGateOff`/`OrcaPaperDisabled`
  pass, `OrcaPaperBuggy`/`OrcaPaperOmitCostsBuggy`/`OrcaPaperGateBuggy` fail exactly
  `AvailableCashMatchesSignedBook`/`RealizedMatchesIdentity`/`PaperOnlyGate`), with Lean
  `orca_*` kernels (`orca_paper_runs`, `orca_candidate_admitted` incl. decimals/liquidity/
  safety projections, `orca_exit_reason`/`orca_exit_c`, `orca_close_costs_c`,
  `orca_realized_gain_c`/`orca_realized_loss_c` + 54 laws) and TS parity blocks.
  `DlmmProPaper.tla` (paper-only Meteora DLMM Pro lane: fail-closed access
  gate, failed-close entry suppression, reset-generation no-resurrection;
  fixed config `DlmmProPaperFixed` passes and `DlmmProPaperAccessBuggy`/
  `DlmmProPaperCloseFailBuggy`/`DlmmProPaperResetRaceBuggy` fail exactly
  `NoUnsafeEntry`/`FailedCloseBlocksEntry`/`NoStaleResurrection`), with Lean
  `dlmm_pro_*` kernels/laws (`dlmm_pro_paper_runs`, `dlmm_pro_access_open`,
  `dlmm_pro_candidate_admitted`, period/sum/average fee kernels) and TS parity
  blocks.

  `RaydiumLive.tla` (live Raydium CLMM seam: all-preconditions gate,
  decrease-then-close sequencing, both-legs-or-NULL booking), and Lean `raydium_live_runs`/
  `raydium_close_after_decrease` kernels + laws with parity vectors.
- Add a law/spec **before or with** a policy change, not after: the negative-control config is what
  proves the model still detects the failure it was written for.
- Engine tests live in `bench/**/*.test.ts`. There is no `tests/` directory for the engine.
- Notable suites beyond the unit/property bulk: `bench/e2e-backtest.test.ts` spawns the real
  CLI (seeded synthetic backtest), checks explicit values and structurally equal results across repeat runs, and
  writes a runtime artifact in `bench/tmp-e2e/`; `bench/e2e-multi-cycle-restart.test.ts` runs
  real multi-cycle restart/settlement persistence against a file-backed SQLite DB;
  `bench/pnl-cycle-audit.test.ts` covers the per-cycle ledger invariant; `bench/launch-helpers.test.ts`
  covers the helpers extracted from `program.ts` into `engine/cycle/launch-helpers.ts`.
- Agent-facing prose is gated too: `bun run docs:audit` checks that documented paths, scripts and env vars still exist (word-boundary env matches), that `CLAUDE.md`/`GEMINI.md` stay symlinks to `AGENTS.md`, that active docs carry no removed Effect v3 API tokens, and that profiles/env docs match config truth. Add a check there instead of restating code in a doc.
- Engine tests **require Bun**. `vitest.config.ts` throws a clear error if `typeof Bun === "undefined"`.
- Most engine tests build isolated Effect layers, e.g. `Layer.merge(AuditLive, DbLive(":memory:"))`.
- `bench/audit.test.ts` writes to `bench/tmp-audit/` — do not commit it.
- Coverage is configured in `vitest.config.ts`:
  - Thresholds: `statements 75`, `branches 60`, `functions 75`, `lines 75`.
  - Excluded from coverage: `engine/index.ts`, `engine/types.ts`, `engine/services.ts`, `engine/run-engine.ts`. These entrypoint/type-only modules need a live engine process or carry no runtime logic; the rationale lives in the comments next to each exclusion in `vitest.config.ts`. `engine/systemone-service.ts` and `engine/systemone-gate.ts` are deliberately NOT excluded — pure/injectable modules inside the coverage gate (the deleted sync transports were removed from the tree, not excluded).
- Cloudflare worker tests live in `cloudflare/workers/**/*.test.ts` but are NOT a CI check: the `cloudflare-tests` job was deleted after the 2026-09-18 sunset gated it off (`if: false`) — Cloudflare compute is undeployed and the workers are frozen pending the data-export decision. Do not re-add the job without undeprecating the workers.
- Harness coverage lives in `bench/` (MCP stdio server, proposal CLI/schema, HTTP status API) against isolated DBs; there is no standalone MCP subproject or separate test runner.

## Security and privacy

- **`.env` permissions.** `setup.ts` writes `.env` with mode `0o600` and backs up any existing file.
- **Credentials.** API keys are stored in `${PRISM_CONFIG_DIR:-~/.config/prism}/credentials.json` with `0o600`.
- **Wallet keys.** `WALLET_PRIVATE_KEY` is optional. Without it, `adapter.hasWallet()` returns false and live execution is a no-op. Paper trading is the default and is the only path verified end-to-end.
- **Direct-execution guard.** `engine/index.ts` exits unless invoked through the CLI (`prism dev` / `bun cli/index.ts dev`) or `PRISM_ALLOW_DIRECT=true` is set.
- **Install telemetry.** Anonymous install pings are sent at install, setup, dev-start and register. They use a random local UUID stored in `~/.config/prism/install-id` and include no PII. Set `PRISM_API_URL` to a non-existent host to block pings.
- **Feedback.** `prism feedback` submits authenticated records to Prism Cloud D1 and keeps a local SQLite record for deduplication/outage recovery. Opt out with `PRISM_FEEDBACK_OPT_OUT=true`.
- **Auto-update integrity.** The updater verifies SHA-256 checksums before applying a release. Client-side GPG verification is implemented and fail-closed in `cli/update.ts` (detached signature + embedded key in `engine/release-pubkey.ts`, `VALIDSIG` required), but it is **inert until a release signing key is embedded** (empty key = SHA-256-only with an honest "not checked" message). Signing itself is CI-optional (`GPG_PRIVATE_KEY` secret) and currently unconfigured.
- **Secret sanitization.** `engine/error-reporter.ts` strips sensitive values from telemetry.
- **Telegram bot ↔ API shared secret.** `BOT_API_SECRET` (wrangler secret, set on BOTH workers with the same value) authenticates the bot to the API via the `X-Bot-Api-Secret` header. `/v1/register-telegram`, `/v1/whoami-telegram`, `/v1/agent-status` and the telegram-binding path of `/v1/register` fail closed (401) when it is missing or unset. Plain CLI `/v1/register` (no `telegram_id`) does not need it.
- **Telegram webhook fails closed.** The bot worker rejects every webhook POST unless `TELEGRAM_WEBHOOK_SECRET` is set AND the `X-Telegram-Bot-Api-Secret-Token` header matches it (constant-time comparison). Set the same value in Telegram's `setWebhook?secret_token=...`.
- **Telegram link codes.** Codes are `LINK-` + 16 hex chars (64-bit CSPRNG), expire after 10 minutes (`expires_at` is unixepoch INTEGER in D1), allow 5 confirm attempts before burning, are limited to 10 confirm attempts/hour/IP, and requesting a new code invalidates the user's outstanding codes.
- **Group-chat refusals.** The bot only answers `/register`, `/whoami`, `/status`, `/link` and link-code confirmations in private chats, and HTML-escapes user-controlled text in `parse_mode: HTML` replies.

## Configuration

`engine/config-service.ts` is the canonical source for every environment
variable and its default; `docs/environment.md` is the human reference. Do not
restate the table here (it drifted silently for years).

Configuration layers (highest wins): process env (systemd/shell) > `.env`
file > `config.toml` > DB sidecar (`prism config set`, allowlist) > code
defaults. One config dir (`PRISM_CONFIG_DIR`) = one wallet/identity:
secrets (keys, wallet, keyed RPC URLs) live only in `.env` (0600);
strategy/profile config lives in `config.toml` (`engine/config-toml.ts`,
Bun.TOML, flat ENV-key leaves under section headings) installed via
`prism config profile <path>`; inspect/verify any layer with
`prism config show` (redacted, per-layer attribution + shadow warnings) —
never hand-edit overlapping drop-ins, where systemd silently wins over
the `.env` file on duplicate keys. Existing boxes migrate with
`prism config migrate` (see `docs/environment.md` → "Migrating an existing
box"; below v2 the version gate refuses to apply until a human passes
`--acknowledge-breaking`). Repo profiles are TOML:
`profiles/paper-bear.toml`, `profiles/paper-runner.toml`,
`profiles/paper-aggressive.toml`, `profiles/paper-meme.toml` (early-meme
lane capital-curve experiment: $300 paper portfolio, $50 tickets, mint-runner
exemption on, expected-profit priced over a 1h hold),
`profiles/paper-fallen-angel.toml`, `profiles/paper-rotation.toml`,
`profiles/paper-autonomous-shadow.toml`, `profiles/paper-recovery.toml`
(DRAFT — requires `prism config profile --force`), `profiles/paper-sol-bid.toml`
(PAPER-ONLY SOL deep-bid research lane; config load dies outside
`PAPER_TRADING=true`, isolated profile dir — engine `sol-bid-research.ts`),
`profiles/paper-sol-bid-shallow.toml` (PAPER-ONLY shallow counterpart to
`profiles/paper-sol-bid.toml`: identical keys except bid depth 0.30 vs 0.71, for
the single-variable wide one-sided Spot A/B on $300 paper capital, isolated
profile dir), `profiles/paper-support-range.toml` (PAPER-ONLY support-anchored asymmetric
normal-lane range A/B on $300 paper capital; `SUPPORT_RANGE_ENABLED` dies
outside `PAPER_TRADING=true`; support-invalidation/timebox exits; see
`docs/support-range-lane.md` + `engine/support-range.ts`), and
`profiles/live-bidask.toml` (bid-ask flip-up + bonus-stage + TP re-arm +
short-window hot-window toolkit).

## Common gotchas

- `WATCHLIST_POOLS` is parsed as comma-separated Solana public keys during configuration loading; invalid entries fail closed with the variable name and offending values. Numeric settings clamp to their configured bounds and emit a structured warning; non-finite values use the documented fallback.
- The former `RevenueService`/`ReferralService` Effect tags were deleted (no production consumer; the referral impl was a dummy stub). The revenue tier/fee pure functions live in `engine/revenue.ts`. `RevenueConfigService` remains wired for fee-share configuration.

- **`bun run dev` is guarded.** Use `prism dev` or `bun cli/index.ts dev`. Set `PRISM_ALLOW_DIRECT=true` only if you deliberately need direct execution.
- **`LOG_LEVEL` does not silence output.** `engine/logger.ts` never reads it: every level writes to `logs/audit-trail.jsonl` (debug lines skip the console echo only when stdout is not a TTY — piped/test output stays lean; the trail still records every level). `PRISM_LOGS_DIR` overrides the logs directory (tests redirect it to tmp).
- **Coverage thresholds apply only to included files.** Several large engine modules are excluded from coverage.
- **Embeddings are hash-only.** The ONNX backend was removed (AX-H): `EMBEDDINGS_BACKEND=onnx` logs a warning and hash vectors are always used — no model download, no network calls.
- **Bundled blacklists are empty.** `engine/data/deployer-blacklist.json` and `engine/data/token-blacklist.json` ship as `[]`. Override with `DEPLOYER_BLACKLIST_PATH` / `TOKEN_BLACKLIST_PATH`.
- **Live discovery is opt-in.** Keep `ENABLE_POOL_DISCOVERY=false` and configure `WATCHLIST_POOLS` with approved pools. Automatic market-scan/launch discovery includes launchpad pools — the market/launch gates + per-pool safety screen (age, holders, verified/freeze, renounced mint, transfer fee, volume authenticity, drift) adjudicate them; there is no blanket launchpad ban. The market-scan universe fetches BOTH axes by default (unset or `MARKET_SCAN_UNIVERSE_SORT=tvl` resolves to the `"tvl"` sentinel, which the adapter expands to TVL-desc + fee/TVL-desc pages deduped; `=fee` keeps the single-axis fee fetch), so hot small pools enter the fetched pages automatically.
- **Deployer blacklist uses the mint-authority fallback.** Each cycle the engine fetches on-chain mint authorities (`adapter.getMintAuthorities`, 1h cache) and passes the mint authority to `blacklist.checkPool()` as the deployer fallback; Metaplex update-authority metadata is not fetched. Pools flagged by the Data API (`is_blacklisted`) or by the token/deployer blacklist are rejected before metric evaluation and are NEVER exempted. Freeze-authority screening is now allowlist-aware: freeze-authority tokens on `STABLECOIN_MINTS` (default USDC/USDT/PYUSD) are exempted; other freeze-enabled tokens pass when the Data API or Jupiter verifies them, when `FREEZE_SMART_SCREENING=true` (with a warning memory + audit note), and are rejected otherwise with an actionable config hint. See IL protection and Token-risk overlay.
- **Blacklist files reload on change.** `BlacklistLive` checks each configured file's modification time and size before lookups; a changed, valid JSON string array is active on the next blacklist check. A malformed replacement retains the last valid set and logs the load failure.
- **ENTER caps per cycle.** At most one ENTER per pool per cycle, up to `MAX_POSITIONS_PER_POOL` positions on that pool (default 2) and `MAX_OPEN_POSITIONS` positions in total. A pool that exited a position in the same cycle never re-enters in that pass; the aggregate per-pool exposure gate (`MAX_PER_POOL_ALLOCATION_PCT` across the sum of the pool's positions) can still cap or reject the new entry.
- **Live rebalances are atomic.** `adapter.rebalancePosition` uses the Meteora SDK's atomic path (`simulateRebalancePosition` → `dlmm.rebalancePosition` → init-bin-array tx, then one rebalance tx) instead of close+reopen: the position account and its `positionPubKey` are preserved, so entry accounting and cumulative fees survive, and there is no zero-exposure window. The reshaped size is the position's current on-chain liquidity (full withdraw + redeposit) plus an explicit `topUp` only from auto-compound (just-claimed net fees) — never paper config. Fees are still claimed by the engine's own claim path first, so the atomic instruction runs with `shouldClaimFee=false` (no double-claim). The gate is simulation-first: live `simulateRebalance` returns the position's real claimable fees and the quoted bin-array/bitmap rent (paper mode keeps a pool-level heuristic via `estimatePaperRebalanceBenefit`). Simulation/transport failure fails closed (no rebalance that cycle); an execution failure flags the pool for the next cycle's reconcile, which also re-syncs a tracked position's range when the same on-chain position has drifted.
- **Live entry balance policy.** Live entries fail closed when the wallet cannot fund the entry; they are not silently downsized. When exactly one leg is short but the held leg covers the full position size, entry takes the SDK single-sided deposit path (full size in the held token) instead of failing — see Entry strategy shapes and single-sided deposits. The adapter's post-entry fill proof threads a `fillVerified` boolean into the ENTER event metadata (absent when unmeasured, e.g. legacy/paper mocks): `true` when a fresh position read verified the fill, `false` when the read stayed unverified after bounded retries — unverified entries still book fail-open, plus a `[fill-verify-unverified]` warn and warning-memory note.
- **Live entry retry policy.** Deterministic insufficient-token failures are exponentially backed off per pool (30 minutes to 6 hours) to avoid repeating doomed entries and amplifying RPC load.
- **Scan metrics.** Cycle logs report `decided`, `executed`, and `failed` pools separately; `decided` is not a success count.
- **Scan failure semantics.** `failed` counts processing or execution failures; risk and backoff gates are rejected decisions recorded in the audit trail, not execution failures.
- **sqlite-vec extension.** Source installs rely on `scripts/generate-vec-embed.ts` to generate the gitignored embedded extension module at build time (never committed); bundled installs provide the native extension via `PRISM_VEC0_PATH`.
- **`prism doctor` fails on dead vector memory.** The `memory` check runs the sqlite-vec availability probe and reports FAIL (driving exit 1) when vector memory cannot load, with platform-specific remediation (macOS `brew install sqlite`; Linux/Docker `libsqlite3-0` / `sqlite-libs`; otherwise verify `PRISM_VEC0_PATH` and the shipped `lib/vec0.*`). The companion `native-bindings` check is WARN-only. The `bigint: Failed to load bindings` warning it references no longer fires at startup: release bundles alias `bigint-buffer` (a `@solana/web3.js` dependency) to its bindings-free pure-JS `dist/browser.js` entry (`tsdown.config.ts` / `tsdown.cli.config.ts`), so `require('bindings')` is never bundled, and source runs install a startup `console.warn` filter (`engine/bigint-warning-filter.ts`) as defense-in-depth. The pure-JS path is bit-for-bit identical to the native addon, so this is a no-op functionally; the doctor check now documents why a user might still see a single debug line, not a warning. Root cause fixed this release: `vec_memory` declared `REAL` auxiliary columns that vec0 (TEXT/INTEGER/DOUBLE/BLOB only) could never construct, so the table silently failed to create and memory recall/recording was dead on every install; the aux columns are now `DOUBLE`.
- **Backtest fidelity (Wave 11).** Replay uses the shared decision/risk kernel for position identity, per-pool and portfolio caps, trailing-stop behavior, memory inputs, and dynamic sizing. Replay now also wires the live price-drift anchor (oldest tick in the trailing 26h window → `snapshotPriceDrift`, so fee/IL uses measured drift instead of the binStep proxy) and honest fee accrual (datapi ticks only, mirroring live paper accrual; synthetic fixtures opt in via `accrueUnmeasuredFees`). Snapshots persist capture enrichments since schema v30 (leg mints, farm flags, Data-API fee/TVL windows 1h/12h/24h, per-pool base fee %, bin-utilization/reserves scalars computed from the freshly fetched bins) — `snapshotsToTicks` restores them onto tick pools; legacy rows stay unknown. The replay kernel now implements the modeled deterministic chain in live order (TA → IL-dominance → volume-authenticity → fee/IL → yield-regression → trailing, plus drift/fee-IL/candidate/score ENTER gates, sizing/allocation, and modeled close costs — BR8–BR12 formal series); remaining divergences are lifecycle/W15 exits, evolved thresholds/weights (replay uses static defaults), per-lane ENTER thresholds (AX-L), and hot-window/rotation lanes (freshness guard: `--source replay` refuses when the effective config enables an unmodeled opt-in lane — fallen-angel, support-range, sol-bid, bidask flip, bonus stage, TP re-arm, rotation — while synthetic warns with the same lane list), so sweep rankings are still not live-trustworthy until matched-cohort calibration closes them (see `docs/replay-calibration.md`). It remains an offline simulation: it does not submit live transactions, reproduce RPC/SDK transport timing, or forecast execution quality, slippage, or fills. Treat results as deterministic strategy regression and parity checks, not a performance forecast.
- **Screener bin-utilization filter is bounded.** Discovery data comes from the Data API without per-bin data, so `minBinUtilization` is enforced only for the first 10 screened candidates via an on-chain `getBinArray` probe; the rest pass through and the per-pool scan loop re-applies the gate.
- **Risk size cap follows `MAX_PER_POOL_ALLOCATION_PCT`.** The per-position cap in `risk-service.ts` is the configured allocation pct (default 40%), not a hardcoded constant.
- **`.env.example` is a partial reference.** Always verify env vars against `engine/config-service.ts` (canonical) and `docs/environment.md` (human reference); `bun run docs:audit` checks its env keys/values against config-service.

## Where to look first

- New to the codebase: `engine/index.ts` → `engine/run-engine.ts` → `engine/program.ts` → `engine/services.ts` → `engine/config-service.ts`.
- Adding a service: `engine/services.ts` (`Context.Service`) + new `engine/x-service.ts` (Layer) + `buildLayer()` in `engine/program.ts`.
- Adding a risk check: `engine/risk-service.ts` `evaluateRisk()`.
- Changing decision rules: the scan loop in `engine/program.ts` and its shared pure kernel in `engine/cycle/evaluate-pool.ts`.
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
- Prefer deep, cohesive modules and discriminated unions over flat/stringly-typed bags and god files. Delete dead code and unused exports.
- Highly prefer E2E tests as the sole testing mechanism. Use them to verify complex features work. At the end of E2E tests, produce a verifiable and repeatable artifact.
- No low-value, snapshot-only, copy-paste, or spy-only tests.
- If you must test a system in isolation, FIRST write all the ways it could fail, THEN write the code.
