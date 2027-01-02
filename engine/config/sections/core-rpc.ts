import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type { RebalanceDirection } from "../../rebalance-policy.js";
import {
  AUTONOMOUS_TOKEN_CONFIG_DEFAULTS,
  CAPITAL_TIER_VALUES,
  DEFAULT_ENTRY_VOLUME_AUTH_MIN,
  DEFAULT_VOLUME_AUTH_THRESHOLD,
  keylessPublicRpcOverride,
  normalizeHeliusUrlList,
  resolvePrimaryRpcUrl,
  resolveRpcFallbackUrl,
  resolveTxHistoryRpcFallbackUrl,
  resolveTxHistoryRpcUrl,
} from "../parse.js";
import { RPC_PACING_TIMEOUT_HEADROOM_MS, resolveRpcMinIntervalMs } from "../../rpc-budget.js";
import { recordConfigWarning } from "../warnings.js";
import type { ConfigLoadHelpers } from "../load-helpers.js";
import { EURC_MINT } from "../../depeg-liquidity-detector.js";
import { DEFAULT_ALLOWED_QUOTE_MINTS } from "../../quote-allowlist.js";

function solanaRpcUrlFromLayer(configured: string, isTest: boolean): string {
  if (configured !== "") return configured;
  return isTest ? "https://example.com" : "https://api.mainnet-beta.solana.com";
}

function autonomousTokenModeFromLayer(raw: string): string {
  return raw.trim() || AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.autonomousTokenMode;
}

export function loadCoreRpcSection(helpers: ConfigLoadHelpers, isTest: boolean) {
  const {
    validatedNumber,
    validatedBoolean,
    validatedEnum,
    dieIfNotIntegerEnv,
    parseAutonomousTokenMode,
    loadWalletPrivateKey,
    requireAgentInstanceId,
    assertSolBidResearchPaperOnly,
  } = helpers;
  return Effect.gen(function* () {
    const walletPrivateKey = yield* loadWalletPrivateKey();
    const heliusApiKey = yield* Config.String("HELIUS_API_KEY").pipe(
      Effect.orElseSucceed(() => (isTest ? "test-helius-key" : "")),
    );
    const heliusDasDisabled = yield* validatedBoolean("HELIUS_DAS_DISABLED", false);
    const solanaRpcUrlConfigured = yield* Config.String("SOLANA_RPC_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const solanaRpcUrlRaw = solanaRpcUrlFromLayer(solanaRpcUrlConfigured, isTest);
    const solanaRpcFallbackUrlRaw = yield* Config.String("SOLANA_RPC_FALLBACK_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );

    // If no SOLANA_RPC_URL is configured but a Helius key is present, prefer
    // Helius over the public Solana RPC for reliability.
    const solanaRpcUrl = normalizeHeliusUrlList(
      resolvePrimaryRpcUrl(solanaRpcUrlRaw, isTest, heliusApiKey, solanaRpcUrlConfigured),
      heliusApiKey,
    );
    // An explicit keyless public SOLANA_RPC_URL shadows HELIUS_API_KEY in
    // resolvePrimaryRpcUrl. Warn instead of silently running live traffic on
    // the shared public rate limit; do not change precedence (operators may
    // deliberately choose a public/private endpoint over their Helius key).
    const heliusKeyConfigured = isTest
      ? (process.env.HELIUS_API_KEY ?? "").trim().length > 0
      : heliusApiKey.trim().length > 0;
    const keylessPrimary = heliusKeyConfigured ? keylessPublicRpcOverride(solanaRpcUrl) : null;
    if (keylessPrimary !== null) {
      recordConfigWarning(
        "SOLANA_RPC_URL",
        keylessPrimary,
        "HELIUS_API_KEY is set — unset SOLANA_RPC_URL to prefer Helius as the primary RPC",
      );
    }
    const solanaSendTxRpcUrlRaw = yield* Config.String("SOLANA_SEND_TX_RPC_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    // Dedicated private tx-submission endpoint (Jito Block Engine / Helius
    // SWQoS / private RPC). Env-only secret: never from config.toml/DB, masked
    // in logs/CLI. Empty/unset routes sends through the read RPC pool.
    const solanaSendTxRpcUrl = normalizeHeliusUrlList(solanaSendTxRpcUrlRaw.trim(), heliusApiKey);

    // Default the RPC fallback to keyless public providers ONLY for keyless
    // public primaries (see resolveRpcFallbackUrl). A paid/keyed primary gets no
    // silent public fallback — only an explicit SOLANA_RPC_FALLBACK_URL.
    const solanaRpcFallbackUrl = normalizeHeliusUrlList(
      resolveRpcFallbackUrl(solanaRpcFallbackUrlRaw, solanaRpcUrl, isTest),
      heliusApiKey,
    );
    const txHistoryRpcUrlRaw = yield* Config.String("TX_HISTORY_RPC_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    const txHistoryRpcFallbackUrlRaw = yield* Config.String("TX_HISTORY_RPC_FALLBACK_URL").pipe(
      Effect.orElseSucceed(() => ""),
    );
    // Dedicated TX-history RPC slots are separate from the adapter pool: keyless
    // history sweeps only need getSignaturesForAddress/getTransaction, while the
    // adapter's wallet-holding reads require support for programId-filtered
    // getTokenAccountsByOwner that some public nodes lack. Empty/unset slots
    // default to the adapter's resolved endpoint URLs (pre-existing behavior).
    const txHistoryRpcUrl = normalizeHeliusUrlList(
      resolveTxHistoryRpcUrl(txHistoryRpcUrlRaw, solanaRpcUrl),
      heliusApiKey,
    );
    const txHistoryRpcFallbackUrl = normalizeHeliusUrlList(
      resolveTxHistoryRpcFallbackUrl(
        txHistoryRpcFallbackUrlRaw,
        txHistoryRpcUrlRaw,
        solanaRpcFallbackUrl,
      ),
      heliusApiKey,
    );
    // Rate-limit pacing for Solana RPC. The documented public endpoint allows
    // ~4 req/s per method, so 250ms leaves headroom. Pacing is per endpoint in
    // the adapter: adding independent providers multiplies aggregate capacity,
    // so the interval (and the RPC_REQUESTS_PER_DAY allowance derived below) is
    // honoured by EACH configured endpoint, never divided across them.
    const rpcMinIntervalMsConfigured = yield* validatedNumber(
      "RPC_MIN_INTERVAL_MS",
      0,
      250,
      10_000,
    );
    // Per-arm daily request allowance: its derived minimum spacing bounds the
    // rate this profile offers to a per-IP quota shared with the other profiles
    // on the box. A budget can only slow traffic down, never speed up an
    // explicitly faster interval. The allowance is the profile's TOTAL: the
    // adapter splits it across the read pool (per-endpoint budgets), so adding
    // a provider shares the same allowance out instead of multiplying it —
    // RPC_ENDPOINT_BUDGETS states a provider's own published limit instead.
    const rpcRequestsPerDay = yield* validatedNumber("RPC_REQUESTS_PER_DAY", 0, 0, 1_000_000_000);
    // Held-position reserve for the daily RPC allowance: with a positive
    // percentage the cycle stops NEW-pool evaluations once the read pool's
    // remaining allowance falls to this share, keeping the rest for held
    // pools' EXIT/valuation reads. 0 (default) = off — the cycle sheds nothing.
    const rpcHeldReservePct = yield* validatedNumber("RPC_HELD_RESERVE_PCT", 0, 0, 95);
    const rpcInterval = resolveRpcMinIntervalMs({
      configuredIntervalMs: rpcMinIntervalMsConfigured,
      budgetPerDay: rpcRequestsPerDay,
    });
    const rpcMinIntervalMs = rpcInterval.intervalMs;
    if (rpcInterval.derivedFromBudgetMs > rpcMinIntervalMsConfigured) {
      recordConfigWarning(
        "RPC_MIN_INTERVAL_MS",
        String(rpcMinIntervalMsConfigured),
        `${Math.round(rpcInterval.derivedFromBudgetMs)} (derived from RPC_REQUESTS_PER_DAY=${rpcRequestsPerDay})`,
      );
    }
    // Pacing queue time is discounted from the attempt deadline (so it can never
    // expire a healthy compound read), but at this spacing one attempt's own
    // dispatch chain alone outlasts a whole attempt timeout: a cycle's reads
    // serialize. Warn because it is almost always a mis-typed allowance.
    if (rpcMinIntervalMs > RPC_PACING_TIMEOUT_HEADROOM_MS) {
      recordConfigWarning(
        "RPC_MIN_INTERVAL_MS",
        String(rpcMinIntervalMs),
        `${rpcMinIntervalMs} exceeds half the RPC attempt timeout (${RPC_PACING_TIMEOUT_HEADROOM_MS * 2}ms) — one compound read's dispatches queue longer than a whole attempt`,
      );
    }
    // Per-provider published limits, index-aligned with the read pool
    // (SOLANA_RPC_URL legs first, then SOLANA_RPC_FALLBACK_URL). A positive entry
    // states that provider's own limit; absent/zero entries split what the stated
    // limits left of the profile allowance. The adapter scales the list down when
    // the entries sum past the profile, so the split can never outspend it.
    const rpcEndpointBudgetsRaw = yield* Config.String("RPC_ENDPOINT_BUDGETS").pipe(
      Effect.orElseSucceed(() => ""),
    );
    // Positions are preserved: a blank or invalid entry becomes NaN, which the
    // allocator reads as "unstated" FOR THAT INDEX. Dropping entries instead
    // would shift every later provider's published limit onto its neighbour.
    const rpcEndpointBudgets = rpcEndpointBudgetsRaw
      .split(",")
      .map((entry) => entry.trim())
      .map((entry) => (entry === "" ? Number.NaN : Number(entry)));
    const invalidEndpointBudget = rpcEndpointBudgetsRaw
      .split(",")
      .map((entry) => entry.trim())
      .find((entry) => entry !== "" && !Number.isFinite(Number(entry)));
    if (invalidEndpointBudget !== undefined) {
      recordConfigWarning(
        "RPC_ENDPOINT_BUDGETS",
        invalidEndpointBudget,
        "not a number; that endpoint takes (or keeps) its share of what the stated limits leave",
      );
    }
    const rpcPoolStrategy = yield* validatedEnum(
      "RPC_POOL_STRATEGY",
      ["sticky", "spread"] as const,
      "sticky",
    );
    // DLMM.create costs 1-2 Solana RPC reads per pool; the lbPair immutable
    // fields do not change, so a longer TTL skips re-creation on repeat cycles.
    // AX-PERF: default 300s → 1800s. The cached DLMM instance's consumed
    // fields (mints, binStep, decimals) are immutable on-chain; dynamic
    // values (active bin, bins, reserves, position values) are read fresh
    // via the sliced-RPC paths and never served from this cache, and the
    // tx-building paths (ENTER, both REBALANCEs) call refetchStates() on
    // the cached instance before building instructions, so a stale
    // lbPair.activeId can never reach a deposit/rebalance. A 30-min TTL
    // cuts SDK create crawls ~6x on cold-pool rotations.
    const dlmmCacheTtlMs = yield* validatedNumber(
      "DLMM_CACHE_TTL_MS",
      60_000,
      1_800_000,
      3_600_000,
    );
    const paperTrading = yield* validatedBoolean("PAPER_TRADING", true);
    const paperEntryFeeIlMemoryEnabled = yield* validatedBoolean(
      "PAPER_ENTRY_FEE_IL_MEMORY_ENABLED",
      false,
    );
    const paperEntryFeeIlCoverageEnabled = yield* validatedBoolean(
      "PAPER_ENTRY_FEE_IL_COVERAGE_ENABLED",
      false,
    );
    const wireMeterEnabled = yield* validatedBoolean("PRISM_WIRE_METER", true);
    const configHotReloadEnabled = yield* validatedBoolean("CONFIG_HOT_RELOAD_ENABLED", false);
    const capitalTier = yield* validatedEnum("CAPITAL_TIER", CAPITAL_TIER_VALUES, "manual");
    const autonomousTokenModeRaw = yield* Config.String("AUTONOMOUS_TOKEN_MODE").pipe(
      Effect.orElseSucceed(() => AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.autonomousTokenMode),
    );
    const autonomousTokenMode = yield* parseAutonomousTokenMode(
      autonomousTokenModeFromLayer(autonomousTokenModeRaw),
    );
    const candidateMinHealthyScans = Math.floor(
      yield* validatedNumber(
        "CANDIDATE_MIN_HEALTHY_SCANS",
        1,
        AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.candidateMinHealthyScans,
      ),
    );
    const candidateMinObservationMs = yield* validatedNumber(
      "CANDIDATE_MIN_OBSERVATION_MS",
      0,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.candidateMinObservationMs,
    );
    const candidateScanLimit = Math.floor(
      yield* validatedNumber(
        "CANDIDATE_SCAN_LIMIT",
        1,
        AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.candidateScanLimit,
      ),
    );
    const candidateMinPoolAgeMs = yield* validatedNumber(
      "CANDIDATE_MIN_POOL_AGE_MS",
      0,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.candidateMinPoolAgeMs,
    );
    const maxMarketDataAgeMs = yield* validatedNumber(
      "MAX_MARKET_DATA_AGE_MS",
      1,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxMarketDataAgeMs,
    );
    const maxSwapSlippageBpsRaw = yield* Config.String("MAX_SWAP_SLIPPAGE_BPS").pipe(
      Effect.orElseSucceed(() => ""),
    );
    yield* dieIfNotIntegerEnv("MAX_SWAP_SLIPPAGE_BPS", maxSwapSlippageBpsRaw);
    // The adapter hard-caps both of these (HARD_MAX_SWAP_SLIPPAGE_BPS /
    // HARD_MAX_SWAP_PRICE_IMPACT_BPS in engine/adapter/types-and-constants.ts)
    // at exactly the defaults below, so the validated ceiling IS the default:
    // a configured value above it could only be clamped silently at the swap.
    const maxSwapSlippageBps = yield* validatedNumber(
      "MAX_SWAP_SLIPPAGE_BPS",
      0,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxSwapSlippageBps,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxSwapSlippageBps,
    );
    const maxSwapPriceImpactBps = yield* validatedNumber(
      "MAX_SWAP_PRICE_IMPACT_BPS",
      0,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxSwapPriceImpactBps,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxSwapPriceImpactBps,
    );
    const settlementMaxImpactPct = yield* validatedNumber(
      "SETTLEMENT_MAX_IMPACT_PCT",
      0,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.settlementMaxImpactPct,
      100,
    );
    // Bounded post-close exit/orphan settlement unwind ceiling (integer bps,
    // 100..500; 100 = off). Values <= 100 clamp to 100 (disabled), above 500
    // clamp to the adapter's HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS.
    const exitSettlementMaxImpactBps = Math.ceil(
      yield* validatedNumber(
        "EXIT_SETTLEMENT_MAX_IMPACT_BPS",
        100,
        AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.exitSettlementMaxImpactBps,
        500,
      ),
    );
    const settlementDustUsd = yield* validatedNumber(
      "SETTLEMENT_DUST_USD",
      0,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.settlementDustUsd,
    );
    const settlementMaxPendingMs = yield* validatedNumber(
      "SETTLEMENT_MAX_PENDING_MS",
      1,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.settlementMaxPendingMs,
    );
    const maxDailyDrawdownPct = yield* validatedNumber(
      "MAX_DAILY_DRAWDOWN_PCT",
      0,
      AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxDailyDrawdownPct,
      100,
    );
    // SOL-denominated daily drawdown: telemetry seeding defaults ON (observability
    // only — persists a baseline, never blocks); gate enforcement defaults
    // OFF and needs a positive MAX_SOL_DAILY_DRAWDOWN_PCT. USD behavior is
    // unchanged unless the operator explicitly enables the SOL gate.
    const solDailyDrawdownTelemetryEnabled = yield* validatedBoolean(
      "SOL_DAILY_DRAWDOWN_TELEMETRY_ENABLED",
      true,
    );
    const solDailyDrawdownEnabled = yield* validatedBoolean("SOL_DAILY_DRAWDOWN_ENABLED", false);
    const maxSolDailyDrawdownPct = yield* validatedNumber("MAX_SOL_DAILY_DRAWDOWN_PCT", 0, 0, 100);
    const maxConsecutiveExecutionFailures = Math.floor(
      yield* validatedNumber(
        "MAX_CONSECUTIVE_EXECUTION_FAILURES",
        1,
        AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxConsecutiveExecutionFailures,
      ),
    );
    const agentInstanceIdRaw = yield* Config.String("AGENT_INSTANCE_ID").pipe(
      Effect.orElseSucceed(() => AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.agentInstanceId),
    );
    const agentInstanceId = yield* requireAgentInstanceId(agentInstanceIdRaw);
    const scanIntervalMs = yield* validatedNumber("SCAN_INTERVAL_MS", 10_000, 600_000, 3_600_000);
    const scanCycleBudgetMs = yield* validatedNumber("SCAN_CYCLE_BUDGET_MS", 0, 0, 3_600_000);
    // Fast held-position risk watchdog poll cadence (ms): 0 disables. Active
    // values below the 10s floor clamp up to 10s (valid 0 or 10_000..300_000).
    const positionRiskPollMsRaw = yield* validatedNumber(
      "POSITION_RISK_POLL_MS",
      0,
      30_000,
      300_000,
    );
    const positionRiskPollMs =
      positionRiskPollMsRaw === 0 ? 0 : Math.max(10_000, positionRiskPollMsRaw);
    if (positionRiskPollMs !== positionRiskPollMsRaw) {
      recordConfigWarning(
        "POSITION_RISK_POLL_MS",
        String(positionRiskPollMsRaw),
        String(positionRiskPollMs),
      );
    }
    // Repeated-tremor bounce-exit knobs (numeric; TREMOR_EXIT_MIN_DROPS=0 disables).
    const tremorExitMinDrops = Math.floor(
      yield* validatedNumber("TREMOR_EXIT_MIN_DROPS", 0, 2, 10),
    );
    const tremorExitDropPct = yield* validatedNumber("TREMOR_EXIT_DROP_PCT", 0.01, 0.05, 0.25);
    const tremorExitBouncePct = yield* validatedNumber("TREMOR_EXIT_BOUNCE_PCT", 0, 0.025, 0.15);
    // Normal-lane maker-unwind (opt-in, default OFF): an OOR-below position
    // that filled into Token X can be relisted as a single-sided Ask BidAsk
    // band above the active bin instead of closed through a taker swap. The
    // width/timeout/loss knobs feed `engine/maker-unwind.ts`; the policy's own
    // stops (timeout, loss floor, downtrend break) keep hard exit sovereignty.
    const makerUnwindEnabled = yield* validatedBoolean("MAKER_UNWIND_ENABLED", false);
    const makerUnwindWidthBins = Math.floor(
      yield* validatedNumber("MAKER_UNWIND_WIDTH_BINS", 2, 6, 70),
    );
    const makerUnwindTimeoutMs = yield* validatedNumber(
      "MAKER_UNWIND_TIMEOUT_MS",
      60_000,
      1_800_000,
      86_400_000,
    );
    const makerUnwindMaxLossPct = yield* validatedNumber(
      "MAKER_UNWIND_MAX_LOSS_PCT",
      0.001,
      0.05,
      1,
    );
    const minPoolTvlUsd = yield* validatedNumber("MIN_POOL_TVL_USD", 0, 50_000);
    const minFeeIlRatio = yield* validatedNumber("MIN_FEE_IL_RATIO", 0, 1.2, 10);
    // Fee-vs-realised-volatility ENTER screen: ships DISABLED because no
    // calibrated threshold exists yet — the 60-day ledger carries no
    // entry-time fee APR or σ, so the ratio is measured and logged now and a
    // floor is set only once forward data exists. 1.0 is break-even.
    const feeVolatilityGateEnabled = yield* validatedBoolean("FEE_VOLATILITY_GATE_ENABLED", false);
    const feeVolatilityMinRatio = yield* validatedNumber("FEE_VOLATILITY_MIN_RATIO", 0.01, 1, 100);
    const feeVolatilityHoldMs = yield* validatedNumber(
      "FEE_VOLATILITY_HOLD_MS",
      60_000,
      3_600_000,
      86_400_000,
    );
    const tvlDropExitPct = yield* validatedNumber("TVL_DROP_EXIT_PCT", 0, 0.3, 1);
    const volumeAuthThreshold = yield* validatedNumber(
      "VOLUME_AUTH_THRESHOLD",
      0,
      DEFAULT_VOLUME_AUTH_THRESHOLD,
      1,
    );
    // ENTER-side volume-authenticity floor (was the hardcoded
    // CANDIDATE_VOLUME_AUTH_MIN in strategy-service). Preserved as requested
    // here; `clampEntryVolumeAuthFloor` raises it to the EFFECTIVE
    // VOLUME_AUTH_THRESHOLD (after env, config.toml and DB layers resolve) and
    // records a warning when the value does not stand.
    const entryVolumeAuthMin = yield* validatedNumber(
      "ENTRY_VOLUME_AUTH_MIN",
      0,
      DEFAULT_ENTRY_VOLUME_AUTH_MIN,
      1,
    );
    const minRebalanceIntervalMs = yield* validatedNumber(
      "MIN_REBALANCE_INTERVAL_MS",
      0,
      24 * 60 * 60 * 1000,
    );
    const rebalanceGraceFloorMs = yield* validatedNumber("REBALANCE_GRACE_FLOOR_MS", 0, 3_600_000);
    const minRebalanceNetBenefitUsd = yield* validatedNumber(
      "MIN_REBALANCE_NET_BENEFIT_USD",
      0,
      10,
    );
    const minRebalanceNetBenefitPct = yield* validatedNumber(
      "MIN_REBALANCE_NET_BENEFIT_PCT",
      0,
      0,
      1,
    );
    const rebalanceCrystallizationFactor = yield* validatedNumber(
      "REBALANCE_CRYSTALLIZATION_FACTOR",
      0,
      1,
      2,
    );
    const rebalanceDirection: RebalanceDirection = yield* validatedEnum(
      "REBALANCE_DIRECTION",
      ["both", "up", "down"] as const,
      "both",
    );
    const redistributionTriggerBins = Math.floor(
      yield* validatedNumber("REDISTRIBUTION_TRIGGER_BINS", 0, 0, 51),
    );
    const redistributionMinIntervalMs = yield* validatedNumber(
      "REDISTRIBUTION_MIN_INTERVAL_MS",
      0,
      3_600_000,
      86_400_000,
    );
    const redistributionFlipBufferBins = Math.floor(
      yield* validatedNumber("REDISTRIBUTION_FLIP_BUFFER_BINS", 0, 0, 20),
    );
    const confidenceThreshold = yield* validatedNumber("CONFIDENCE_THRESHOLD", 0, 0.65, 1);
    const paperPortfolioUsd = yield* validatedNumber("PAPER_PORTFOLIO_USD", 1, 10_000);
    // W3-FIDELITY paper execution-reality knobs. Defaults match live-parity
    // (`isPaperParityProfile`); 0 selects the idealized-sandbox behavior.
    const paperExitShortfallBps = yield* validatedNumber("PAPER_EXIT_SHORTFALL_BPS", 0, 50, 1000);
    const paperRentLockLamports = yield* validatedNumber(
      "PAPER_RENT_LOCK_LAMPORTS",
      0,
      45_000_000,
      1_000_000_000,
    );
    const paperPriorityFeeUsd = yield* validatedNumber("PAPER_PRIORITY_FEE_USD", 0, 0.001, 10);
    const paperUseLiveSolPrice = yield* validatedBoolean("PAPER_USE_LIVE_SOL_PRICE", true);
    const minBinUtilization = yield* validatedNumber("MIN_BIN_UTILIZATION", 0, 0.3, 1);
    const maxRebalanceRangeBins = yield* validatedNumber("MAX_REBALANCE_RANGE_BINS", 1, 200, 200);
    // Lifetime per-position rebalance cap (0 = off, the default): a position
    // whose recorded REBALANCE events reached this count is held instead of
    // reshaped. EXIT is never gated. Bounded 0..1000 — the cap is a churn
    // brake, not a range knob, and non-integer input floors at the kernel.
    const maxRebalancesPerPosition = yield* validatedNumber(
      "MAX_REBALANCES_PER_POSITION",
      0,
      0,
      1_000,
    );
    // Paper-only SOL deep-bid research lane (engine/sol-bid-research.ts). The
    // hard paper-only guard dies at config load when the switch is on outside
    // PAPER_TRADING — the research profile can never run a live strategy.
    const solBidResearchEnabled = yield* validatedBoolean("SOL_BID_RESEARCH_ENABLED", false);
    const solBidResearchDepthPct = yield* validatedNumber(
      "SOL_BID_RESEARCH_DEPTH_PCT",
      0.05,
      0.71,
      0.95,
    );
    const solBidResearchExitSwapCostPct = yield* validatedNumber(
      "SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT",
      0,
      0.03,
      0.5,
    );
    yield* assertSolBidResearchPaperOnly(solBidResearchEnabled, paperTrading);
    const watchlistPoolsRaw = yield* Config.String("WATCHLIST_POOLS").pipe(
      Effect.orElseSucceed(() => ""),
    );
    // Default = the verified stablecoin mints (USDC, USDT, PYUSD, EURC). An
    // explicit empty value (STABLECOIN_MINTS=) is present, not absent, so it
    // disables the allowlist (empty set). Entries are pubkey-validated below,
    // fail-closed.
    const stablecoinMintsRaw = yield* Config.String("STABLECOIN_MINTS").pipe(
      Effect.orElseSucceed(() =>
        [
          "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
          "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo",
          EURC_MINT,
        ].join(","),
      ),
    );
    // Default = SOL + USDC + USDT + PYUSD + EURC. An explicit empty value
    // (ALLOWED_QUOTE_MINTS=) is present, not absent, so it disables the
    // quote-token allowlist entirely (legacy profiles keep admitting^^).
    const allowedQuoteMintsRaw = yield* Config.String("ALLOWED_QUOTE_MINTS").pipe(
      Effect.orElseSucceed(() => DEFAULT_ALLOWED_QUOTE_MINTS.join(",")),
    );
    const depegAbsoluteUsd = yield* validatedNumber("DEPEG_ABSOLUTE_USD", 0.001, 0.02);
    const depegRelativePct = yield* validatedNumber("DEPEG_RELATIVE_PCT", 0.001, 0.02);
    const liquidityDrainPct = yield* validatedNumber("LIQUIDITY_DRAIN_PCT", 0.01, 0.9);
    const liquidityDrainLookbackSnapshots = yield* validatedNumber(
      "LIQUIDITY_DRAIN_LOOKBACK_SNAPSHOTS",
      1,
      12,
      // The bounded anchor query reads at most 64 rows: the reference snapshot is
      // the Nth-newest, so a larger lookback would have no reference to compare
      // against and would silently disable the drain signal.
      64,
    );

    return {
      fields: {
        walletPrivateKey,
        heliusApiKey,
        heliusDasDisabled,
        solanaRpcUrl,
        solanaRpcFallbackUrl,
        solanaSendTxRpcUrl,
        rpcMinIntervalMs,
        rpcRequestsPerDay,
        rpcHeldReservePct,
        rpcEndpointBudgets,
        rpcPoolStrategy,
        dlmmCacheTtlMs,
        paperTrading,
        paperEntryFeeIlMemoryEnabled,
        paperEntryFeeIlCoverageEnabled,
        wireMeterEnabled,
        configHotReloadEnabled,
        capitalTier,
        autonomousTokenMode,
        candidateMinHealthyScans,
        candidateMinObservationMs,
        candidateScanLimit,
        candidateMinPoolAgeMs,
        maxMarketDataAgeMs,
        maxSwapSlippageBps,
        maxSwapPriceImpactBps,
        settlementMaxImpactPct,
        exitSettlementMaxImpactBps,
        settlementDustUsd,
        settlementMaxPendingMs,
        maxDailyDrawdownPct,
        solDailyDrawdownTelemetryEnabled,
        solDailyDrawdownEnabled,
        maxSolDailyDrawdownPct,
        maxConsecutiveExecutionFailures,
        agentInstanceId,
        scanIntervalMs,
        scanCycleBudgetMs,
        positionRiskPollMs,
        tremorExitMinDrops,
        tremorExitDropPct,
        tremorExitBouncePct,
        makerUnwindEnabled,
        makerUnwindWidthBins,
        makerUnwindTimeoutMs,
        makerUnwindMaxLossPct,
        minPoolTvlUsd,
        minFeeIlRatio,
        feeVolatilityGateEnabled,
        feeVolatilityMinRatio,
        feeVolatilityHoldMs,
        tvlDropExitPct,
        volumeAuthThreshold,
        entryVolumeAuthMin,
        minRebalanceIntervalMs,
        rebalanceGraceFloorMs,
        minRebalanceNetBenefitUsd,
        minRebalanceNetBenefitPct,
        rebalanceCrystallizationFactor,
        rebalanceDirection,
        redistributionTriggerBins,
        redistributionMinIntervalMs,
        redistributionFlipBufferBins,
        confidenceThreshold,
        paperPortfolioUsd,
        paperExitShortfallBps,
        paperRentLockLamports,
        paperPriorityFeeUsd,
        paperUseLiveSolPrice,
        minBinUtilization,
        maxRebalanceRangeBins,
        maxRebalancesPerPosition,
        solBidResearchEnabled,
        solBidResearchDepthPct,
        solBidResearchExitSwapCostPct,
        depegAbsoluteUsd,
        depegRelativePct,
        liquidityDrainPct,
        liquidityDrainLookbackSnapshots,
        txHistoryRpcUrl,
        txHistoryRpcFallbackUrl,
      },
      watchlistPoolsRaw,
      stablecoinMintsRaw,
      allowedQuoteMintsRaw,
    };
  });
}
