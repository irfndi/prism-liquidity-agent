import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { vi } from "vitest";
import type { PoolState, BinArray, AgentDecision } from "../engine/types.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AppConfig } from "../engine/config-service.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { DbLive } from "../engine/db-service.js";
import { MemoryLive } from "../engine/memory-service.js";
import { RiskLive } from "../engine/risk-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AgentStateMutable } from "../engine/state-service.js";
import { ConfigService } from "../engine/config-service.js";
import {
  AdapterService,
  BlacklistService,
  DbService,
  ScreenerService,
  MemoryService,
  RevenueConfigService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  GeckoTerminalService,
  DlmmProMarketService,
  OrcaMarketService,
  RaydiumMarketService,
  AlertService,
  type AdapterApi,
  type DbApi,
  type DlmmProMarketApi,
  type MemoryApi,
  type MeteoraDatapiApi,
  type MeteoraPoolStats,
  type OrcaMarketApi,
  type RaydiumMarketApi,
  type ScreenerApi,
} from "../engine/services.js";

// ─── Pool & Bin ──────────────────────────────────────────────────────────────

/**
 * Snapshot + remove every inherited `SYSTEMONE_*` operator setting, returning
 * a restore function. Tests that don't exercise a limit must not inherit one
 * (e.g. SYSTEMONE_MAX_QUESTIONS_PER_CALL=1 fails a healthy adapter fixture).
 */
export function isolateSystemOneEnv(): () => void {
  const saved = new Map<string, string>();
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith("SYSTEMONE_")) continue;
    const value = process.env[key];
    if (value !== undefined) saved.set(key, value);
    delete process.env[key];
  }
  return () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("SYSTEMONE_")) delete process.env[key];
    }
    for (const [key, value] of saved) process.env[key] = value;
  };
}

export function makePool(overrides: Partial<PoolState> = {}): PoolState {
  return {
    address: "TestPool111111111111111111111111111111111111",
    tokenX: "So11111111111111111111111111111111111111112",
    tokenY: "FakeToken1111111111111111111111111111111111",
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 60,
    activeBinId: 5000,
    binStep: 10,
    currentPrice: 150,
    timestamp: Date.now(),
    ...overrides,
  };
}

export function makeBinArray(activeBinId = 5000, halfWidth = 20): BinArray {
  const bins = Array.from({ length: halfWidth * 2 }, (_, i) => ({
    binId: activeBinId - halfWidth + i,
    price: 150 + (i - halfWidth) * 0.1,
    reserveX: BigInt(1_000_000),
    reserveY: BigInt(1_000_000),
    liquiditySupply: BigInt(1_000_000_000),
  }));
  return {
    lowerBinId: activeBinId - halfWidth,
    upperBinId: activeBinId + halfWidth - 1,
    bins,
    activeBinId,
  };
}

// ─── Decision ────────────────────────────────────────────────────────────────

export function makeDecision(overrides: Partial<AgentDecision> = {}): AgentDecision {
  return {
    action: "HOLD",
    poolAddress: "TestPool111111111111111111111111111111111111",
    confidence: 0.75,
    reasoning: "Test decision",
    ...overrides,
  };
}

// ─── Position (DB record) ────────────────────────────────────────────────────

// Per-field defaulting split out of makePosition to stay under the complexity cap;
// each helper returns a partial of the same defaulted values makePosition always produced.
function positionCapitalDefaults(
  depositedUsd: number | undefined,
  currentValueUsd: number | undefined,
  highestValueUsd: number | null | undefined,
  trailingStopThreshold: number | null | undefined,
) {
  return {
    depositedUsd: depositedUsd ?? 1000,
    currentValueUsd: currentValueUsd ?? 1000,
    highestValueUsd: highestValueUsd ?? null,
    trailingStopThreshold: trailingStopThreshold ?? null,
  };
}

function positionTimingDefaults(
  timestamp: number | undefined,
  lastFeeClaimAt: number | undefined,
  lastRebalanceAt: number | undefined,
  paperExitedAt: number | null | undefined,
) {
  return {
    timestamp: timestamp ?? Date.now(),
    lastFeeClaimAt: lastFeeClaimAt ?? Date.now(),
    lastRebalanceAt: lastRebalanceAt ?? 0,
    paperExitedAt: paperExitedAt ?? null,
  };
}

function positionEntryDefaults(
  entrySignalTimestamp: number | null | undefined,
  entrySignalSnapshotId: number | null | undefined,
  entryPriceUsd: number | null | undefined,
  entryAmountXUsd: number | null | undefined,
  entryAmountYUsd: number | null | undefined,
  cumulativeFeesClaimedUsd: number | undefined,
  cumulativeRewardsClaimedUsd: number | undefined,
) {
  return {
    entrySignalTimestamp: entrySignalTimestamp ?? null,
    entrySignalSnapshotId: entrySignalSnapshotId ?? null,
    entryPriceUsd: entryPriceUsd ?? null,
    entryAmountXUsd: entryAmountXUsd ?? null,
    entryAmountYUsd: entryAmountYUsd ?? null,
    cumulativeFeesClaimedUsd: cumulativeFeesClaimedUsd ?? 0,
    cumulativeRewardsClaimedUsd: cumulativeRewardsClaimedUsd ?? 0,
  };
}

function positionValueDefaults(overrides: Partial<PositionRecord>) {
  return {
    ...positionCapitalDefaults(
      overrides.depositedUsd,
      overrides.currentValueUsd,
      overrides.highestValueUsd,
      overrides.trailingStopThreshold,
    ),
    ...positionTimingDefaults(
      overrides.timestamp,
      overrides.lastFeeClaimAt,
      overrides.lastRebalanceAt,
      overrides.paperExitedAt,
    ),
    ...positionEntryDefaults(
      overrides.entrySignalTimestamp,
      overrides.entrySignalSnapshotId,
      overrides.entryPriceUsd,
      overrides.entryAmountXUsd,
      overrides.entryAmountYUsd,
      overrides.cumulativeFeesClaimedUsd,
      overrides.cumulativeRewardsClaimedUsd,
    ),
  };
}

function positionExitDefaults(overrides: Partial<PositionRecord>) {
  return {
    closedAt: overrides.closedAt ?? null,
    realizedPnlUsd: overrides.realizedPnlUsd ?? null,
    positionMode: overrides.positionMode ?? null,
    tpLadderJson: overrides.tpLadderJson ?? null,
    invalidationStopPrice: overrides.invalidationStopPrice ?? null,
    launchRunner: overrides.launchRunner ?? null,
    launchRunnerSteps: overrides.launchRunnerSteps ?? null,
    launchRunnerAnchorPrice: overrides.launchRunnerAnchorPrice ?? null,
    // Synthetic positions model a MEASURED entry overhead (a funded live
    // entry always pays rent + tx fee, so a positive value is the honest
    // fixture; a stored 0 now reads as legacy-unmeasured — see
    // hasMeasuredEntryOverhead). Leaving this undefined would mean
    // "unmeasured", and the ledger records such a close as n/a — pass null
    // explicitly to exercise that path.
    entryOverheadUsd: overrides.entryOverheadUsd === undefined ? 2.96 : overrides.entryOverheadUsd,
    ...positionSettlementDefaults(overrides),
  };
}

function positionSettlementDefaults(overrides: Partial<PositionRecord>) {
  return {
    settlementCloseSolProceedsUsd:
      overrides.settlementCloseSolProceedsUsd === undefined
        ? 0
        : overrides.settlementCloseSolProceedsUsd,
    // Absent (null), NOT 0: a present direct-leg total would shadow the
    // legacy close-SOL component in settlement composition.
    settlementDirectLegProceedsUsd:
      overrides.settlementDirectLegProceedsUsd === undefined
        ? null
        : overrides.settlementDirectLegProceedsUsd,
    entrySolPriceUsd: overrides.entrySolPriceUsd ?? null,
    entryMcapUsd: overrides.entryMcapUsd ?? null,
    realizedPnlSol: overrides.realizedPnlSol ?? null,
    cumulativeFeesClaimedSol: overrides.cumulativeFeesClaimedSol ?? null,
    cumulativeRewardsClaimedSol: overrides.cumulativeRewardsClaimedSol ?? null,
  };
}

function positionIdentityDefaults(overrides: Partial<PositionRecord>) {
  return {
    tokenXSymbol: overrides.tokenXSymbol ?? "SOL",
    tokenYSymbol: overrides.tokenYSymbol ?? "USDC",
    activeBinId: overrides.activeBinId ?? 5000,
    lowerBinId: overrides.lowerBinId ?? 4980,
    upperBinId: overrides.upperBinId ?? 5020,
    outOfRangeSince: overrides.outOfRangeSince ?? null,
    oorCycleCount: overrides.oorCycleCount ?? 0,
  };
}

export function makePosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  const poolAddress = overrides.poolAddress ?? "Pool111111111111111111111111111111111111111";
  const positionPubKey = overrides.positionPubKey ?? null;
  return {
    positionId: overrides.positionId ?? positionPubKey ?? `paper-${poolAddress}`,
    poolAddress,
    positionPubKey,
    ...positionValueDefaults(overrides),
    ...positionIdentityDefaults(overrides),
    ...positionExitDefaults(overrides),
  };
}

// ─── AppConfig defaults ─────────────────────────────────────────────────────

/** Harvest-gate economics the program resolves from AppConfig; required on
 *  LiveExecDeps so a test can never rely on a module-level default. */
export const TEST_HARVEST_GATE = {
  harvestMinNetUsd: 0.02,
  harvestMaxCostPct: 0.15,
  harvestTxCostUsdEst: 0.001,
} as const;

/** Explicit cost-free pin for suites that assert attribution/plumbing rather
 *  than close economics: the tx cost is zero ON PURPOSE here, so a realized
 *  figure in those tests stays gross. Suites that DO model a close use
 *  TEST_HARVEST_GATE (production-like 0.001) or their own knobs. */
export const TEST_ZERO_HARVEST_GATE = {
  ...TEST_HARVEST_GATE,
  harvestTxCostUsdEst: 0,
} as const;

export function defaultAppConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    walletPrivateKey: "",
    heliusApiKey: "",
    heliusDasDisabled: false,
    solanaRpcUrl: "",
    solanaRpcFallbackUrl: "",
    paperTrading: true,
    autonomousTokenMode: "off",
    candidateMinHealthyScans: 6,
    candidateMinObservationMs: 3_600_000,
    candidateScanLimit: 20,
    candidateMinPoolAgeMs: 86_400_000,
    maxMarketDataAgeMs: 300_000,
    maxSwapSlippageBps: 50,
    maxSwapPriceImpactBps: 100,
    settlementMaxImpactPct: 5,
    exitSettlementMaxImpactBps: 100,
    settlementDustUsd: 0.1,
    settlementMaxPendingMs: 3_600_000,
    maxDailyDrawdownPct: 5,
    // Pinned false (production loadConfig default is true, telemetry-only)
    // so existing program suites never spend a SOL price read; SOL-equity
    // feature tests opt in explicitly.
    solDailyDrawdownTelemetryEnabled: false,
    solDailyDrawdownEnabled: false,
    maxSolDailyDrawdownPct: 0,
    maxConsecutiveExecutionFailures: 3,
    agentInstanceId: "primary",
    scanIntervalMs: 600_000,
    minPoolTvlUsd: 50_000,
    minFeeIlRatio: 1.2,
    minFeeToLvrRatio: 0,
    tvlDropExitPct: 0.3,
    volumeAuthThreshold: 0.7,
    entryVolumeAuthMin: 0.85,
    entryMax1hPumpPct: 0,
    minRebalanceIntervalMs: 86_400_000,
    minRebalanceNetBenefitUsd: 10,
    minRebalanceNetBenefitPct: 0,
    confidenceThreshold: 0.65,
    paperPortfolioUsd: 10_000,
    minBinUtilization: 0.3,
    maxRebalanceRangeBins: 50,
    watchlistPools: [],
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
    trailingTpActivationPct: 0,
    trailingTpDropPct: 0,
    thesisBreakMcapDropPct: 0,
    thesisBreakMinHoldMin: 5,
    trailingStopConfirmCycles: 2,
    oorGracePeriodCycles: 3,
    feeClaimIntervalMs: 86_400_000,
    rpcMinIntervalMs: 50,
    churnMaxEntriesPerPoolPerDay: 0,
    churnWinMaxEntriesPerPoolPerDay: 0,
    marketStagePostureEnabled: false,
    earlyToken8GateEnabled: false,
    waveRidingExitEnabled: false,
    feeCaptureHarvestCostUsd: 0.01,
    feeCaptureConversionCostPct: 0.05,
    rugExitLossPct: 0.5,
    rugTokenBlockMs: 604_800_000,
    // Pinned OFF (production default false) so existing program suites keep
    // byte-identical ENTER admission; dev-blocklist tests opt in explicitly.
    devBlocklistAutoLearnEnabled: false,
    devBlocklistTtlMs: 604_800_000,
    devBlocklistAllowlist: new Set<string>(),
    tokenFailureBlockMs: 3_600_000,
    runnerSwapCostPct: 0.005,
    harvestTxCostUsdEst: 0.001,
    harvestMinNetUsd: 0.02,
    harvestMaxCostPct: 0.15,
    entrySizeFloorUsd: 10,
    minReentryCooldownMs: 0,
    winReentryCooldownMs: 300_000,
    winReentryMinNetUsd: 0.05,
    takeProfitMinNetUsd: 0.05,
    exitLossCapOrderGuardEnabled: true,
    fallenAngelMinTvlUsd: 0,
    enablePoolDiscovery: false,
    discoveryMinTvlUsd: 100_000,
    discoveryMinFeeRatio: 1.5,
    marketScanEnabled: false,
    marketScanExcludeStablePairs: false,
    marketScanRefreshIntervalMs: 1_800_000,
    marketScanUniversePages: 3,
    marketScanMinTvlUsd: 250_000,
    marketScanMinFeeApr: 25,
    marketScanMinTurnover: 0.02,
    marketScanMaxTurnover: 50,
    marketScanMinPoolAgeHours: 24,
    marketScanMaxPoolsPerPair: 2,
    marketScanMajorMinFeeApr: 200,
    marketScanTopK: 30,
    marketScanMaxPools: 60,
    marketScanMinHolders: 1000,
    marketScanMinBinStep: 2,
    marketScanMaxBinStep: 200,
    minYieldExitAgeMs: 43_200_000,
    feeDecayExitEnabled: false,
    feeDecayExitPct: 0.25,
    feeDecayExitMinAgeMs: 900_000,
    maxPositionAgeMs: 604_800_000,
    feeStarvationAgeMs: 259_200_000,
    feeStarvationMinFeesUsd: 1,
    maxPositionLossPct: 0.35,
    singleSidedMaxPositionLossPct: 0,
    // Pinned false (production default false): the opt-in OOR-above
    // single-sided-Y profit lock never fires in existing program suites.
    singleSidedOorAboveExitEnabled: false,
    // Pinned 0 (production default 0): fee-included net-PnL floor for the
    // discretionary [oor-above-profit-lock] exit stays inert by default.
    singleSidedOorAboveMinNetUsd: 0,
    // Pinned 1 (production default 1) = exit on the first breach poll, so
    // existing watchdog suites stay byte-identical; confirmation tests opt in.
    positionLossCapConfirmPolls: 1,
    positionRiskPollMs: 30_000,
    // Pinned 0 (production default 2) so existing program suites keep their
    // pre-tremor-exit decisions byte-identical; tremor tests opt in explicitly.
    tremorExitMinDrops: 0,
    tremorExitDropPct: 0.05,
    tremorExitBouncePct: 0.025,
    // Pinned 0 (production defaults 300_000 / 1_800_000) so the existing
    // program suites — which run live-identity positions against mocked
    // null marks — stay byte-identical; stale-read tests opt in explicitly.
    positionStaleReadMs: 0,
    positionStaleExitMs: 0,
    deployerBlacklistPath: "",
    tokenBlacklistPath: "",
    sqliteDbPath: "",
    enableSnapshotCapture: false,
    autoUpdate: true,
    updateCheckIntervalMs: 21_600_000,
    updateChannel: "stable",
    updateGithubRepo: "",
    forceUpdateEnabled: false,
    forceUpdateAfterDays: 14,
    // Pinned false (production loadConfig default is true) so existing program
    // suites never attempt a version-policy fetch; version-gate tests opt in.
    versionPolicyEnabled: false,
    versionPolicyUrl: "",
    versionPolicyCacheMaxAgeMs: 259_200_000,
    versionPolicyOverride: false,
    versionPolicyRequireSignature: true,
    githubToken: "",
    feedbackOptOut: false,
    paperModeExitLive: false,
    meteoraPoolsUrl:
      "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=tvl:desc",
    meteoraDatapiBaseUrl: "https://dlmm.datapi.meteora.ag",
    stablecoinMints: new Set<string>(),
    // Pinned empty (production default is the SOL/USDC/USDT/PYUSD/EURC
    // allowlist) so the existing fixtures with synthetic quote mints keep
    // their admission behavior; quote-allowlist tests opt in explicitly.
    allowedQuoteMints: new Set<string>(),
    netEvEntryGateEnabled: false,
    netEvMinUsd: 0.05,
    netEvMinFeeToCostRatio: 1.5,
    netEvHoldHours: 4,
    // No curated tokenized-equity mints and the stock-lookalike screen off:
    // the default admission chain is unchanged; screening tests opt in.
    rwaMints: new Set<string>(),
    blockStockLookalikes: false,
    depegAbsoluteUsd: 0.02,
    depegRelativePct: 0.02,
    liquidityDrainPct: 0.5,
    liquidityDrainLookbackSnapshots: 2,
    freezeSmartScreening: false,
    // Pinned false (production default is true) to keep existing engine tests byte-identical.
    ilProtectionEnabled: false,
    ilDominanceExitFactor: 2,
    ilDominanceMinUsd: 5,
    // Pinned false (production default true) so the exit-impact probe never
    // spends a Jupiter quote in the existing program suites; feature tests
    // enable it explicitly.
    exitImpactEnabled: false,
    exitImpactNormalLaneEnabled: false,
    exitImpactMaxPct: 0.05,
    dustExitUsd: 5,
    // Hot-window single-sided SOL bid: pinned OFF (production default false) so
    // existing program suites keep the lane's symmetric two-sided entry;
    // feature tests opt in explicitly.
    hotWindowSingleSidedSolEnabled: false,
    hotWindowSolBidDepthPct: 0.35,
    hotWindowSolBidTopOffsetPct: 0,
    hotWindowSolBidRunawayPct: 0,
    hotWindowSolBidExitOnBelowRange: true,
    hotWindowMinBaseFeePct: 0,
    // Pinned false (production default is true) so the token-risk overlay never
    // fires for the existing ~80 test files; feature tests enable it explicitly.
    jupiterTokenRiskEnabled: false,
    jupiterTokenRiskCacheTtlMin: 30,
    jupiterSwapV2Mode: "off",
    jupiterSwapV2BaseUrl: "https://api.jup.ag/swap/v2",
    jupiterSwapV2MaxPriorityFeeLamports: 500_000,
    // Pinned false (production default true) so the gecko secondary stats source
    // never touches the network for the existing program tests; stats-pipeline
    // tests opt in explicitly.
    geckoTerminalEnabled: false,
    // Pinned false (production default true) for the same reason as gecko — the
    // DexScreener secondary source must never touch the network in existing
    // program tests; stats-pipeline tests opt in explicitly.
    dexscreenerEnabled: false,
    // Pinned false (production default true) so adapter tests never touch the
    // keyless DefiLlama price API unless a test explicitly opts in.
    defillamaEnabled: false,
    rebalanceGasCostSol: 0.01,
    solPriceUsd: 150,
    gasAwareMinDaysOfFeesPaidAhead: 3,
    volatilityLookbackSnapshots: 12,
    volatilityWideHalfWidthBins: 50,
    entryRangeHalfWidthBins: 0,
    volatilityAdaptiveRanges: false,
    minRangeHalfWidthPct: 0,
    autoCompoundFees: false,
    minCompoundFeesUsd: 0.5,
    compoundGasBufferUsd: 0.05,
    oorRecoveryLookbackCycles: 10,
    oorRecoveryHoldThreshold: 0.6,
    oorRecoveryForceRebalanceThreshold: 0.2,
    maxPerPoolAllocationPct: 0.4,
    maxOpenPositions: 3,
    maxPositionsPerPool: 2,
    maxEntrySizeUsd: 500,
    entrySizingMode: "wallet-fraction",
    entrySizeWalletFraction: 0.5,
    entrySizeTvlFraction: 0.005,
    normalLaneRotationEnabled: false,
    normalLaneRotationAprMult: 3,
    // Pinned OFF / production defaults: the below-spot BidAsk lane must not
    // change any existing program suite unless a test opts in explicitly.
    normalEntryBelowSpotBidaskEnabled: false,
    normalBidaskTopOffsetPct: 0.08,
    normalBidaskMinBandBins: 60,
    normalBidaskMaxHoldHours: 0,
    normalBidaskRunawayPct: 0,
    expectedProfitColdStartInRangePct: 0.65,
    // Pinned 0 (production default 0) = payoff-ratio gate inert; the gate's
    // asymmetric-ratio tests opt in explicitly.
    expectedProfitMinRiskRewardRatio: 0,
    paperValidationMinDays: 7,
    paperValidationEnforce: false,
    agentHttpPort: 18_790,
    agentProposalMode: "autonomous",
    agentProposalMaxQueueSize: 50,
    agentProposalStaleMs: 1_800_000,
    agentProposalMaxPositionSizePct: 0.4,
    agentProposalMinConfidence: 0.65,
    oorCooldownMs: 4 * 60 * 60 * 1000,
    repeatOorCooldownMs: 12 * 60 * 60 * 1000,
    maxOorCooldownExits: 3,
    feeDensityCooldowns: true,
    feeDensityCooldownMinMs: 60 * 60 * 1000,
    feeDensityHighPct: 0.005,
    feeDensityLowPct: 0.0005,
    evolutionInterval: 5,
    evolutionMaxChangePct: 0.2,
    signalWeightWindowDays: 60,
    signalWeightMinOutcomes: 10,
    signalWeightBoostFactor: 1.05,
    signalWeightDecayFactor: 0.95,
    signalWeightFloor: 0.3,
    signalWeightCeiling: 2.5,
    weightedEntryScoreThreshold: 1.8,
    autoSwapEntry: false,
    entryStrategyType: "spot",
    farmRewardsEnabled: true,
    snapshotRetentionDays: 14,
    alertsEnabled: true,
    alertCooldownMinutes: 120,
    alertFeeMilestoneUsd: 10,
    alertMinSeverity: "info",
    telegramBotToken: "",
    telegramChatId: "",
    alertDiscordWebhookUrl: "",
    alertSlackWebhookUrl: "",
    alertWebhookUrl: "",
    alertWebhookToken: "",
    // Pinned 0 (production default 0) so the live DLMM Pro capital-efficiency
    // knobs stay inert for every existing program suite.
    dlmmProLiveAboveRangeGraceMs: 0,
    dlmmProLiveMaxHoldHours: 0,
    dlmmProLiveMaxTvlUsd: 0,
    dlmmProLiveMinBaseFeePct: 0,
    dlmmProLiveOverheadPaybackMult: 0,
    dlmmProLiveRangeHalfWidthPct: 0,
    // Pinned 0 (production default 0) so the DLMM Pro paper loss cooldown and
    // trailing take-profit stay inert for every existing program suite.
    dlmmProPaperLossCooldownMs: 0,
    dlmmProPaperTrailingTpActivationPct: 0,
    dlmmProPaperTrailingTpDropPct: 0,
    // Pinned 0 (production default 0) so the Raydium/Orca paper loss cooldown
    // and trailing take-profit stay inert for every existing program suite.
    raydiumPaperLossCooldownMs: 0,
    raydiumPaperTrailingTpActivationPct: 0,
    raydiumPaperTrailingTpDropPct: 0,
    orcaPaperLossCooldownMs: 0,
    orcaPaperTrailingTpActivationPct: 0,
    orcaPaperTrailingTpDropPct: 0,
    ...overrides,
  };
}

// ─── Effect runners ──────────────────────────────────────────────────────────

export function run<T, E, R>(
  effect: Effect.Effect<T, E, R>,
  layer: Layer.Layer<R, never, never>,
): T {
  return Effect.runSync(Effect.provide(effect, layer));
}

export async function runAsync<T, E>(effect: Effect.Effect<T, E, never>): Promise<T> {
  return Effect.runPromise(effect);
}

// ─── Program-loop test driver ────────────────────────────────────────────────

export interface RunProgramCycleOptions {
  /** Fallback budget when the cycle-complete signal never arrives (old fixed sleep). */
  readonly fallbackMs?: number;
  /** Number of completed scan cycles to wait for (default 1). */
  readonly cycles?: number;
  /** Grace period after the final cycle signal so fire-and-forget work settles. */
  readonly settleMs?: number;
  /** Optional stop predicate evaluated at each cycle-complete boundary. */
  readonly until?: () => boolean;
  /** Fail the effect on fallback timeout instead of returning as if a cycle completed. */
  readonly requireCycleComplete?: boolean;
}

/**
 * True when a console call emitted the logger's "Scan cycle complete" line.
 * The logger prefixes its echo with a timestamp, level tag and component, so
 * the marker is a suffix of the first argument rather than the whole of it.
 */
export function isScanCycleCompleteLine(args: ReadonlyArray<unknown>): boolean {
  const [line] = args;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a console call's first argument is the formatted line string; anything else is not this marker.
  return typeof line === "string" && line.endsWith("Scan cycle complete");
}

const DEFAULT_PROGRAM_CYCLE_FALLBACK_MS = 10_000;
// A caller's short sleep budget is a floor for the wait-for-signal fallback, not
// a hard cap: under coverage/parallel load a real cycle can take several
// seconds, and returning on an early fallback hands the test a partial cycle.
const MIN_PROGRAM_CYCLE_FALLBACK_MS = 10_000;

/**
 * Run the scan `program` until it finishes the requested number of scan
 * cycles (observed through its "Scan cycle complete" log line), then interrupt
 * the never-ending scheduler fiber. Falls back to the caller's original sleep
 * budget if the signal never arrives, so slow CI keeps the old headroom.
 */
export function runProgramCycle<R, E>(
  programEffect: Effect.Effect<void, E, R>,
  options: RunProgramCycleOptions = {},
): Effect.Effect<void, E, R> {
  const fallbackMs = Math.max(
    options.fallbackMs ?? DEFAULT_PROGRAM_CYCLE_FALLBACK_MS,
    MIN_PROGRAM_CYCLE_FALLBACK_MS,
  );
  const targetCycles = options.cycles ?? 1;
  const settleMs = options.settleMs ?? 25;

  return Effect.suspend(() => {
    const originalInfo = console.info;
    let cycleCount = 0;
    let timedOut = false;
    let resolveSignal: (() => void) | null = null;
    const signal = new Promise<void>((resolve) => {
      resolveSignal = resolve;
    });
    const wrappedInfo = (...args: Parameters<typeof console.info>) => {
      if (isScanCycleCompleteLine(args)) {
        cycleCount += 1;
        const done = options.until ? options.until() : cycleCount >= targetCycles;
        if (done) resolveSignal?.();
      }
      return originalInfo.apply(console, args);
    };
    console.info = wrappedInfo;

    const restoreConsole = Effect.sync(() => {
      if (console.info === wrappedInfo) console.info = originalInfo;
    });
    const fallback = Effect.sleep(fallbackMs).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          timedOut = true;
        }),
      ),
    );

    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(programEffect);
      yield* Effect.raceFirst(
        Fiber.join(fiber),
        Effect.raceFirst(
          Effect.promise(() => signal),
          fallback,
        ),
      ).pipe(Effect.ensuring(Fiber.interrupt(fiber)));
      if (timedOut && options.requireCycleComplete === true) {
        return yield* Effect.die(
          new Error(
            `runProgramCycle timed out after ${fallbackMs}ms before observing ${targetCycles} scan cycle(s) complete`,
          ),
        );
      }
      if (!timedOut && settleMs > 0) yield* Effect.sleep(settleMs);
    }).pipe(Effect.ensuring(restoreConsole));
  });
}

// ─── Fetch mock ──────────────────────────────────────────────────────────────

// A callable accepted by `mockFetch`. `never[]` rest keeps the parameter
// contract open to any fetch-shaped implementation the tests inject while
// remaining a concrete (non-`unknown`) function type.
type FetchMockImpl = (...args: never[]) => Promise<Response>;

export function mockFetch(impl: FetchMockImpl): () => void {
  const original = globalThis.fetch;
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  globalThis.fetch = vi.fn(impl as typeof fetch) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

// A single-assertion escape hatch for tests that inject a `vi.fn()` mock into
// `globalThis.fetch` directly. `typeof fetch` cannot be produced from a mock
// with one cast, and chained assertions are forbidden, so the widening happens
// against the untyped function parameter instead of an expression chain.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- widening boundary for mocks: the parameter deliberately accepts anything a `vi.fn()` mock produces, and the single SAFETY assertion below restates it as the fetch contract.
export function asFetch(mock: unknown): typeof fetch {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return mock as typeof fetch;
}

// Single-assertion boundary cast for test fixtures that must surface a value
// under a specific owner type. Mirrors `asFetch`: the widening lives on the
// untyped parameter instead of an expression chain, which keeps the cast a
// single assertion at the fixture boundary.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- widening boundary for fixtures: the parameter deliberately accepts any value a test surfaces, and the single SAFETY assertion below restates it as the requested owner type.
export function asOwner<T>(value: unknown): T {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return value as T;
}

// ─── Shared test factories (imported by decision-loop + harvest-gate) ──────

// ─── Wave 2: phantom EXITs, portfolio math, HOLD spam, snapshot retention ────

type MintAuthorities = { mintAuthority: string | null; freezeAuthority: string | null };
const NO_AUTHORITIES: MintAuthorities = { mintAuthority: null, freezeAuthority: null };

export function makeDatapiStats(overrides: Partial<MeteoraPoolStats> = {}): MeteoraPoolStats {
  return {
    address: "unset",
    name: "TEST",
    tvlUsd: 200_000,
    volume24hUsd: 200_000,
    // Strong default fixture: under the capped-concentration share the
    // normal-lane [expected-profit] gate needs meaningful fee production to
    // clear a round trip; tests that assert low-fee rejection override this.
    fees24hUsd: 2_000,
    apr: 20,
    apy: 20,
    currentPrice: 150,
    feeTvlRatio24h: null,
    feeTvlRatio12h: null,
    feeTvlRatio4h: null,
    feeTvlRatio2h: null,
    feeTvlRatio1h: null,
    feeTvlRatio30m: null,
    dynamicFeePct: null,
    baseFeePct: null,
    hasFarm: null,
    farmApr: null,
    farmApy: null,
    // AX-V: safety screening fails closed on missing/invalid blacklist flags,
    // so the realistic default is an explicit false (the Data API always
    // sends a boolean); tests for the fail-closed path override with null.
    isBlacklisted: false,
    tokenXFreezeAuthorityDisabled: null,
    tokenYFreezeAuthorityDisabled: null,
    tokenXVerified: null,
    tokenYVerified: null,
    tokenXSymbol: null,
    tokenYSymbol: null,
    ...overrides,
    tokenXMint: overrides.tokenXMint ?? null,
    tokenYMint: overrides.tokenYMint ?? null,
    tokenXDecimals: overrides.tokenXDecimals ?? null,
    tokenYDecimals: overrides.tokenYDecimals ?? null,
    tokenXPriceUsd: overrides.tokenXPriceUsd ?? null,
    tokenYPriceUsd: overrides.tokenYPriceUsd ?? null,
  };
}

export function makeAdapter(
  pools: Record<string, ReturnType<typeof makePool>>,
  overrides: Partial<AdapterApi> = {},
): AdapterApi {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return {
    hasWallet: () => false,
    getWalletAddress: () => null,
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getNativeSolBalance: () => Effect.succeed(0n),
    getPoolState: (addr: string) => {
      const pool = pools[addr];
      return pool ? Effect.succeed(pool) : Effect.fail(new Error(`unknown pool ${addr}`));
    },
    getBinArray: () => Effect.succeed(makeBinArray()),
    getPositions: () => Effect.succeed([]),
    getAllWalletPositions: () => Effect.succeed([]),
    simulateRebalance: () =>
      Effect.succeed({
        estimatedFeesUsd: 0,
        estimatedCostUsd: 0,
        netBenefitUsd: 0,
        source: "pool-heuristic" as const,
      }),
    enterPosition: (
      _poolAddress: string,
      _lowerBinId: number,
      _upperBinId: number,
      positionSizeUsd: number,
    ) =>
      Effect.succeed({
        positionPubKey: "mock-pos",
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: positionSizeUsd / 2,
        amountYUsd: positionSizeUsd / 2,
        // A MEASURED entry overhead (rent + fee). `null` would mean
        // "unmeasured" and the ledger now records such a close as n/a; a
        // stored 0 reads legacy-unmeasured under hasMeasuredEntryOverhead.
        entryOverheadUsd: 2.96,
      }),
    exitPosition: () => Effect.succeed({ txSignature: "mock-tx" }),
    rebalancePosition: () =>
      Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
    claimFees: () =>
      Effect.succeed({
        txSignature: "mock-tx",
        feeX: 0,
        feeY: 0,
        platformFeeX: 0,
        platformFeeY: 0,
        netFeeX: 0,
        netFeeY: 0,
      }),
    claimRewards: () =>
      Effect.succeed({
        skipped: true,
        skipReason: "no pending rewards",
        txSignatures: [],
        rewards: [],
      }),
    discoverPools: () => Effect.succeed([]),
    reportFeeCollection: () => Effect.void,
    swapUSDCForSOL: () => Effect.void,
    getTokenBalance: () => Effect.succeed(0n),
    getTokenPrices: () => Effect.succeed({}),
    getTokenDecimals: () => Effect.succeed(9),
    quoteSwapUSDCForToken: () => Effect.succeed({}),
    swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    getMintAuthorities: () => Effect.succeed(NO_AUTHORITIES),
    ...overrides,
  } as AdapterApi;
}

// ─── Db & Memory factories ───────────────────────────────────────────────────────────────────

// Every default DbApi method is a fail-on-use stub (valid for any
// Effect.Effect<T, Error> return). Tests override only the methods they touch.
function unmocked(method: string): Effect.Effect<never, Error> {
  return Effect.fail(new Error(`makeDb: ${method} called without override`));
}

export function makeDb(overrides: Partial<DbApi> = {}): DbApi {
  const base: DbApi = {
    db: {},
    savePosition: () => unmocked("savePosition"),
    getPosition: () => unmocked("getPosition"),
    getAllPositions: () => unmocked("getAllPositions"),
    getPaperExitedPositions: () => unmocked("getPaperExitedPositions"),
    deletePosition: () => unmocked("deletePosition"),
    markPaperExited: () => unmocked("markPaperExited"),
    closePosition: () => unmocked("closePosition"),
    markClosePendingVerification: () => Effect.void,
    clearClosePendingVerification: () => Effect.void,
    getPendingCloseVerificationPositions: () => Effect.succeed([]),
    finalizeSettlementGroup: () => unmocked("finalizeSettlementGroup"),
    getClosedPositions: () => unmocked("getClosedPositions"),
    getRecentClosedRealizations: () => unmocked("getRecentClosedRealizations"),
    getDailyRealizedPnlSum: () => unmocked("getDailyRealizedPnlSum"),
    getDailyRealizedPnlSumSol: () => unmocked("getDailyRealizedPnlSumSol"),
    getHotWindowRealizedSumSince: () => unmocked("getHotWindowRealizedSumSince"),
    getLatestHotWindowLossCloseAt: () => unmocked("getLatestHotWindowLossCloseAt"),
    getLatestPoolLosingClose: () => unmocked("getLatestPoolLosingClose"),
    countPoolClosedEntriesOpenedOnDay: () => unmocked("countPoolClosedEntriesOpenedOnDay"),
    getPaperClosedRealizedSum: () => unmocked("getPaperClosedRealizedSum"),
    getLightSnapshots: () => unmocked("getLightSnapshots"),
    existsSnapshotInBinRange: () => unmocked("existsSnapshotInBinRange"),
    getPositionEventsByPosition: () => unmocked("getPositionEventsByPosition"),
    updatePositionCycleState: () => unmocked("updatePositionCycleState"),
    hasRecentPoolWarning: () => unmocked("hasRecentPoolWarning"),
    savePositionEvent: () => unmocked("savePositionEvent"),
    getPositionEvents: () => unmocked("getPositionEvents"),
    getLatestSnapshotPrice: () => unmocked("getLatestSnapshotPrice"),
    updatePositionValue: () => unmocked("updatePositionValue"),
    saveAudit: () => unmocked("saveAudit"),
    getRecentAudit: () => unmocked("getRecentAudit"),
    cacheBlacklist: () => unmocked("cacheBlacklist"),
    isBlacklisted: () => unmocked("isBlacklisted"),
    insertMemory: () => unmocked("insertMemory"),
    queryMemory: () => unmocked("queryMemory"),
    pruneMemory: () => unmocked("pruneMemory"),
    saveSnapshot: () => unmocked("saveSnapshot"),
    getSnapshots: () => unmocked("getSnapshots"),
    getSnapshotPools: () => unmocked("getSnapshotPools"),
    getSnapshotCount: () => unmocked("getSnapshotCount"),
    saveRaydiumSnapshot: () => unmocked("saveRaydiumSnapshot"),
    getLatestRaydiumSnapshots: () => unmocked("getLatestRaydiumSnapshots"),
    saveRaydiumPaperPosition: () => unmocked("saveRaydiumPaperPosition"),
    saveRaydiumPaperPositionIfResetGeneration: () =>
      unmocked("saveRaydiumPaperPositionIfResetGeneration"),
    getRaydiumPaperResetGeneration: () => unmocked("getRaydiumPaperResetGeneration"),
    getRaydiumPaperPositions: () => unmocked("getRaydiumPaperPositions"),
    saveOrcaPaperPosition: () => unmocked("saveOrcaPaperPosition"),
    saveOrcaPaperPositionIfResetGeneration: () =>
      unmocked("saveOrcaPaperPositionIfResetGeneration"),
    getOrcaPaperResetGeneration: () => unmocked("getOrcaPaperResetGeneration"),
    getOrcaPaperPositions: () => unmocked("getOrcaPaperPositions"),
    saveDlmmProPaperPosition: () => unmocked("saveDlmmProPaperPosition"),
    saveDlmmProPaperPositionIfResetGeneration: () =>
      unmocked("saveDlmmProPaperPositionIfResetGeneration"),
    getDlmmProPaperResetGeneration: () => unmocked("getDlmmProPaperResetGeneration"),
    getDlmmProPaperPositions: () => unmocked("getDlmmProPaperPositions"),
    pruneClosedPaperPositions: () => unmocked("pruneClosedPaperPositions"),
    pruneSnapshots: () => unmocked("pruneSnapshots"),
    pruneAudit: () => unmocked("pruneAudit"),
    pruneSignalSnapshots: () => unmocked("pruneSignalSnapshots"),
    runLifecycleMaintenance: () => Effect.void,
    saveFeedback: () => unmocked("saveFeedback"),
    getFeedbackByHash: () => unmocked("getFeedbackByHash"),
    getRecentFeedbackForAgent: () => unmocked("getRecentFeedbackForAgent"),
    getLastFeedbackForAgent: () => unmocked("getLastFeedbackForAgent"),
    listFeedbackForAgent: () => unmocked("listFeedbackForAgent"),
    getMetadata: () => unmocked("getMetadata"),
    getMetadataByPrefix: () => unmocked("getMetadataByPrefix"),
    setMetadata: () => unmocked("setMetadata"),
    deleteMetadata: () => unmocked("deleteMetadata"),
    setMetadataBatch: () => unmocked("setMetadataBatch"),
    insertProposal: () => unmocked("insertProposal"),
    listProposals: () => unmocked("listProposals"),
    getProposal: () => unmocked("getProposal"),
    setProposalStatus: () => unmocked("setProposalStatus"),
    claimProposalExecution: () => Effect.succeed(false),
    releaseProposalExecutionClaim: () => Effect.succeed(false),
    approveProposalIfFresh: () => unmocked("approveProposalIfFresh"),
    rejectProposalIfReviewed: () => unmocked("rejectProposalIfReviewed"),
    deleteProposal: () => Effect.void,
    pruneProposals: () => Effect.void,
    saveFeeClaim: () => unmocked("saveFeeClaim"),
    getUnreportedFeeClaims: () => unmocked("getUnreportedFeeClaims"),
    markFeeClaimReported: () => unmocked("markFeeClaimReported"),
    saveSignalSnapshot: () => unmocked("saveSignalSnapshot"),
    getSignalSnapshots: () => unmocked("getSignalSnapshots"),
    recordSignalOutcome: () => unmocked("recordSignalOutcome"),
    getRecentOutcomes: () => unmocked("getRecentOutcomes"),
    getEvolvedThresholds: () => unmocked("getEvolvedThresholds"),
    saveEvolvedThresholds: () => unmocked("saveEvolvedThresholds"),
    getClosedPositionOutcomes: () => unmocked("getClosedPositionOutcomes"),
    getSignalWeights: () => unmocked("getSignalWeights"),
    saveSignalWeights: () => unmocked("saveSignalWeights"),
    getPoolCooldown: () => unmocked("getPoolCooldown"),
    setPoolCooldown: () => unmocked("setPoolCooldown"),
    clearPoolCooldown: () => unmocked("clearPoolCooldown"),
    saveTokenCandidate: () => unmocked("saveTokenCandidate"),
    getTokenCandidate: () => unmocked("getTokenCandidate"),
    listTokenCandidates: () => unmocked("listTokenCandidates"),
    saveExecutionOperation: () => unmocked("saveExecutionOperation"),
    getExecutionOperation: () => unmocked("getExecutionOperation"),
    listExecutionOperations: () => unmocked("listExecutionOperations"),
    // Claim granted by default so legacy settlement-processor tests that never
    // exercised ownership keep their pre-claim behavior; claim-specific tests
    // override with a real DbLive-backed claim.
    claimSettlementJob: () => Effect.succeed(true),
    releaseSettlementJobClaim: () => Effect.void,
    saveSettlementJob: () => unmocked("saveSettlementJob"),
    getSettlementJob: () => unmocked("getSettlementJob"),
    listSettlementJobs: () => unmocked("listSettlementJobs"),
    saveSafetyPause: () => unmocked("saveSafetyPause"),
    getSafetyPause: () => unmocked("getSafetyPause"),
  };
  return { ...base, ...overrides };
}

export function makeMemory(overrides: Partial<MemoryApi> = {}): MemoryApi {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return makeRecordingMemory([] as RecordedMemory[], overrides);
}

export interface RecordedMemory {
  category: string;
  content: string;
  poolAddress?: string | undefined;
}

function makeRecordingMemory(
  record: RecordedMemory[],
  overrides: Partial<MemoryApi> = {},
): MemoryApi {
  return {
    initialize: () => Effect.void,
    upsert: (entry) =>
      Effect.sync(() => {
        record.push({
          category: entry.category,
          content: entry.content,
          poolAddress: entry.poolAddress,
        });
      }),
    getRelevantContext: () => Effect.succeed([]),
    pruneExpired: () => Effect.succeed(0),
    recordOutcome: () => Effect.void,
    ...overrides,
  };
}

export function makeTestLayer(opts: {
  adapter: AdapterApi;
  memoryRecorded?: RecordedMemory[];
  datapi?: MeteoraDatapiApi;
  dlmmPro?: DlmmProMarketApi;
  orca?: OrcaMarketApi;
  raydium?: RaydiumMarketApi;
  /** Optional file-backed DB path (defaults to an in-memory DB). */
  dbPath?: string;
  configOverrides?: Partial<AppConfig>;
  /** Optional custom screener (defaults to an empty pool list). */
  screener?: ScreenerApi;
  /** Optional test hook to wrap the in-memory DbApi (e.g. inject failures). */
  wrapDb?: (base: DbApi) => Partial<DbApi>;
}) {
  const config = defaultAppConfig({
    scanIntervalMs: 3_600_000,
    paperTrading: true,
    agentHttpPort: 0,
    ...opts.configOverrides,
  });
  const baseDbLayer = DbLive(opts.dbPath ?? ":memory:");
  const wrapDb = opts.wrapDb;
  const dbLayer = wrapDb
    ? Layer.provide(
        Layer.effect(
          DbService,
          Effect.gen(function* () {
            const base = yield* DbService;
            return { ...base, ...wrapDb(base) } satisfies DbApi;
          }),
        ),
        baseDbLayer,
      )
    : baseDbLayer;
  return Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(AdapterService, opts.adapter),
    StrategyLive,
    opts.memoryRecorded
      ? Layer.succeed(MemoryService, makeRecordingMemory(opts.memoryRecorded))
      : Layer.provide(MemoryLive, dbLayer),
    RiskLive({
      confidenceThreshold: 0.65,
      maxRebalanceRangeBins: 50,
      stopLossPct: 0.15,
      maxPerPoolAllocationPct: 0.4,
      maxPositionsPerPool: 2,
    }),
    Layer.succeed(BlacklistService, {
      isDeployerBlacklisted: () => false,
      isTokenBlacklisted: () => false,
      checkPool: () => Effect.void,
    }),
    Layer.provide(AuditLive, dbLayer),
    Layer.succeed(ScreenerService, opts.screener ?? { screenPools: () => Effect.succeed([]) }),
    dbLayer,
    Layer.succeed(RevenueConfigService, {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
    }),
    AgentStateMutable().layer,
    Layer.succeed(HttpStatusServerService, { start: () => Effect.void, stop: () => Effect.void }),
    Layer.succeed(EntryPrepService, { prepareEntryTokens: () => Effect.succeed(undefined) }),
    Layer.succeed(MeteoraDatapiService, opts.datapi ?? { getPoolData: () => Effect.succeed(null) }),
    Layer.succeed(GeckoTerminalService, { getPoolStats: () => Effect.succeed(null) }),
    Layer.succeed(
      RaydiumMarketService,
      opts.raydium ?? {
        getPool: () => Effect.succeed(null),
        getTopPools: () => Effect.succeed([]),
      },
    ),
    Layer.succeed(
      OrcaMarketService,
      opts.orca ?? {
        getPool: () => Effect.succeed(null),
        getTopPools: () => Effect.succeed([]),
      },
    ),
    Layer.succeed(
      DlmmProMarketService,
      opts.dlmmPro ?? {
        getPool: () => Effect.succeed(null),
        getTopPools: () => Effect.succeed([]),
      },
    ),
    Layer.succeed(AlertService, {
      sendAlert: () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
}

export type DecisionRow = {
  poolAddress: string;
  action: string;
  reasoning: string;
  executed: boolean;
  riskResult: { approved: boolean; reason: string };
  positionId?: string | null | undefined;
  confidence?: number | undefined;
};
