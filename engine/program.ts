import { Effect, Fiber, Layer } from "effect";
import {
  ConfigService,
  ConfigLive,
  DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS,
  parseRpcPoolUrls,
  type AppConfig,
} from "./config-service.js";
import {
  AdapterLive,
  ATA_RENT_EXEMPT_LAMPORTS,
  atomicToUnits,
  getUnpricedWalletMintCount,
} from "./adapter-service.js";
import { StrategyLive } from "./strategy-service.js";
import {
  buildActiveScanSet,
  expectedPoolsAfterBudgetSkips,
  isKnownFallingKnife,
  shouldSkipNewPoolForCycleBudget,
  snapshotPriceDrift,
  windowPriceChangePct,
} from "./scan-set.js";
// Re-exported so existing importers (bench/metrics-data-path.test.ts) keep
// importing from program.js while the implementation lives in scan-set.js.
export { snapshotPriceDrift } from "./scan-set.js";
import { MemoryLive } from "./memory-service.js";
import {
  RiskLive,
  type PerPoolAllocationResult,
  type RiskConfig,
  evaluateAgentProposal,
  evaluateAgentRebalanceCapitalGates,
  evaluateGasGate,
  evaluateCompoundGate,
  evaluatePerPoolAllocation,
  evaluatePaperValidation,
} from "./risk-service.js";
import {
  computeBinVolatilityStddev,
  isHighVolatility,
  recommendBinRangeForVolatility,
  dipOffsetBinsForPct,
  recommendStrategy,
  resolveRangeHalfWidth,
  estimateRecoveryProbability,
  shouldHoldForRecovery,
  evolveThresholds,
  laneCapAllows,
  laneIdOfMode,
  prospectiveLaneId,
  computeSignalWeights,
  weightedEntryScore,
  driftGateRejected,
  entryConfidenceForMetrics,
  laneConfidenceFromMetrics,
  passesMeasuredCandidateGates,
  clampEvolvedThresholds,
  preFilterFailures,
  DEFAULT_MOMENTUM_REFERENCE_BINS,
  DEFAULT_MOMENTUM_SCORE_WEIGHT,
  DEFAULT_MOMENTUM_CONF_BOOST,
  DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
} from "./strategy-service.js";
import type { EvolvableThresholds, LaneId, LaneOutcomeRecord } from "./strategy-service.js";
import { BlacklistLive } from "./blacklist-service.js";
import { AuditLive } from "./audit-service.js";
import { ScreenerLive, type ScreenerConfig } from "./screener-service.js";
import { DbLive, PRICE_SCALE_MIGRATION_KEY } from "./db-service.js";
import { RevenueConfigServiceLive } from "./revenue-config-service.js";
import {
  AgentStateMutable,
  initialAgentPolicyFromConfig,
  initialSnapshot,
  type PositionSnapshot,
} from "./state-service.js";
import { HttpStatusServerLive } from "./http-status-server.js";
import { EntryPrepLive } from "./entry-prep-service.js";
import { shouldDiscoverPools } from "./pool-policy.js";
import {
  DEFAULT_RUNNER_MIN_DRIFT_BINS,
  DEFAULT_RUNNER_MIN_FEE_APR,
  DEFAULT_ROTATION_APR_MULT,
  MAX_RUNNER_CONFIRM_CYCLES,
  consecutiveAboveFloorObservations,
  isMarketRunnerAprQualified,
  isMarketRunnerPool,
  isRotationArmValid,
  lowestAprHeldPosition,
  runnerDriftGateRejects,
  resolveRotationRunnerSizeUsd,
  runnerObservationMaxGapMs,
  shouldRotate,
} from "./market-runner.js";
import { assessHerding, herdingBlocksEntry, type ReturnSeries } from "./regime-gate.js";
import {
  isProvablyUnfilledSingleSidedY,
  planRunnerChaseUp,
  planRunnerRelistForFacts,
  RUNNER_CHASE_UP_EVERY_BINS,
  type ChaseUpPlan,
} from "./runner-chase-relist.js";
import {
  SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT,
  SOL_BID_RESEARCH_DEFAULT_EXIT_SWAP_COST_PCT,
  resolveSolBidBand,
  solBidFillAnchorKey,
  solBidFillMarkerMatches,
  solBidFillMetadataKey,
  solBidObservationIsFilled,
  solBidPaperCloseCostsUsd,
  solBidResearchActive,
  type SolBidBandOk,
} from "./sol-bid-research.js";
import {
  consultSystemOneJudgments,
  type SystemOneJudgments,
  type SystemOnePoolState,
} from "./systemone-service.js";
import {
  systemOneCacheKey,
  systemOneCachedVerdict,
  systemOneStoreVerdict,
} from "./systemone-gate.js";
import {
  activeShareEstimate,
  compoundAllocationHeadroomUsd,
  effectiveMinRebalanceNetBenefitUsd,
  expectedEnterProfitUsd,
  resolveCompoundTargetUsd,
  resolveEnterDailyFeesUsd,
  liveCloseCostsUsd,
  liveCloseSwapComponentUsd,
  type LiveCloseCostsParams,
  paperCloseCostsUsd,
  resolvePaperAccrualShare,
  runnerNetAprPct,
  runnerNetDailyPctAfterCosts,
  stableDailyFeesUsd,
  valueBinsUsd,
  type PaperAccrualResolution,
  type ValuedBinUsd,
} from "./fee-capture.js";
import { advanceScreenedCandidates } from "./candidate-discovery.js";
import {
  countUniversePageRequests,
  gateAndRankMarketPools,
  resolveMarketScanConfig,
  resolveUniversePageSize,
  summarizeRejections,
  mintAuthorityRejectReason,
  isMintAuthorityRunnerExemptLeg,
  isStableOrSol,
  type MarketPoolRank,
} from "./market-gate.js";
import { isPositionLossCapBreached, positionLossCapReasoning } from "./position-loss-cap.js";
import {
  staleReadForcedExitReasoning,
  staleReadHoldReasoning,
  StalePositionReadTracker,
  type StalePositionReadThresholds,
} from "./stale-position-read.js";
import {
  isMaxPositionAgeBreached,
  maxPositionAgeReasoning,
  isFeeStarved,
  feeStarvationReasoning,
} from "./max-position-age.js";
import { exitReasonTag, taggedExitReason } from "./exit-reason.js";
import {
  maybeTaExhaustionExit,
  resolveTaExhaustionPolicy,
  TA_EXHAUSTION_MIN_POINTS,
  taExhaustionNetPnlUsd,
  taExhaustionVote,
} from "./ta-exhaustion.js";
import {
  assessTaSignal,
  isTaEnterBlocked,
  isTaProfitLock,
  resolveTaEntryDip,
  TA_SIGNAL_MIN_POINTS,
  type TaEntryDip,
  type TaSignal,
} from "./ta-signals.js";
import {
  gateAndRankLaunchPools,
  resolveLaunchUniverseFetchSize,
  summarizeLaunchRejections,
  type LaunchGateConfig,
  type LaunchPoolRank,
} from "./launch-gate.js";
import type { WashEvidence } from "./wash-forensics.js";
import { transitionCandidate } from "./candidate-policy.js";
import { getPrismUserConfigDir } from "./paths.js";

import { checkForAutoUpdate } from "./update-check.js";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { PositionRecord } from "./db-service.js";
import {
  applyCompoundToCostBasis,
  computeHodlValueUsd,
  computeRealizedPnlSol,
  computeRealizedPnlUsd,
  hasMeasuredEntryOverhead,
  paperClmmMarkDetailsUsd,
  quoteAdjustedUsdValue,
  solPriceOrNull,
} from "./pnl.js";
import {
  accrueHedgeFunding,
  closeShadowHedge,
  computeHedgedNetPnl,
  computeTargetShortTokenQty,
  createHedgeShadowState,
  evaluateHedgeRebalance,
  hedgeShadowActive,
  hedgeShadowMetaKey,
  HEDGE_SHADOW_DEFAULTS,
  isHedgeableMint,
  parseHedgeShadowState,
  resolveHedgeMarkPriceUsd,
  serializeHedgeShadowState,
  type HedgeShadowConfig,
  type HedgeShadowState,
} from "./hedge-model.js";
import {
  parseRealizedPnlHaltOverrideBaseline,
  REALIZED_PNL_HALT_OVERRIDE_METADATA_KEY,
  rollingRealizedPnlHaltedFromCloses as rollingRealizedPnlHaltSignal,
  rollingRealizedPnlHaltedSolFromCloses as rollingRealizedPnlHaltSignalSol,
} from "./pnl-halt.js";
import {
  findConsecutiveLossTrips,
  findPoolPnlKillSwitchTrips,
  type PoolPnlObservation,
} from "./pool-pnl-kill-switch.js";
import { buildRewardClaimMetadata, summarizeRewardClaim } from "./rewards.js";
import { errorReporter } from "./error-reporter.js";
import {
  BlacklistError,
  DiscoverPoolsError,
  EntryPrepError,
  PositionCloseError,
} from "./errors.js";
import {
  GAS_TOP_UP_USDC,
  SOL_GAS_TOP_UP_THRESHOLD_LAMPORTS,
  MIN_SOL_FOR_GAS_LAMPORTS,
  MIN_SOL_FOR_ENTRY_LAMPORTS,
  SOL_MINT,
  USDC_MINT,
} from "./constants.js";
import {
  computeEntrySizeUsd,
  computeIdleRedeploySizeUsd,
  computeSlotAwareEntrySizeUsd,
  dynamicMaxEntrySizeUsd,
  dynamicMinEntrySizeUsd,
  effectiveMinEntrySizeUsd,
  ENTRY_SIZE_FLOOR_USD,
  isBelowMinTicket,
  splitTwoSidedEntryLegsUsd,
} from "./entry-sizing.js";
import {
  advancePositionRangeStats,
  DEFAULT_COLD_START_IN_RANGE_PCT,
  estimateEmpiricalTimeInRange,
  parsePositionRangeStats,
  positionRangeStatsMetadataKey,
  rangeWidthGateCheck,
  resetPositionRangeStats,
  timeInRangeFractionFromStats,
  type PositionRangeStats,
} from "./range-stats.js";
import {
  buildSupportRangeEntryMeta,
  evaluateSupportRangeLifecycleExit,
  parseSupportRangeEntryMeta,
  resolveSupportRangePlan,
  selectNearestCredibleSupport,
  serializeSupportRangeEntryMeta,
  supportRangeActive,
  supportRangeBoundsUsable,
  supportRangeMaxWidthBins,
  supportRangeMetaKey,
  type SupportRangePlan,
} from "./support-range.js";
import { diagnoseEntryCapConflicts, diagnoseMinTicketCap } from "./config-conflicts.js";
import {
  AdapterService,
  StrategyService,
  MemoryService,
  RiskService,
  BlacklistService,
  AuditService,
  ScreenerService,
  DbService,
  RevenueConfigService,
  AgentStateService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  OrcaMarketService,
  RaydiumMarketService,
  GeckoTerminalService,
  DexScreenerService,
  PythPriceService,
  AlertService,
  CopySignalService,
  type AdapterApi,
  type MeteoraPoolStats,
  type DbApi,
  type MemoryApi,
  type OrcaMarketApi,
  type RaydiumMarketApi,
  type RiskResult,
  type ScreenedPool,
  type ScreenerApi,
  type DiscoveredPool,
  type StrategyApi,
  type RevenueConfigApi,
  type EntryPrepApi,
  type EntryPreparationOutcome,
  type EntryPreparationReceipt,
  type JsonValue,
} from "./services.js";
import {
  MeteoraDatapiLive,
  datapiTokenMetadataHints,
  enrichPoolWithDatapi,
} from "./meteora-datapi-service.js";
import { DiscoveredStatsCache } from "./discovered-stats-cache.js";
import {
  GeckoTerminalLive,
  enrichPoolFromGecko,
  type GeckoPoolStats,
} from "./gecko-terminal-service.js";
import { DexScreenerLive, type DexscreenerPoolStats } from "./dexscreener-service.js";
import {
  RaydiumMarketLive,
  toRaydiumPoolSnapshot,
  type RaydiumPoolObservation,
} from "./raydium-market-service.js";
import {
  evaluateRaydiumPaperLane,
  raydiumPaperConfigFrom,
  summarizeRaydiumPaperBook,
} from "./raydium-paper-service.js";
import { OrcaMarketLive, type OrcaPoolObservation } from "./orca-market-service.js";
import {
  evaluateOrcaPaperLane,
  orcaPaperConfigFrom,
  summarizeOrcaPaperBook,
} from "./orca-paper-service.js";
import {
  forkOrcaPaperRefreshLoop,
  interruptOrcaPaperRefreshLoop,
} from "./orca-paper-refresh-loop.js";
import { assertVenueExecutionMode } from "./venues/registry.js";
import { PythPriceLive } from "./pyth-price-service.js";
import { AlertLive } from "./alert-service.js";
import {
  detectDepegAndLiquidityDrain,
  type DepegLiquiditySignals,
} from "./depeg-liquidity-detector.js";
import { isTvlDropContradictedByOnChain } from "./tvl-drop-guard.js";
import {
  consultTokenRisks,
  prefetchTokenRisks,
  type TokenRiskSignal,
} from "./token-risk-service.js";
import { CopySignalLive, applyCopySignalBoost } from "./copy-trading-signals.js";
import { evaluateFallenAngelDiscovery } from "./fallen-angel-discovery.js";
import { identifyAssetMint } from "./fallen-angel-service.js";
import { buildTpLadder, evaluateTpLadder, parseTpLadder, serializeTpLadder } from "./tp-ladder.js";
import {
  DEFAULT_FIFTEEN_MIN_OHLCV_AGGREGATE,
  DEFAULT_FIFTEEN_MIN_OHLCV_LIMIT,
  DEFAULT_HOURLY_OHLCV_LIMIT,
  aggregateGeckoOhlcvBars,
  getGeckoPoolOhlcv,
  normalizeGeckoOhlcvToPoolPrice,
  type GeckoOhlcvBar,
  type GeckoOhlcvSignals,
  type OhlcvRequestOptions,
} from "./gecko-ohlcv-service.js";
import { getCachedRugCheckReport, type RugCheckReport } from "./rugcheck-service.js";
import {
  computeShortWindowVolumes,
  detectVolumeSpike,
  evaluateHotWindowEnter,
  evaluateHotWindowExit,
  hotWindowDayKey,
  isHotLossReentryBlocked,
  needsHotWindowStatsRefresh,
  type VolumeSpikeResult,
} from "./hot-window.js";
import { evaluateBidaskFlip, type BidaskFlipFacts } from "./bidask-flip.js";
import {
  evaluateBonusStage,
  evaluateBonusStageSupport,
  type BonusStageTimeframe,
  type BonusStageVerdict,
} from "./bonus-stage.js";
import { planTpRearm } from "./tp-rearm.js";
import { evaluateChurnGuard, utcDayStart, type ChurnEntry } from "./churn-guard.js";
import {
  applyMintAuthorityRunnerCap,
  launchEntrySizeUsd,
  launchPositionExit,
  scaleInTopUpUsd,
  shouldScaleInRunner,
  shouldScaleInWinner,
} from "./launch-position.js";
import type {
  AgentDecision,
  AgentProposal,
  AgentProposalMode,
  AgentCycle,
  EntrySingleSidedSide,
  EntryStrategySpec,
  EntryStrategyType,
  PoolMetrics,
  PoolSnapshot,
  PoolState,
  OrcaPaperPositionRecord,
  Position,
  RaydiumPaperPositionRecord,
  RebalanceParams,
  SignalWeights,
  ActionType,
  AutonomousTokenMode,
  ExecutionOperationRecord,
  SettlementJobRecord,
  TokenCandidateRecord,
} from "./types.js";
import {
  hasMeasuredFees,
  hasMeasuredVolume,
  poolQuotePriceUsd,
  positivePriceOrNull,
} from "./types.js";
import { pnlAuditAlarmFindings } from "./pnl-audit.js";
import {
  buildHotEnterReasoning,
  buildHotWindowVolumeSpike,
  computeTrailingDrawdown,
  computeUnrealizedPnlPct,
  describeLaunchDrawdownExit,
  describeLaunchTimeboxExit,
  describeLaunchVolumeDecayExit,
  isHotBurstEntry,
  isIlDominant,
  isNetBleedCandidate,
  launchEquityTakeProfitTriggered,
  measureCurrentLaunchFees1h,
  resolveHotWindowSizeBand,
  resolveLaunchDrawdownPct,
  resolveRunnerAprOutlier,
  resolveRunnerHalfWidth,
  resolveRunnerSizeUsd,
  resolveScaleInSolCost,
  resolveScaleInTrigger,
  trackLaunchFeePeak,
  trailingEquityUsd,
} from "./cycle/launch-helpers.js";
import {
  adjustedRebalanceBenefitUsd,
  crystallizedIlUsd,
  planRedistribution,
  rebalanceDirectionOk,
  redistributionAnchorBinId,
} from "./rebalance-policy.js";
import { assessToxicGap } from "./toxic-gap.js";

import { randomUUID } from "crypto";
import {
  resolveExitMaturityMs,
  resolveTaMaturityFloorMs,
  yieldRegressionFires,
} from "./hold-policy.js";
import { createLogger } from "./logger.js";
import { settleWireMeterResponses, snapshotAndResetWireBytes } from "./wire-meter.js";
import {
  isEntryFundingConditionError,
  nextEntryFailureBackoff,
  type EntryFailureBackoff,
} from "./entry-backoff.js";
import { addBoundedSet, setBoundedMap, trimOldestMapEntries } from "./bounded-collections.js";
import { computeCooldownForExit, nextOorExitCount } from "./cooldown.js";
import {
  applyEmptyReapBaselineCorrection,
  loadDailyBaselineSeedContributions,
  loadDailyEquityBaseline,
  oldestActiveSettlementAgeMs,
  persistDailyEquityBaseline,
  processSettlementJobs,
  safetyPauseBlockReason,
  settlementOverduePauseAction,
  shouldAutoResolveDailyDrawdownPause,
  shouldAutoResolveCoreDataPause,
  CORE_DATA_PAUSE_FAILURE_THRESHOLD,
  shouldAutoResolveExecutionFailuresPause,
  decayExecutionFailureCounter,
  shouldTriggerSafetyPause,
  sweepOrphanSettlements,
  persistSweptSettlementJobs,
  type DailyBaselineSeedContributions,
  type DailyEquityBaseline,
} from "./autonomous-runtime.js";
import { routeProbeAmountAtomic } from "./route-probe.js";
import { probeExitImpactQuote, resolveExitImpactProbe } from "./exit-impact.js";
import {
  effectiveSolPriceUsd,
  estimateEntrySolLamports,
  fitEntrySizeToSolBudget,
  freeEntrySolLamports,
  hasNativeSolLeg,
} from "./entry-sol-budget.js";
import { drawdownPct, solDailyDrawdownBreached, usdToSol } from "./sol-equity.js";
import { isMintPrefixSymbol } from "./token-metadata-cache.js";
import {
  createHttpTxHistoryChain,
  runTxHistorySweep,
  shouldRunTxHistorySweep,
  type TxHistoryDb,
} from "./tx-history-reconcile.js";
import { resolveHeliusEnhancedHost } from "./helius-host.js";

const logger = createLogger("program");
const idleRedeployLogger = createLogger("idle-redeploy");
const statusLogger = createLogger("engine-status");

// Process-lifetime eviction caps for long-running daemons: rotating pool
// universes/tokens must not grow these maps/sets past a small host's memory.
const MAX_TRACKED_POOL_STATE = 1000;
const MAX_WARNED_POOLS = 2000;
const MAX_ENTRY_BACKOFF_ENTRIES = 2000;
const MAX_CANDIDATE_CACHE_ENTRIES = 5000;
const MAX_CANDIDATE_POOL_ENTRIES = 2000;

/**
 * Run a DB persistence effect, logging (not swallowing) failures so a desync
 * between in-memory trackedPositions and SQLite is observable. Best-effort by
 * design — reconcilePositions and the on-chain record are the backstop — but
 * silent loss of a capital-state write is a reliability gap.
 */
function persist<T>(
  label: string,
  effect: Effect.Effect<T, Error, never>,
): Effect.Effect<void, never, never> {
  return Effect.catch(effect, (err) =>
    Effect.sync(() =>
      logger.warn(
        `DB persistence failed for ${label}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    ),
  );
}

/**
 * Read the Prism Cloud API key from the on-disk credentials file. Returns null
 * when the user has not registered — a normal condition, not an error, so status
 * reporting simply no-ops.
 */
const readEngineStatusApiKey = (): string | null => {
  try {
    const credentialsFile = join(getPrismUserConfigDir(), "credentials.json");
    if (!existsSync(credentialsFile)) return null;
    const parsed: unknown = JSON.parse(readFileSync(credentialsFile, "utf-8"));
    return parsed !== null &&
      Object.prototype.toString.call(parsed) === "[object Object]" &&
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      Object.prototype.toString.call((parsed as { apiKey?: unknown }).apiKey) === "[object String]"
      ? // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
        (parsed as { apiKey: string }).apiKey
      : null;
  } catch {
    return null;
  }
};

/**
 * Post the engine's current status to the Prism Cloud API so the Telegram bot's
 * /status command can serve real data. Runs fully inside the Effect boundary
 * (filesystem read + HTTP request) and never fails — a missing API key or a
 * transient network error is logged and swallowed so it can never block the scan
 * cycle or the shutdown path. Mirrors the fire-and-forget `reportFeeCollection`
 * reporting pattern in this file.
 */
function postEngineStatus(
  status: "running" | "stopped",
  positions: number,
  unrealizedPnlUsd: number,
): Effect.Effect<boolean> {
  const DEFAULT_API_BASE_URL = "https://prism-api.irfndi.workers.dev";
  const TIMEOUT_MS = 5_000;
  return Effect.gen(function* () {
    const baseUrl = process.env.PRISM_API_URL ?? DEFAULT_API_BASE_URL;
    const apiKey = yield* Effect.sync(readEngineStatusApiKey);
    // No credentials: nothing to send — counts as delivered for throttle
    // purposes (retrying every cycle ages nothing but also sends nothing).
    if (apiKey == null) return true;
    const response = yield* Effect.tryPromise(() =>
      fetch(`${baseUrl}/v1/agent-status/report`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ status, positions, pnl: unrealizedPnlUsd }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }),
    );
    if (!response.ok) {
      statusLogger.warn("Engine status report rejected", { status: response.status });
      return false;
    }
    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        statusLogger.warn("Engine status report failed", { cause: String(cause) });
        return false;
      }),
    ),
  );
}

/**
 * How far back to look for a previous pool snapshot when computing TVL
 * velocity / IL drift. Wide enough to survive a day of downtime; the query is
 * indexed on (pool_address, timestamp) so this stays cheap.
 */
const PREVIOUS_SNAPSHOT_WINDOW_MS = 26 * 60 * 60 * 1000;

/** How often pool_snapshots pruning runs (rows older than the retention window are deleted). */
const SNAPSHOT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Empty-reap tombstone TTL. When rent reclaim fails, a reaped-empty position
// account lingers on-chain and reconcile would otherwise re-discover it as an
// "external position" every cycle (pointless EXIT -> reap churn). The pubkey
// stays tombstoned away from re-admission for this long; bounded so a later
// legitimate refill is eventually re-admitted. Shared by reconcilePositions
// (guard) and executeLive (write).
const EMPTY_REAP_REDISCOVERY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** Mint → USD price map returned by the adapter; a named owner contract so
 * empty-lookup fallbacks don't widen a known value into an open dictionary. */
export type TokenPriceMap = Record<string, number>;

/** Shared empty price map for lookups that fail closed (indexing an empty map
 * yields `undefined`, which `prices[mint] != null` checks treat as unknown). */
const EMPTY_TOKEN_PRICES: TokenPriceMap = Object.create(null);

import { isProposalStale } from "./proposal-schema.js";

export { isProposalStale };

export function shouldHoldForSupervisedApproval(
  mode: AgentProposalMode,
  approvedProposalApplied: boolean,
  action: ActionType,
): boolean {
  // ENTER and REBALANCE deploy or reshape capital, so supervised mode requires
  // an approved proposal for them. HOLD is a no-op, and deterministic EXITs are
  // operator-configured safety actions (stop-loss / trailing stop) that the
  // engine keeps final authority over — gating them would delay loss-cutting
  // exits while the operator is offline.
  return (
    mode === "supervised" &&
    !approvedProposalApplied &&
    (action === "ENTER" || action === "REBALANCE")
  );
}

// ─── SystemOne shadow consult (SHADOW-ONLY) ──────────────────────────────────────
// Pure helpers for the per-pool shadow log: full live state build, heuristic
// counterparts, and the disagreement predicate. The Effect wrapper at the
// call site stays thin (guard → consult → log) so the decision loop keeps
// its complexity budget. Never gates ENTER/EXIT — outcome-joined later.

/**
 * Shadow-consult skip predicate: disabled/uncredentialed, pool not
 * ENTER-eligible, pool already exiting, or full book (at MAX_OPEN_POSITIONS
 * no ENTER can execute so the halve cannot fire; fail-open: a same-cycle
 * exit frees a slot AFTER this read — the entering pool then consults
 * fresh, it just pays one call instead of riding a skip).
 */
function systemOneShadowSkipped(input: {
  readonly enabled: boolean | undefined;
  readonly cloudflareAccountId: string | undefined;
  readonly cloudflareApiToken: string | undefined;
  readonly entryEligible: boolean;
  readonly poolExitFired: boolean;
  readonly openPositionCount: number;
  readonly maxOpenPositions: number | undefined;
}): boolean {
  if (input.enabled !== true) return true;
  if (!input.cloudflareAccountId || !input.cloudflareApiToken) return true;
  if (!input.entryEligible || input.poolExitFired) return true;
  return input.openPositionCount >= (input.maxOpenPositions ?? 3);
}

/** Owner contract for SystemOne shadow inputs (pool + metrics + drift context). */
interface SystemOneShadowInputs {
  readonly poolAddress: string;
  readonly pool: PoolState;
  readonly metrics: PoolMetrics;
  readonly volatilityStddev: number;
  readonly netDriftBins: number;
  readonly recentBinCount: number;
}

function buildSystemOneShadowState(inputs: SystemOneShadowInputs): SystemOnePoolState {
  return {
    poolAddress: inputs.poolAddress,
    tokenXSymbol: inputs.pool.tokenXSymbol,
    tokenYSymbol: inputs.pool.tokenYSymbol,
    tvlUsd: inputs.pool.tvlUsd,
    volume24hUsd: inputs.pool.volume24hUsd,
    fees24hUsd: inputs.pool.fees24hUsd,
    statsSource: inputs.pool.statsSource,
    volumeAuthenticityKnown: hasMeasuredVolume(inputs.metrics),
    feeIlRatioKnown: hasMeasuredFees(inputs.metrics),
    binUtilizationKnown: inputs.metrics.binUtilizationKnown,
    feeIlRatio: inputs.metrics.feeIlRatio,
    volumeAuthenticity: inputs.metrics.volumeAuthenticity,
    binUtilization: inputs.metrics.binUtilization,
    volatilityStddev: inputs.volatilityStddev,
    netDriftBins: inputs.recentBinCount >= 2 ? inputs.netDriftBins : null,
    activeBinId: inputs.pool.activeBinId,
    binStep: inputs.pool.binStep,
  };
}

/** Owner contract for the heuristic side of the shadow comparison. */
interface SystemOneShadowHeuristic {
  readonly deposit: EntryStrategySpec;
  readonly driftReject: boolean;
}

/** Disagreement predicate: deposit mismatch or any risk flag. Thresholds
 *  mirror the replay calibration (toxic>=0.2, stress>=0.23). */
function systemOneShadowDisagrees(
  judgments: SystemOneJudgments,
  heuristic: SystemOneShadowHeuristic,
): boolean {
  if (judgments.depositPick !== heuristic.deposit) return true;
  if ((judgments.toxicFlowNoul ?? 0) >= 0.2) return true;
  if ((judgments.regimeStressNoul ?? 0) >= 0.23) return true;
  return heuristic.driftReject;
}

/** Paper-only soft gate: halve (never veto) on validated stress threshold.
 *  A-tune→B-validate: stress>=0.35 kept PF 3.53 vs base 1.74 on split B.
 *  Fail-open: !ok or null stress never halves. Pure — unit-tested directly. */
export function systemOneStressHalvesSize(
  judgments: Pick<SystemOneJudgments, "ok" | "regimeStressNoul"> | null,
  threshold: number,
): boolean {
  if (judgments === null || judgments.ok !== true) return false;
  const stress = judgments.regimeStressNoul;
  if (stress === null || !Number.isFinite(stress)) return false;
  return stress >= threshold;
}

/** Owner contract for the halve-size inputs (flag + judgments + full size). */
export interface SystemOneStressHalveInput {
  readonly paperTrading: boolean | undefined;
  readonly halveEnabled: boolean | undefined;
  readonly threshold: number;
  readonly judgments: Pick<SystemOneJudgments, "ok" | "regimeStressNoul"> | null;
  readonly fullSizeUsd: number;
  /** Halve floor (micro profiles); defaults to ENTRY_SIZE_FLOOR_USD. */
  readonly minSizeUsd?: number | undefined;
}

/** Owner contract for the halve-size verdict. */
export interface SystemOneStressHalveResult {
  readonly halved: boolean;
  readonly floored: boolean;
  readonly positionSizeUsd: number;
}

/**
 * Shrink an approved ENTER to the free SOL budget. Returns null when the
 * desired size already fits (keep the plan) or even the floor cannot be funded
 * (skip).
 *
 * Capacity is the usual reason a qualifying entry is dropped: a wallet a few
 * percent short skips a pool it could have traded. Shrinking is safe because
 * smaller sizes only relax the downstream allocation/risk caps, and the exact
 * estimate is re-checked against the fitted size.
 */
export function resizeEnterToFreeSol(input: {
  readonly desiredSizeUsd: number;
  readonly freeSolLamports: bigint;
  readonly solPriceUsd: number;
  readonly poolHasSolLeg: boolean;
  /** Floor override (micro profiles); defaults to ENTRY_SIZE_FLOOR_USD. */
  readonly minSizeUsd?: number | undefined;
  readonly minEntryLamports?: bigint | undefined;
  readonly wrapBufferLamports?: bigint | undefined;
}): { readonly sizeUsd: number; readonly lamports: bigint } | null {
  const sizeUsd = fitEntrySizeToSolBudget({
    ...input,
    solFunded: true,
    minSizeUsd: input.minSizeUsd ?? ENTRY_SIZE_FLOOR_USD,
  });
  if (sizeUsd === null || sizeUsd >= input.desiredSizeUsd) return null;
  return {
    sizeUsd,
    lamports: estimateEntrySolLamports({
      positionSizeUsd: sizeUsd,
      solPriceUsd: input.solPriceUsd,
      poolHasSolLeg: input.poolHasSolLeg,
      solFunded: true,
      minEntryLamports: input.minEntryLamports,
      wrapBufferLamports: input.wrapBufferLamports,
    }),
  };
}

/** Outcome of applying the batch SOL reserve to one redeploy candidate. */
export type RedeploySolGate =
  | { readonly kind: "fits"; readonly lamports: bigint }
  | { readonly kind: "resized"; readonly sizeUsd: number; readonly lamports: bigint }
  | { readonly kind: "skip"; readonly reason: string };

/**
 * Decide how a redeploy candidate meets the free-SOL budget.
 *
 * `resized` keeps the widened-size contract intact: a fitted size at or below
 * the normal entry is NOT a redeploy, so it reports `skip` (same as the
 * insufficient-budget case) rather than entering smaller than the normal lane.
 */
export function planRedeploySolGate(input: {
  readonly requestedSizeUsd: number;
  readonly normalEntrySizeUsd: number;
  readonly budgetKnown: boolean;
  readonly freeSolLamports: bigint;
  readonly solPriceUsd: number;
  readonly poolHasSolLeg: boolean;
  readonly minSizeUsd?: number | undefined;
  readonly minEntryLamports?: bigint | undefined;
  readonly wrapBufferLamports?: bigint | undefined;
}): RedeploySolGate {
  const needed = (sizeUsd: number): bigint =>
    estimateEntrySolLamports({
      positionSizeUsd: sizeUsd,
      solPriceUsd: input.solPriceUsd,
      poolHasSolLeg: input.poolHasSolLeg,
      solFunded: true,
      minEntryLamports: input.minEntryLamports,
      wrapBufferLamports: input.wrapBufferLamports,
    });
  const neededLamports = needed(input.requestedSizeUsd);
  if (input.budgetKnown && neededLamports <= input.freeSolLamports) {
    return { kind: "fits", lamports: neededLamports };
  }
  const budgetHuman = input.budgetKnown
    ? (Number(input.freeSolLamports) / 1e9).toFixed(4)
    : "unknown";
  const resized = input.budgetKnown
    ? resizeEnterToFreeSol({
        desiredSizeUsd: input.requestedSizeUsd,
        freeSolLamports: input.freeSolLamports,
        solPriceUsd: input.solPriceUsd,
        poolHasSolLeg: input.poolHasSolLeg,
        minSizeUsd: input.minSizeUsd,
        minEntryLamports: input.minEntryLamports,
        wrapBufferLamports: input.wrapBufferLamports,
      })
    : null;
  if (resized !== null && resized.sizeUsd > input.normalEntrySizeUsd) {
    return { kind: "resized", sizeUsd: resized.sizeUsd, lamports: resized.lamports };
  }
  return {
    kind: "skip",
    reason:
      resized !== null
        ? `[idle-redeploy] skipped — fitted size $${resized.sizeUsd.toFixed(2)} does not exceed normal entry $${input.normalEntrySizeUsd.toFixed(2)} (wallet-reserve gate, capacity-limited)`
        : `[idle-redeploy] skipped — free SOL ${budgetHuman} < needed ${(Number(neededLamports) / 1e9).toFixed(4)} (wallet-reserve gate, capacity-limited)`,
  };
}

/** Halve the full size on stress, floored at the configured dust floor. Pure. */
export function resolveSystemOneStressHalve(
  input: SystemOneStressHalveInput,
): SystemOneStressHalveResult {
  const halved =
    input.paperTrading === true &&
    input.halveEnabled === true &&
    systemOneStressHalvesSize(input.judgments, input.threshold);
  if (!halved) return { halved: false, floored: false, positionSizeUsd: input.fullSizeUsd };
  const halvedRaw = input.fullSizeUsd / 2;
  // Floor follows the profile (micro floors), and never exceeds the full
  // size — a $8 entry must not "halve" UP to a $10 floor.
  const floorUsd = Math.min(input.minSizeUsd ?? ENTRY_SIZE_FLOOR_USD, input.fullSizeUsd);
  const positionSizeUsd = Math.max(halvedRaw, floorUsd);
  return { halved: true, floored: positionSizeUsd !== halvedRaw, positionSizeUsd };
}

/** Owner contract for heuristic builder inputs (drift context + config). */
interface SystemOneShadowHeuristicInputs {
  readonly entryStrategyType: EntryStrategyType;
  readonly volatilityStddev: number;
  readonly volatilityExitStddev: number;
  readonly netDriftBins: number;
  readonly maxNegativeDriftBins: number | undefined;
}

function buildSystemOneShadowHeuristic(
  inputs: SystemOneShadowHeuristicInputs,
): SystemOneShadowHeuristic {
  // Same regime pick as the in-slot tail (see resolveEntryStrategySpec):
  // concrete shape as-is, auto from volatility/trend. Inlined — the tail
  // helper lives inside runScanCycle and is out of reach at module scope.
  const deposit: EntryStrategySpec =
    inputs.entryStrategyType !== "auto"
      ? inputs.entryStrategyType
      : recommendStrategy({
          volatilityStddev: inputs.volatilityStddev,
          highVolThreshold: inputs.volatilityExitStddev,
          netDriftBins: inputs.netDriftBins,
        });
  return {
    deposit,
    driftReject: driftGateRejected(
      inputs.netDriftBins,
      inputs.maxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
    ),
  };
}
interface SystemOneShadowLogRow {
  readonly feeIlRatio: number;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
}

function logSystemOneShadowVerdict(
  poolAddress: string,
  judgments: SystemOneJudgments,
  heuristic: SystemOneShadowHeuristic,
  metrics: SystemOneShadowLogRow,
  disagrees: boolean,
): void {
  logger.info("SystemOne shadow judgments", {
    pool: poolAddress,
    depositPick: judgments.depositPick,
    depositConfidence: judgments.depositConfidence,
    toxicFlowNoul: judgments.toxicFlowNoul,
    recoveryHoldNoul: judgments.recoveryHoldNoul,
    regimeStressNoul: judgments.regimeStressNoul,
    heuristic: {
      deposit: heuristic.deposit,
      driftReject: heuristic.driftReject,
      feeIlRatio: metrics.feeIlRatio,
      volumeAuthenticity: metrics.volumeAuthenticity,
      binUtilization: metrics.binUtilization,
    },
    agrees: !disagrees,
  });
}

/** Owner contract for one SystemOne consult's inputs (shadow path + ENTER-slot re-consult share it). */
export interface SystemOneFetchInput {
  readonly poolAddress: string;
  readonly pool: PoolState;
  readonly metrics: PoolMetrics;
  readonly volatilityStddev: number;
  readonly netDriftBins: number;
  readonly recentBinCount: number;
  readonly cloudflareAccountId: string | undefined;
  readonly cloudflareApiToken: string | undefined;
  readonly systemOneTimeoutMs: number | undefined;
}

/** Single SystemOne consult + cache store under the regime key. Shared by the
 *  shadow path (observability) and the ENTER-slot fresh re-consult (the
 *  validated halve gate). Returns null on any failure (fail-open). */
export function fetchSystemOneVerdict(
  input: SystemOneFetchInput,
): Effect.Effect<SystemOneJudgments | null, never> {
  return Effect.promise(() =>
    consultSystemOneJudgments(
      buildSystemOneShadowState({
        poolAddress: input.poolAddress,
        pool: input.pool,
        metrics: input.metrics,
        volatilityStddev: input.volatilityStddev,
        netDriftBins: input.netDriftBins,
        recentBinCount: input.recentBinCount,
      }),
      {
        systemOneEnabled: true,
        cloudflareAccountId: input.cloudflareAccountId,
        cloudflareApiToken: input.cloudflareApiToken,
        systemOneTimeoutMs: input.systemOneTimeoutMs,
      },
    ),
  ).pipe(
    Effect.catch(() => Effect.succeed(null)),
    Effect.map((judgments) => {
      if (judgments === null) return null;
      if (!judgments.ok) {
        logger.info("SystemOne shadow consult skipped/failed", {
          pool: input.poolAddress,
          failure: judgments.failure ?? "error",
        });
        return null;
      }
      systemOneStoreVerdict(
        systemOneCacheKey(
          input.poolAddress,
          input.pool.statsSource,
          input.netDriftBins,
          input.pool.activeBinId,
        ),
        judgments,
      );
      return judgments;
    }),
  );
}

/** Owner contract for the normal-lane ENTER sizing inputs (halve gate). */
export interface NormalEnterSizeInput {
  readonly poolAddress: string;
  readonly pool: PoolState;
  readonly metrics: PoolMetrics;
  readonly volatilityStddev: number;
  readonly netDriftBins: number;
  readonly recentBinCount: number;
  readonly fullSizeUsd: number;
  readonly systemOneConsult: { readonly fromCache: boolean };
  readonly systemOneJudgments: SystemOneJudgments | null;
  readonly paperTrading: boolean | undefined;
  readonly halveEnabled: boolean | undefined;
  readonly threshold: number;
  readonly cloudflareAccountId: string | undefined;
  readonly cloudflareApiToken: string | undefined;
  readonly systemOneTimeoutMs: number | undefined;
  /** Halve floor (micro profiles); defaults to ENTRY_SIZE_FLOOR_USD. */
  readonly minSizeUsd?: number | undefined;
  readonly checkExpectedProfit: (sizeUsd: number) => Effect.Effect<boolean, never>;
}

/** Normal-lane ENTER sizing result: null = expected-profit blocked. */
export interface NormalEnterSize {
  readonly positionSizeUsd: number;
  readonly halved: boolean;
  readonly stress: number;
}

/** Normal-lane ENTER sizing: expected-profit on the FULL size (null = blocked),
 *  then the paper-only SystemOne stress halve with a fresh re-consult when the
 *  shadow verdict came from cache. Pure sequencing — the validated halve
 *  keeps today's inputs while the shadow path rides the TTL cache. */
export function resolveNormalEnterSize(
  input: NormalEnterSizeInput,
): Effect.Effect<NormalEnterSize | null, never> {
  return Effect.gen(function* () {
    if (yield* input.checkExpectedProfit(input.fullSizeUsd)) return null;
    let halveJudgments = input.systemOneJudgments;
    if (input.systemOneConsult.fromCache && input.systemOneJudgments !== null) {
      const fresh = yield* fetchSystemOneVerdict({
        poolAddress: input.poolAddress,
        pool: input.pool,
        metrics: input.metrics,
        volatilityStddev: input.volatilityStddev,
        netDriftBins: input.netDriftBins,
        recentBinCount: input.recentBinCount,
        cloudflareAccountId: input.cloudflareAccountId,
        cloudflareApiToken: input.cloudflareApiToken,
        systemOneTimeoutMs: input.systemOneTimeoutMs,
      });
      if (fresh !== null) halveJudgments = fresh;
    }
    const halve = resolveSystemOneStressHalve({
      paperTrading: input.paperTrading,
      halveEnabled: input.halveEnabled,
      threshold: input.threshold,
      judgments: halveJudgments,
      fullSizeUsd: input.fullSizeUsd,
      minSizeUsd: input.minSizeUsd,
    });
    return {
      positionSizeUsd: halve.positionSizeUsd,
      halved: halve.halved,
      stress: halveJudgments?.regimeStressNoul ?? 0,
    };
  });
}

// Consume an applied queued proposal only once its outcome is final: after
// successful execution, or when the applied decision is a non-executing HOLD.
// Failed executions retain the proposal so it can be retried on a later cycle.
// Risk-engine denials are handled separately (reject + drop) before this runs.
export const finalizeAppliedProposal = (
  db: Pick<DbApi, "deleteProposal">,
  appliedQueuedProposalId: string | undefined,
  executed: boolean,
  action: ActionType,
): Effect.Effect<void> =>
  appliedQueuedProposalId !== undefined && (executed || action === "HOLD")
    ? db.deleteProposal(appliedQueuedProposalId).pipe(Effect.catch(() => Effect.void))
    : Effect.void;

/**
 * True when an applied proposal changes executable behavior vs the deterministic
 * decision. Pure echoes (preserve-original no-ops) should not arm proposal
 * backoff when risk later rejects the unchanged decision. When
 * confidenceThreshold is provided, a confidence nudge inside the epsilon that
 * crosses the gate still counts — it flips the risk outcome.
 */
export function decisionChangesExecutableBehavior(
  before: AgentDecision,
  after: AgentDecision,
  confidenceThreshold?: number,
): boolean {
  if (before.action !== after.action) return true;
  if (Math.abs(before.confidence - after.confidence) >= 0.005) return true;
  if (
    confidenceThreshold !== undefined &&
    before.confidence >= confidenceThreshold !== after.confidence >= confidenceThreshold
  ) {
    return true;
  }
  if (before.positionSizeUsd !== after.positionSizeUsd) return true;
  return !rebalanceParamsEquivalent(before.rebalanceParams, after.rebalanceParams);
}

/**
 * True when two rebalance param values are functionally equivalent.
 * Slippage is intentionally excluded (proposals hardcode 0, deterministic
 * decisions use 50, execution never reads it) — keep in sync with
 * rebalanceParamsEqual in risk-service.ts.
 */
const rebalanceParamsEquivalent = (
  a: RebalanceParams | undefined,
  b: RebalanceParams | undefined,
): boolean => {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.newLowerBinId === b.newLowerBinId && a.newUpperBinId === b.newUpperBinId;
};

/**
 * A risk denial after an applied proposal rejects the queued proposal so it
 * is not re-selected next cycle. Transient execution failures still retry
 * via finalizeAppliedProposal.
 */
export const recordAppliedProposalRiskDenial = (
  db: Pick<DbApi, "setProposalStatus">,
  appliedQueuedProposalId: string | undefined,
): Effect.Effect<void> =>
  appliedQueuedProposalId === undefined
    ? Effect.void
    : db
        .setProposalStatus(appliedQueuedProposalId, "rejected", ["approved"])
        .pipe(Effect.catch(() => Effect.void));

// ─── Position value estimation (fallback mark) ─────────────────
//
// The PRIMARY live mark is the real on-chain position value from the
// adapter (`getPositionValueUsd`: actual X/Y bin holdings priced at the
// token mints — captures genuine IL). This function is the FAIL-OPEN
// fallback used when the position account cannot be read, a leg is
// unpriceable, or the position is paper (no on-chain account). It is
// deliberately price-anchored (the HODL revaluation of the recorded entry
// legs) and NEVER the old bin-drift heuristic (`deposited ×
// (1 − 0.5 × driftPct)`), which fabricated 10-40% "drawdowns" from
// sub-1% price moves and fired the trailing stop every cycle. A fallback
// that cannot price simply returns the cost basis — a flat mark never
// invents a loss.

/**
 * True when the position carries finite entry legs against a positive live
 * price, so the HODL benchmark is computable (pre-v16 rows fail open to cost).
 */
function hasKnownEntryLegs(pos: PositionRecord, pool: PoolState): boolean {
  return (
    pos.entryPriceUsd != null &&
    pos.entryPriceUsd > 0 &&
    pos.entryAmountXUsd != null &&
    pos.entryAmountYUsd != null &&
    Number.isFinite(pos.entryAmountXUsd) &&
    Number.isFinite(pos.entryAmountYUsd) &&
    Number.isFinite(pool.currentPrice) &&
    pool.currentPrice > 0
  );
}

/**
 * Reprice a legacy (quote-units) HODL figure into USD (#325) so it stays
 * comparable to the quote-adjusted paper mark it is subtracted from (IL
 * dominance) or returned as (fallback mark). Legacy rows without a stamped
 * valuation anchor keep the exact legacy figure. After a rebalance the
 * anchor quote is the rebalance print's, so the entry-leg HODL scales from
 * there — the same approximation class as the entry-leg fallback itself.
 */
function quoteAdjustedHodlUsd(pos: PositionRecord, pool: PoolState, hodlLegacyUsd: number): number {
  if (positivePriceOrNull(pos.valuationAnchorPriceUsd) === null) return hodlLegacyUsd;
  return quoteAdjustedUsdValue(
    hodlLegacyUsd,
    pos.valuationAnchorQuotePriceUsd,
    poolQuotePriceUsd(pool),
  );
}

export function estimatePositionValue(pos: PositionRecord, pool: PoolState): number {
  if (!hasKnownEntryLegs(pos, pool)) return pos.depositedUsd;
  // SAFETY: hasKnownEntryLegs proved every leg non-null; the ?? 0 legs are dead
  // fallbacks that keep the typechecker honest without narrowing assertions.
  const hodlLegacy = computeHodlValueUsd(
    pos.entryAmountXUsd ?? 0,
    pos.entryAmountYUsd ?? 0,
    pos.entryPriceUsd ?? 0,
    pool.currentPrice,
  );
  const hodl = hodlLegacy === null ? null : quoteAdjustedHodlUsd(pos, pool, hodlLegacy);
  if (hodl !== null && Number.isFinite(hodl) && hodl > 0) return hodl;
  return pos.depositedUsd;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Holding period (days) the expected-profit gate prices fee accrual over. */
function resolveExpectedProfitHoldingDays(config: {
  readonly expectedProfitHoldingMs?: number | null | undefined;
  readonly minYieldExitAgeMs?: number | undefined;
  readonly minRebalanceIntervalMs?: number | undefined;
}): number {
  const override = config.expectedProfitHoldingMs;
  if (override != null && override > 0) return override / DAY_MS;
  return (
    Math.max(config.minYieldExitAgeMs ?? 43_200_000, config.minRebalanceIntervalMs ?? 86_400_000) /
    DAY_MS
  );
}

/** True when a paper compound attempt is due (in range, pending > 0, cadence elapsed). */
function paperCompoundDue(
  inRange: boolean,
  pendingUsd: number,
  lastCompoundAt: number,
  intervalMs: number,
  now: number,
): boolean {
  return inRange && pendingUsd > 0 && now - lastCompoundAt >= intervalMs;
}

/** Bound on the TA-exhaustion pending-income reads: a stalled RPC must never
 *  hold the TA vote (and the loss-side exits queued behind it); a timeout is
 *  treated as unknown, never zero. */
const TA_PENDING_READ_TIMEOUT = "2 seconds";

/**
 * Paper notional-fee accrual for one cycle (A4 paper/live parity, #324
 * measured share). A paper position never claims on-chain, so it accrues its
 * share of the pool's REAL fees while the active bin sits in range. The share
 * + fee base resolve down the chain in `resolvePaperAccrualShare`
 * (fee-capture.ts): measured per-bin share × trailing-24h fees when bin
 * reserves could be valued, else stable-window fees × capped concentration,
 * else the legacy uncapped path unchanged. Pure and guard-first: no usable
 * fee base (fees24h and stable both absent/invalid) or dead TVL on a
 * TVL-divided tier accrues 0 — never fabricate. The elapsed window resolves
 * to one scan interval on the first cycle for a position, and is capped at
 * 2× the scan interval afterwards so a long downtime cannot dump a lump of
 * fees into a single cycle. `inRange` is a binary gate (active bin inside
 * [lower, upper]), not a partial weight. Time out of range accrues nothing;
 * the separate churn/IL cost belongs to the position mark, not here. Gross by
 * design: conversion/harvest/round-trip costs are debited ONCE at close
 * (paperCloseCostsUsd) so floored per-cycle netting can never make excess
 * costs disappear — reported expectancy prices the full cost load.
 */
export interface PaperFeeAccrualInput {
  readonly fees24hUsd: number | null | undefined;
  readonly tvlUsd: number;
  readonly depositedUsd: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly firstCycle: boolean;
  readonly elapsedMs: number;
  readonly scanIntervalMs: number;
  /** Half-width of the position's bin range, in bins. Absent → flat TVL slice (legacy). */
  readonly rangeHalfWidthBins?: number | undefined;
  /** DLMM bin step in basis points. Absent → flat TVL slice (legacy). */
  readonly binStep?: number | undefined;
  /** Stable daily fee estimate (stableDailyFeesUsd); absent/null → legacy tier. */
  readonly stableDailyFeesUsd?: number | null | undefined;
  /**
   * USD-valued bin reserves (valueBinsUsd). Null/absent when reserves were
   * not fetched or could not be priced — the measured tier then falls back.
   */
  readonly valuedBins?: ReadonlyArray<ValuedBinUsd> | null | undefined;
}

/** CLAIM-event metadata recorded for every paper accrual (#324 auditability). */
export interface PaperAccrualEventMetadata {
  readonly [key: string]: JsonValue;
  kind: string;
  share: number;
  baseFeesUsd: number;
  source: string;
  poolPerBinUsd: number | null;
  rangeBinsUsd: number | null;
  positionPerBinUsd: number;
  concentration: number | null;
  binsFallbackReason?: string;
}

export interface PaperFeeAccrualDetail {
  readonly accrualUsd: number;
  /** Share/base resolution behind the accrual (null when guarded out entirely). */
  readonly resolution: PaperAccrualResolution | null;
  readonly windowMs: number;
}

/** A usable daily fee base: finite and non-negative, else unknown (null). */
function validDailyFeeBase(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
}

export function computePaperFeeAccrualDetailed(input: PaperFeeAccrualInput): PaperFeeAccrualDetail {
  const windowMs = resolvePaperAccrualWindowMs(input);
  const feesBase = validDailyFeeBase(input.fees24hUsd);
  const stableBase = validDailyFeeBase(input.stableDailyFeesUsd);
  if (!(input.depositedUsd > 0) || !(windowMs > 0) || (feesBase === null && stableBase === null)) {
    return { accrualUsd: 0, resolution: null, windowMs };
  }
  const resolution = resolvePaperAccrualShare({
    fees24hUsd: feesBase ?? 0,
    stableDailyFeesUsd: stableBase,
    tvlUsd: input.tvlUsd,
    positionSizeUsd: input.depositedUsd,
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
    activeBinId: input.activeBinId,
    rangeHalfWidthBins: input.rangeHalfWidthBins,
    binStep: input.binStep,
    valuedBins: input.valuedBins,
  });
  // Non-measured shares divide by TVL: dead TVL accrues nothing (legacy guard).
  // The measured tier competes against bin reserves, so TVL is not consulted.
  if (resolution.source !== "measured" && !(input.tvlUsd > 0)) {
    return { accrualUsd: 0, resolution, windowMs };
  }
  const accrual = resolution.baseFeesUsd * resolution.share * (windowMs / DAY_MS);
  return {
    accrualUsd: Number.isFinite(accrual) && accrual > 0 ? accrual : 0,
    resolution,
    windowMs,
  };
}

export function computePaperFeeAccrualUsd(input: PaperFeeAccrualInput): number {
  return computePaperFeeAccrualDetailed(input).accrualUsd;
}

/** Accrual window: one scan interval on the first cycle, capped at 2× after (0 when invalid). */
function resolvePaperAccrualWindowMs(input: {
  readonly firstCycle: boolean;
  readonly elapsedMs: number;
  readonly scanIntervalMs: number;
}): number {
  const dtMs = input.firstCycle
    ? input.scanIntervalMs
    : Math.min(Math.max(input.elapsedMs, 0), 2 * input.scanIntervalMs);
  return dtMs > 0 ? dtMs : 0;
}

/**
 * Concentration-aware fee share (0 when out of range or unmeasurable).
 * Absent range/binStep falls back to the flat TVL slice (legacy callers).
 */
function resolvePaperFeeShare(input: {
  readonly tvlUsd: number;
  readonly depositedUsd: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly rangeHalfWidthBins?: number | undefined;
  readonly binStep?: number | undefined;
}): number {
  if (input.activeBinId < input.lowerBinId || input.activeBinId > input.upperBinId) return 0;
  if (input.rangeHalfWidthBins != null && input.binStep != null) {
    return activeShareEstimate({
      positionSizeUsd: input.depositedUsd,
      poolTvlUsd: input.tvlUsd,
      rangeHalfWidthBins: input.rangeHalfWidthBins,
      binStep: input.binStep,
    });
  }
  return Math.min(input.depositedUsd / input.tvlUsd, 1);
}

export interface RebalanceBenefitEstimate {
  readonly estimatedFeesUsd: number;
  readonly currentEstimatedFeesUsd: number;
  readonly estimatedCostUsd: number;
  readonly netBenefitUsd: number;
  readonly source: "sdk-simulation" | "pool-heuristic";
  readonly holdingDays: number;
}

/**
 * Number predicate used at JSON/config boundaries. `Number.isFinite` rejects
 * strings and other JSON values without coercion.
 */
function finiteNonNegativeNumber(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function finitePositiveNumber(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function resolvePaperRebalanceCostUsd(value: number | undefined): number {
  const costUsd = value ?? 0;
  return finiteNonNegativeNumber(costUsd) ? costUsd : 0;
}

interface PaperRebalanceBenefitInput {
  readonly fees24hUsd: number;
  readonly poolTvlUsd: number;
  readonly positionSizeUsd: number;
  readonly activeBinId: number;
  readonly currentLowerBinId: number;
  readonly currentUpperBinId: number;
  readonly newLowerBinId: number;
  readonly newUpperBinId: number;
  readonly binStep: number;
  readonly holdingDays: number;
  readonly rebalanceCostUsd: number;
}

function validPaperRebalanceInput(args: PaperRebalanceBenefitInput): boolean {
  return (
    finiteNonNegativeNumber(args.fees24hUsd) &&
    finitePositiveNumber(args.poolTvlUsd) &&
    finitePositiveNumber(args.positionSizeUsd) &&
    Number.isFinite(args.activeBinId) &&
    finitePositiveNumber(args.binStep) &&
    finitePositiveNumber(args.holdingDays)
  );
}

/**
 * Paper-mode rebalance benefit. Estimate the position's incremental fees over
 * the same stated horizon used by the gas gate, then subtract the configured
 * rebalance cost. A range does not earn the whole pool's fees: its share is
 * position size / TVL with the existing concentration model.
 */
export function estimatePaperRebalanceBenefit(
  args: PaperRebalanceBenefitInput,
): RebalanceBenefitEstimate {
  const estimatedCostUsd = finiteNonNegativeNumber(args.rebalanceCostUsd)
    ? args.rebalanceCostUsd
    : Number.MAX_SAFE_INTEGER;
  if (!validPaperRebalanceInput(args)) {
    return {
      estimatedFeesUsd: 0,
      currentEstimatedFeesUsd: 0,
      estimatedCostUsd,
      netBenefitUsd: -estimatedCostUsd,
      source: "pool-heuristic",
      holdingDays: finitePositiveNumber(args.holdingDays) ? args.holdingDays : 0,
    };
  }
  const feeShareForRange = (lowerBinId: number, upperBinId: number): number =>
    resolvePaperFeeShare({
      tvlUsd: args.poolTvlUsd,
      depositedUsd: args.positionSizeUsd,
      activeBinId: args.activeBinId,
      lowerBinId,
      upperBinId,
      rangeHalfWidthBins: (upperBinId - lowerBinId) / 2,
      binStep: args.binStep,
    });
  const estimatedFeesUsd =
    args.fees24hUsd * feeShareForRange(args.newLowerBinId, args.newUpperBinId) * args.holdingDays;
  const currentEstimatedFeesUsd =
    args.fees24hUsd *
    feeShareForRange(args.currentLowerBinId, args.currentUpperBinId) *
    args.holdingDays;
  if (!Number.isFinite(estimatedFeesUsd) || !Number.isFinite(currentEstimatedFeesUsd)) {
    return {
      estimatedFeesUsd: 0,
      currentEstimatedFeesUsd: 0,
      estimatedCostUsd,
      netBenefitUsd: -estimatedCostUsd,
      source: "pool-heuristic",
      holdingDays: args.holdingDays,
    };
  }
  return {
    estimatedFeesUsd,
    currentEstimatedFeesUsd,
    estimatedCostUsd,
    netBenefitUsd: estimatedFeesUsd - currentEstimatedFeesUsd - estimatedCostUsd,
    source: "pool-heuristic",
    holdingDays: args.holdingDays,
  };
}

/** Metadata writes from the executor paths: some test mocks omit
 * setMetadata, so guard before calling — a metadata write must never fail an
 * ENTER/EXIT. */
export const persistMetadataIfSupported = (
  db: DbApi,
  key: string,
  value: string,
): Effect.Effect<void, never> =>
  db.setMetadata != null
    ? db.setMetadata(key, value).pipe(Effect.catch(() => Effect.void))
    : Effect.void;

export interface HarvestGateConfig {
  readonly harvestMinNetUsd?: number;
  readonly harvestMaxCostPct?: number;
  readonly harvestTxCostUsdEst?: number;
}

/** Outcome of the economic harvest gate (claim vs skip). */
export interface HarvestGateDecision {
  readonly approved: boolean;
  readonly reason: string;
}

export function evaluateHarvestGate(
  netUsd: number | null,
  config: HarvestGateConfig,
): HarvestGateDecision {
  const minNetUsd = config.harvestMinNetUsd ?? 0.02;
  const maxCostPct = config.harvestMaxCostPct ?? 0.15;
  const costUsd = config.harvestTxCostUsdEst ?? 0.001;
  if (netUsd == null) {
    // Fail CLOSED (was fail-open): unpriceable legs are exactly the thin
    // memecoin/runner pools where a blind claim tx can cost more than the
    // fees it chases, and skipping loses nothing — unswept fees still
    // credit at exit. The poll retries next cycle; once a price resolves
    // the claim proceeds. (A missing getClaimableFeesUsd method still
    // fails open at the call site: no read exists to be conservative with.)
    return {
      approved: false,
      reason:
        "[harvest-gate] pending USD unavailable — claim skipped this cycle (exit sweep still credits pending fees)",
    };
  }
  if (netUsd < minNetUsd) {
    return {
      approved: false,
      reason: `[harvest-gate] net $${netUsd.toFixed(4)} below floor $${minNetUsd} — claim skipped (poll backs off ≤1h; exit sweep still credits)`,
    };
  }
  if (costUsd > maxCostPct * netUsd) {
    return {
      approved: false,
      reason: `[harvest-gate] est cost $${costUsd} > ${maxCostPct * 100}% of net $${netUsd.toFixed(4)} — claim skipped (poll backs off ≤1h; exit sweep still credits)`,
    };
  }
  return {
    approved: true,
    reason: `[harvest-gate] net $${netUsd.toFixed(4)} clears floor $${minNetUsd} and est cost $${costUsd} ≤ ${maxCostPct * 100}% of net`,
  };
}

/**
 * Reward-claim rent floor: a claim may create up to two reward-token ATAs
 * (0.00203928 SOL rent each), so skip claims whose priced rewards do not
 * exceed that rent + the claim transaction fee. Prevents burning ~$0.61 in
 * ATA rent to realize $0.001 of farm rewards.
 */
export const REWARD_CLAIM_ATA_RENT_COUNT = 2;
export interface RewardClaimRentFloorDecision {
  readonly approved: boolean;
  readonly floorUsd: number;
  readonly reason: string;
}

export function evaluateRewardClaimRentFloor(
  pendingRewardsUsd: number | null,
  solPriceUsd: number,
  txCostUsd = 0.001,
): RewardClaimRentFloorDecision {
  if (
    !Number.isFinite(solPriceUsd) ||
    solPriceUsd <= 0 ||
    !Number.isFinite(txCostUsd) ||
    txCostUsd < 0
  ) {
    return {
      approved: false,
      floorUsd: Number.POSITIVE_INFINITY,
      reason:
        "[reward-claim-gate] SOL price/tx-cost unavailable — reward claim skipped (fail-closed)",
    };
  }
  const ataRentUsd = REWARD_CLAIM_ATA_RENT_COUNT * (ATA_RENT_EXEMPT_LAMPORTS / 1e9) * solPriceUsd;
  const floorUsd = ataRentUsd + txCostUsd;
  if (pendingRewardsUsd === null || !Number.isFinite(pendingRewardsUsd)) {
    return {
      approved: false,
      floorUsd,
      reason: `[reward-claim-gate] pending rewards USD unavailable — claim skipped (floor $${floorUsd.toFixed(4)} rent+tx)`,
    };
  }
  if (pendingRewardsUsd <= floorUsd) {
    return {
      approved: false,
      floorUsd,
      reason: `[reward-claim-gate] pending rewards $${pendingRewardsUsd.toFixed(4)} <= rent+tx floor $${floorUsd.toFixed(4)} — claim skipped`,
    };
  }
  return {
    approved: true,
    floorUsd,
    reason: `[reward-claim-gate] pending rewards $${pendingRewardsUsd.toFixed(4)} > rent+tx floor $${floorUsd.toFixed(4)}`,
  };
}

type PositionReconcileResult = {
  succeeded: boolean;
  unresolvedPoolAddresses: ReadonlySet<string>;
};

function toRiskPosition(pos: PositionRecord): Position {
  return {
    id: pos.positionId,
    poolAddress: pos.poolAddress,
    poolName: `${pos.tokenXSymbol}/${pos.tokenYSymbol}`,
    lowerBinId: pos.lowerBinId,
    upperBinId: pos.upperBinId,
    liquidityShares: 0n,
    depositedUsd: pos.depositedUsd,
    currentValueUsd: pos.currentValueUsd,
    unrealizedPnlUsd: pos.currentValueUsd - pos.depositedUsd,
    feesEarnedUsd: 0,
    openedAt: pos.timestamp,
  };
}

/** Bins-fetch skip: a safety-rejected pool with no held positions needs no bins,
 * snapshot, or metrics (saves 1-2 Solana RPC per rejected pool). Held-position
 * pools still fetch bins so protective exits keep running. */
export function isSafetyBinsSkippable(
  trackedPositions: Map<string, PositionRecord>,
  poolAddress: string,
  safetyRejected: boolean,
): boolean {
  return safetyRejected && positionsForPool(trackedPositions, poolAddress).length === 0;
}

/** All tracked positions on a pool — a pool may hold several (tight+wide pairs). */
export function positionsForPool(
  trackedPositions: Map<string, PositionRecord>,
  poolAddress: string,
): PositionRecord[] {
  const out: PositionRecord[] = [];
  for (const pos of trackedPositions.values()) {
    if (pos.poolAddress === poolAddress) out.push(pos);
  }
  return out;
}

/** Mean age of tracked positions in minutes (0 when none open). */
export function avgTrackedPositionAgeMin(
  trackedPositions: Map<string, PositionRecord>,
  now: number,
): number {
  if (trackedPositions.size === 0) return 0;
  let totalMs = 0;
  for (const pos of trackedPositions.values()) totalMs += now - pos.timestamp;
  return totalMs / trackedPositions.size / 60_000;
}

/**
 * Idle-redeploy confidence (P2 3654054423 + follow-up 3655288403): repo
 * doctrine (AGENTS.md §decision-loop) gives a modeled/fabricated fee/IL ratio
 * NO vote in an ENTER gate in EITHER direction. gecko candidates reach the pass
 * with feeIlRatioKnown=false (their fee figure is a binStep base-rate MODEL on
 * real volume), so the fee term is applied ONLY when the ratio is measured
 * (datapi) — exactly how weightedEntryScore drops its fee term when
 * feeIlRatioKnown is false. A modeled ratio can neither RAISE nor LOWER
 * redeploy confidence.
 *
 * An absent fee signal must neither HELP nor BLOCK a qualified candidate. A
 * flat fail-closed 0.5 sat below the default CONFIDENCE_THRESHOLD=0.65 and
 * rejected EVERY gecko candidate (gecko qualifies on measured volume/TVL +
 * on-chain bin utilization, never on fees). So when fee/IL is unknown the
 * confidence is derived from the signals that ARE known — measured volume
 * authenticity and on-chain bin utilization — while the modeled fee stays
 * silent. Known signals vote; the modeled fee does not.
 */
export function computeIdleRedeployConfidence(args: {
  readonly feeIlRatio: number;
  readonly feeIlRatioKnown: boolean;
  readonly volumeAuthenticity: number;
  readonly volumeAuthenticityKnown: boolean;
  readonly binUtilization: number;
  readonly binUtilizationKnown: boolean;
}): number {
  if (args.feeIlRatioKnown) {
    return Math.min(0.5 + args.feeIlRatio * 0.05, 0.85);
  }
  let confidence = 0.5;
  if (args.volumeAuthenticityKnown) {
    confidence += 0.1 + Math.max(0, args.volumeAuthenticity - 0.8) * 0.25;
  }
  if (args.binUtilizationKnown) {
    confidence += 0.05 + args.binUtilization * 0.1;
  }
  return Math.min(Math.max(confidence, 0), 0.85);
}

/**
 * A pool that passed this cycle's ENTER candidate conditions + weighted entry
 * score in-pool but whose normal ENTER did not consume the slot — eligible
 * for the opt-in idle-capital redeploy pass after the pools loop. The pass
 * re-runs evaluatePerPoolAllocation and the full risk tail verbatim before
 * executing, so the candidate record carries no authority to bypass anything;
 * it only seeds the pass's score-ranked choice.
 */
interface IdleRedeployCandidate {
  readonly poolAddress: string;
  readonly pool: PoolState;
  readonly metrics: PoolMetrics;
  readonly entryScore: number;
  readonly feeIlRatio: number;
  /**
   * The size the normal conservative path chose (or proposed) for this pool.
   * Mutable on purpose: when the normal ENTER for the pool actually executes,
   * the in-slot tail overwrites this with the FINAL executed size
   * (post-overlay, post-risk-adjustment) so the widened-size guard compares
   * against the position really opened, not a stale pre-overlay figure
   * (follow-up 3655404934). Candidates whose pool did not enter keep the
   * pre-computed size.
   */
  normalEntrySizeUsd: number;
  readonly volatilityStddev: number;
  readonly netDriftBins: number;
  /** Bear-lane TA carry (captured at vetting time; redeploy re-derives shape/dip from these). */
  readonly taAthProximity?: number | null | undefined;
  readonly taAtSupport?: boolean | undefined;
  readonly taDip?: TaEntryDip | null | undefined;
}

/**
 * The position a decision acts on. Explicit positionId wins; an untargeted
 * decision resolves to the pool's position only when exactly one exists —
 * with several, ambiguity fails closed (undefined) rather than hitting the
 * wrong row.
 */
function resolveTargetPosition(
  trackedPositions: Map<string, PositionRecord>,
  decision: AgentDecision,
): PositionRecord | undefined {
  if (decision.positionId !== undefined) {
    const position = trackedPositions.get(decision.positionId);
    return position?.poolAddress === decision.poolAddress ? position : undefined;
  }
  const poolPositions = positionsForPool(trackedPositions, decision.poolAddress);
  return poolPositions.length === 1 ? poolPositions[0] : undefined;
}

function pendingMutationPosition(
  trackedPositions: Map<string, PositionRecord>,
  decision: AgentDecision,
): PositionRecord | undefined {
  if (decision.action !== "EXIT" && decision.action !== "REBALANCE") return undefined;
  const target = resolveTargetPosition(trackedPositions, decision);
  return target?.closePendingVerificationAt != null ? target : undefined;
}

/** On-chain position identity from either reconcile source (chain or Data API). */
interface ReconcilablePosition {
  readonly poolAddress: string;
  readonly positionPubKey: string;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
}

type RangedReconcilablePosition = ReconcilablePosition & {
  readonly lowerBinId: number;
  readonly upperBinId: number;
};

/** Reconcile wallet address (null = walletless; reconcile degrades to success). */
function resolveReconcileWallet(adapter: AdapterApi): string | null | undefined {
  if (!adapter.hasWallet()) return null;
  return adapter.getWalletAddress();
}

/**
 * Chain-only external-close resolution. A Data API feed must never drive a
 * close: a stale/partial crawl would falsely mark a live position as absent.
 * The ledger row is retained with unknown realized PnL for forensics.
 */
function pruneExternallyClosedPositions(
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  onChainByPubkey: ReadonlyMap<string, ReconcilablePosition>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    for (const [positionId, pos] of trackedPositions) {
      if (pos.positionPubKey && !onChainByPubkey.has(pos.positionPubKey)) {
        console.warn(
          `Reconciling: position ${positionId} on ${pos.poolAddress} no longer on-chain — closing ledger without realized PnL`,
        );
        const closed = yield* closeExternallyAbsent(db, pos, "cycle");
        if (!closed) continue;
        trackedPositions.delete(positionId);
        yield* memory
          .upsert({
            category: "warning",
            content: `Position ${positionId} on ${pos.poolAddress} was closed externally (e.g. via Solscan/Meteora UI). Removed from tracking.`,
            poolAddress: pos.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));
      }
    }
  });
}

function saveCloseResolutionEvent(
  db: DbApi,
  pos: PositionRecord,
  resolution: "chain_absent" | "chain_present",
  source: "cycle" | "pending",
): Effect.Effect<boolean, never> {
  return db
    .savePositionEvent({
      id: randomUUID(),
      poolAddress: pos.poolAddress,
      positionPubKey: pos.positionPubKey,
      positionId: pos.positionId,
      event: "EXIT_ATTEMPT",
      valueUsd: null,
      feesUsd: null,
      price: null,
      metadata: {
        phase: resolution === "chain_absent" ? "resolution_attempt" : "resolution",
        resolution,
        source,
        ...(resolution === "chain_absent"
          ? { realizedPnlUsd: null, pricing: "unresolved" }
          : undefined),
      },
      createdAt: Date.now(),
    })
    .pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
}

/** Preserve the ledger when an authoritative chain read proves the account absent. */
function closeExternallyAbsent(
  db: DbApi,
  pos: PositionRecord,
  source: "cycle" | "pending",
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    const recorded = yield* saveCloseResolutionEvent(db, pos, "chain_absent", source);
    if (!recorded) return false;
    return yield* db.closePosition(pos.positionId, null).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
  });
}

function resolvePendingCloses(
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  onChainByPubkey: ReadonlyMap<string, ReconcilablePosition>,
  pendingIds: readonly string[],
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    for (const positionId of pendingIds) {
      const pos = yield* db.getPosition(positionId).pipe(Effect.catch(() => Effect.succeed(null)));
      if (pos === null || pos.positionPubKey === null) continue;
      if (onChainByPubkey.has(pos.positionPubKey)) {
        const restored = { ...pos, closePendingVerificationAt: null };
        const saved = yield* db.savePosition(restored).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!saved) continue;
        const cleared = yield* db.clearClosePendingVerification(positionId).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!cleared) continue;
        trackedPositions.set(positionId, restored);
        yield* saveCloseResolutionEvent(db, pos, "chain_present", "pending");
        continue;
      }
      const closed = yield* closeExternallyAbsent(db, pos, "pending");
      if (!closed) continue;
      trackedPositions.delete(positionId);
      yield* memory
        .upsert({
          category: "warning",
          content: `Pending close for ${positionId} resolved from an authoritative chain read: position is absent.`,
          poolAddress: pos.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
    }
  });
}

/**
 * Range-sync for one tracked position — chain-only (source authority). A
 * tracked position whose on-chain range moved under the same pubkey is
 * synced back to the real range instead of deciding on stale bins. On the
 * Data API path the range is never mutated from a third-party view.
 */
function syncDriftedPositionRange(
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  tracked: PositionRecord,
  onChainPos: ReconcilablePosition,
  source: "chain" | "datapi",
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (source !== "chain") return;
    if (onChainPos.lowerBinId === null || onChainPos.upperBinId === null) return;
    if (
      tracked.lowerBinId === onChainPos.lowerBinId &&
      tracked.upperBinId === onChainPos.upperBinId
    ) {
      return;
    }
    console.warn(
      `Reconciling: position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} range drifted on-chain (${tracked.lowerBinId}-${tracked.upperBinId} → ${onChainPos.lowerBinId}-${onChainPos.upperBinId}) — syncing record`,
    );
    const updated: PositionRecord = {
      ...tracked,
      lowerBinId: onChainPos.lowerBinId,
      upperBinId: onChainPos.upperBinId,
    };
    trackedPositions.set(onChainPos.positionPubKey, updated);
    yield* persist(`savePosition ${updated.positionId}`, db.savePosition(updated));
    yield* memory
      .upsert({
        category: "warning",
        content: `Position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} range synced to on-chain state (${onChainPos.lowerBinId}-${onChainPos.upperBinId}).`,
        poolAddress: onChainPos.poolAddress,
      })
      .pipe(Effect.catch(() => Effect.void));
  });
}

/** Stored symbol rewritten only when it is a mint-prefix fallback and the
 *  resolved symbol is a real one (mirrors the CLI enrichment rule). */
function resolvedSymbolOrStored(stored: string, resolved: string, mint: string): string {
  if (!isMintPrefixSymbol(stored, mint)) return stored;
  return isMintPrefixSymbol(resolved, mint) ? stored : resolved;
}

/** A mint-prefix fallback is exactly 4 chars (`mint.slice(0, 4)`). */
function hasPotentialPrefixSymbol(pos: PositionRecord): boolean {
  return pos.tokenXSymbol.length === 4 || pos.tokenYSymbol.length === 4;
}

/**
 * Symbol rewrite for one tracked position: a symbol snapshotted at adoption
 * time as a mint prefix (`6GmA…`) is never rewritten by range sync, so the
 * row stays prefix-invisible forever. When either stored symbol could be a
 * prefix, fetch the pool once (deduped per reconcile via `poolCache`), verify
 * against the pool's mints, and persist the resolved symbols onto the current
 * tracked record (preserving any range sync applied just before).
 */
function syncPrefixSymbols(
  adapter: AdapterApi,
  db: DbApi,
  trackedPositions: Map<string, PositionRecord>,
  tracked: PositionRecord,
  poolCache: Map<string, PoolState | null>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (!hasPotentialPrefixSymbol(tracked)) return;
    let pool = poolCache.get(tracked.poolAddress);
    if (pool === undefined) {
      pool = yield* adapter
        .getPoolState(tracked.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      poolCache.set(tracked.poolAddress, pool);
    }
    if (pool === null) return;
    const key = trackedPositions.has(tracked.positionId)
      ? tracked.positionId
      : (tracked.positionPubKey ?? tracked.positionId);
    const current = trackedPositions.get(key) ?? tracked;
    const tokenXSymbol = resolvedSymbolOrStored(
      current.tokenXSymbol,
      pool.tokenXSymbol,
      pool.tokenX,
    );
    const tokenYSymbol = resolvedSymbolOrStored(
      current.tokenYSymbol,
      pool.tokenYSymbol,
      pool.tokenY,
    );
    if (tokenXSymbol === current.tokenXSymbol && tokenYSymbol === current.tokenYSymbol) return;
    console.warn(
      `Reconciling: position ${current.positionId} on ${current.poolAddress} token symbols rewritten from mint-prefix (${current.tokenXSymbol}/${current.tokenYSymbol} → ${tokenXSymbol}/${tokenYSymbol})`,
    );
    const updated: PositionRecord = { ...current, tokenXSymbol, tokenYSymbol };
    trackedPositions.set(key, updated);
    yield* persist(`savePosition ${updated.positionId}`, db.savePosition(updated));
  });
}

/** Pubkeys already warned about as unadopted external positions this process,
 *  so the adoption-disabled skip does not warn + memory-spam every cycle. */
const unadoptedExternalWarnedPubkeys = new Set<string>();

/** External-position adoption decision: any-pool adoption
 *  (`RECONCILE_ADOPT_EXTERNAL_POSITIONS`, default on) or a scan-set pool —
 *  but NEVER in paper mode, where a wallet key must not leak live chain
 *  positions into the paper book even on scan-set pools. */
function shouldAdoptExternalPosition(
  adoptExternalPositions: boolean,
  poolInScanSet: boolean,
  paperMode = false,
): boolean {
  return !paperMode && (adoptExternalPositions || poolInScanSet);
}

/** One-time-per-pubkey warning (+ memory entry) for an external position
 *  skipped because adoption is disabled and its pool is outside the scan set. */
function reportUnadoptedExternalPosition(
  memory: MemoryApi,
  onChainPos: ReconcilablePosition,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (unadoptedExternalWarnedPubkeys.has(onChainPos.positionPubKey)) return;
    addBoundedSet(unadoptedExternalWarnedPubkeys, onChainPos.positionPubKey, MAX_WARNED_POOLS);
    console.warn(
      `Reconciling: skipping external position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} (pool not in scan set and RECONCILE_ADOPT_EXTERNAL_POSITIONS=false) — not adding to tracking`,
    );
    yield* memory
      .upsert({
        category: "warning",
        content: `External position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} skipped during reconcile: pool not in scan set and RECONCILE_ADOPT_EXTERNAL_POSITIONS=false.`,
        poolAddress: onChainPos.poolAddress,
      })
      .pipe(Effect.catch(() => Effect.void));
  });
}

/**
 * Adopt one newly discovered on-chain position (on a scan-set pool, or on any
 * pool when external adoption is on; tombstoned reaped-empty ghosts stay
 * excluded until the bound lapses).
 */
function discoverExternalPosition(
  adapter: AdapterApi,
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  unresolvedPoolAddresses: Set<string>,
  onChainPos: RangedReconcilablePosition,
  adoptedOutsideScanSet: boolean,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    // Never re-admit an account the engine already reaped as empty-on-chain
    // (rent reclaim may have failed, leaving the ghost account in the
    // wallet's on-chain set). Without this guard, reconcile would re-discover
    // the phantom row every cycle -> pointless EXIT -> reap churn. Bounded so
    // a later legitimate refill of the same account is eventually re-admitted.
    const reapTombstone = yield* db
      .getMetadata(`reaped_empty:${onChainPos.positionPubKey}`)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (reapTombstone !== null && Date.now() < Number(reapTombstone)) {
      console.warn(
        `Reconciling: skipping re-admission of reaped-empty position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} (ghost on-chain account)`,
      );
      return;
    }
    console.warn(
      adoptedOutsideScanSet
        ? `Reconciling: adopted external position ${onChainPos.positionPubKey} in ${onChainPos.poolAddress} (pool not in scan set) — adding to tracking`
        : `Reconciling: discovered external position ${onChainPos.positionPubKey} in ${onChainPos.poolAddress} — adding to tracking`,
    );
    const pool = yield* adapter.getPoolState(onChainPos.poolAddress).pipe(
      Effect.catch((err) => {
        console.error("Reconcile: failed to fetch pool state for external position", {
          pool: onChainPos.poolAddress,
          err: String(err),
        });
        unresolvedPoolAddresses.add(onChainPos.poolAddress);
        return Effect.succeed(null);
      }),
    );
    if (!pool) return;
    const pos: PositionRecord = {
      positionId: onChainPos.positionPubKey,
      poolAddress: onChainPos.poolAddress,
      positionPubKey: onChainPos.positionPubKey,
      depositedUsd: 0,
      currentValueUsd: 0,
      tokenXSymbol: pool.tokenXSymbol,
      tokenYSymbol: pool.tokenYSymbol,
      tokenXMint: pool.tokenX,
      tokenYMint: pool.tokenY,
      activeBinId: pool.activeBinId,
      lowerBinId: onChainPos.lowerBinId,
      upperBinId: onChainPos.upperBinId,
      timestamp: Date.now(),
      outOfRangeSince: null,
      oorCycleCount: 0,
      lastFeeClaimAt: Date.now(),
      trailingStopThreshold: null,
      highestValueUsd: null,
      lastRebalanceAt: 0,
      paperExitedAt: null,
      entrySignalTimestamp: null,
      entrySignalSnapshotId: null,
      entryPriceUsd: null,
      entryAmountXUsd: null,
      entryAmountYUsd: null,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      closedAt: null,
      realizedPnlUsd: null,
      // Discovered external position: no ENTER was ours, so the entry SOL
      // price is unknown (NULL) and realizedPnlSol will stay null at close.
      entrySolPriceUsd: null,
      realizedPnlSol: null,
    };
    trackedPositions.set(onChainPos.positionPubKey, pos);
    yield* persist(`savePosition ${pos.positionId}`, db.savePosition(pos));
    yield* memory
      .upsert({
        category: "warning",
        content: `External position ${onChainPos.positionPubKey} detected in ${onChainPos.poolAddress} and added to tracking.`,
        poolAddress: onChainPos.poolAddress,
      })
      .pipe(Effect.catch(() => Effect.void));
  });
}

function reconcileUntrackedPosition(
  adapter: AdapterApi,
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  unresolvedPoolAddresses: Set<string>,
  watchedPoolSet: ReadonlySet<string>,
  adoptExternalPositions: boolean,
  onChainPos: ReconcilablePosition,
  paperMode = false,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const lowerBinId = onChainPos.lowerBinId;
    const upperBinId = onChainPos.upperBinId;
    if (lowerBinId === null || upperBinId === null) {
      unresolvedPoolAddresses.add(onChainPos.poolAddress);
      console.warn(
        `Reconciling: position ${onChainPos.positionPubKey} on ${onChainPos.poolAddress} exists but its range is unknown — skipping adoption and holding the pool unresolved`,
      );
      return;
    }
    const rangedOnChainPos: RangedReconcilablePosition = {
      ...onChainPos,
      lowerBinId,
      upperBinId,
    };
    const poolInScanSet = watchedPoolSet.has(onChainPos.poolAddress);
    if (shouldAdoptExternalPosition(adoptExternalPositions, poolInScanSet, paperMode)) {
      yield* discoverExternalPosition(
        adapter,
        db,
        memory,
        trackedPositions,
        unresolvedPoolAddresses,
        rangedOnChainPos,
        !poolInScanSet,
      );
      return;
    }
    yield* reportUnadoptedExternalPosition(memory, onChainPos);
  });
}

export function reconcilePositions(
  adapter: AdapterApi,
  db: DbApi,
  memory: MemoryApi,
  trackedPositions: Map<string, PositionRecord>,
  poolsToScan: ReadonlyArray<string>,
  adoptExternalPositions = true,
  paperMode = false,
): Effect.Effect<PositionReconcileResult> {
  return Effect.gen(function* () {
    const walletAddress = resolveReconcileWallet(adapter);
    if (!walletAddress) {
      return { succeeded: true, unresolvedPoolAddresses: new Set<string>() };
    }

    const onChainPositions = yield* adapter.getAllWalletPositions(walletAddress).pipe(
      Effect.catch((err) => {
        console.error("Reconcile: failed to fetch on-chain positions — falling back to Data API", {
          err: String(err),
        });
        return Effect.succeed(null);
      }),
    );

    // Chain is authoritative. When the aggregate on-chain position read fails
    // (e.g. Helius 429 under load), fall back to the keyless Meteora Data API
    // crawl — but in ADD-ONLY mode: the Data API is a delayed third-party view
    // that can lag/omit a position, so it may discover new external positions
    // but must NEVER remove or range-sync an existing tracked position.
    let reconcilablePositions = onChainPositions;
    let source: "chain" | "datapi" = "chain";
    if (onChainPositions === null && adapter.getWalletPositionsFromDatapi) {
      reconcilablePositions = yield* adapter.getWalletPositionsFromDatapi(walletAddress).pipe(
        Effect.catch((err) => {
          console.error("Reconcile: Data API fallback also failed — skipping", {
            err: String(err),
          });
          return Effect.succeed(null);
        }),
      );
      if (reconcilablePositions !== null) source = "datapi";
    }

    if (reconcilablePositions === null) {
      return {
        succeeded: false,
        unresolvedPoolAddresses: new Set(poolsToScan),
      };
    }

    // Match by position identity, not pool: a pool can hold several positions
    // (tight+wide pairs), so per-pool matching would conflate siblings.
    const onChainByPubkey = new Map(reconcilablePositions.map((p) => [p.positionPubKey, p]));
    const watchedPoolSet = new Set(poolsToScan);
    const unresolvedPoolAddresses = new Set<string>();

    // Chain-only close resolution. A Data API feed may discover positions but
    // must never close or remove one from a stale or partial crawl.
    if (source === "chain") {
      const pendingIds = yield* db
        .getPendingCloseVerificationPositions()
        .pipe(Effect.catch(() => Effect.succeed([])));
      yield* resolvePendingCloses(db, memory, trackedPositions, onChainByPubkey, pendingIds);
      yield* pruneExternallyClosedPositions(db, memory, trackedPositions, onChainByPubkey);
    }

    const symbolPoolCache = new Map<string, PoolState | null>();
    for (const onChainPos of reconcilablePositions) {
      const tracked = trackedPositions.get(onChainPos.positionPubKey);
      if (tracked) {
        // # Range-sync loop — chain-only (source authority). A tracked position
        // whose on-chain range moved under the same pubkey (e.g. an
        // externally-executed rebalance, or an atomic rebalance whose
        // confirmation errored after landing) is synced back to the real range
        // instead of deciding on stale bins. On the Data API path we do NOT
        // mutate a tracked position's range from a possibly-stale third-party
        // view — the chain read is the only authority that adjusts it.
        yield* syncDriftedPositionRange(db, memory, trackedPositions, tracked, onChainPos, source);
        // Mint-prefix symbols snapshotted at adoption are rewritten from the
        // pool's current mints/symbols (pool state is adapter-fetched, so this
        // is safe on either reconcile source).
        yield* syncPrefixSymbols(adapter, db, trackedPositions, tracked, symbolPoolCache);
        continue;
      }
      yield* reconcileUntrackedPosition(
        adapter,
        db,
        memory,
        trackedPositions,
        unresolvedPoolAddresses,
        watchedPoolSet,
        adoptExternalPositions,
        onChainPos,
        paperMode,
      );
    }

    return { succeeded: true, unresolvedPoolAddresses };
  });
}

// ─── Build the dependency layer ──────────────────────────────────────────────

type AllServices =
  | ConfigService
  | AdapterService
  | StrategyService
  | MemoryService
  | RiskService
  | BlacklistService
  | AuditService
  | ScreenerService
  | DbService
  | RevenueConfigService
  | AgentStateService
  | HttpStatusServerService
  | EntryPrepService
  | MeteoraDatapiService
  | GeckoTerminalService
  | DexScreenerService
  | RaydiumMarketService
  | OrcaMarketService
  | PythPriceService
  | AlertService
  | CopySignalService;

function screenerLayerConfig(cfg?: AppConfig): ScreenerConfig {
  return {
    minTvlUsd: cfg?.discoveryMinTvlUsd ?? 1_000_000,
    minFeeRatio: cfg?.discoveryMinFeeRatio ?? 1.5,
    volumeAuthThreshold: cfg?.volumeAuthThreshold ?? 0.7,
    minBinUtilization: cfg?.minBinUtilization ?? 0.3,
  };
}

/** Micro-capital SOL-budget values resolved once from config (defaults = constants). */
function resolveMicroSolConfig(cfg: AppConfig) {
  return {
    minEntryLamports: BigInt(cfg.solMinEntryLamports ?? 180_000_000),
    gasReserveLamports: BigInt(cfg.solGasReserveLamports ?? 20_000_000),
    wrapBufferLamports: BigInt(cfg.solWrapBufferLamports ?? 50_000_000),
    entrySizeFloorUsd: cfg.entrySizeFloorUsd ?? ENTRY_SIZE_FLOOR_USD,
    expectedProfitMinNetUsd: cfg.expectedProfitMinNetUsd ?? 0,
  };
}

function riskLayerConfig(cfg?: AppConfig): RiskConfig {
  const {
    confidenceThreshold = 0.65,
    maxRebalanceRangeBins = 50,
    stopLossPct = 0.15,
    maxPerPoolAllocationPct = 0.4,
    maxPositionsPerPool = 2,
    entrySizeFloorUsd,
  } = cfg ?? {};
  return {
    confidenceThreshold,
    maxRebalanceRangeBins,
    stopLossPct,
    maxPerPoolAllocationPct,
    maxPositionsPerPool,
    entrySizeFloorUsd,
  };
}

/** Agent-state snapshot layer (proposal queue itself is DB-backed). */
function buildAgentStateLayer(): Layer.Layer<AgentStateService, never, never> {
  return AgentStateMutable().layer;
}

/** HTTP status layer: live server on a configured port, inert stub otherwise. */
function resolveHttpLayer(
  cfg: AppConfig | undefined,
  agentStateLayer: Layer.Layer<AgentStateService, never, never>,
): Layer.Layer<HttpStatusServerService, never, never> {
  if (cfg && cfg.agentHttpPort > 0) {
    return Layer.provide(HttpStatusServerLive(cfg), agentStateLayer);
  }
  return Layer.succeed(HttpStatusServerService, {
    start: () => Effect.void,
    stop: () => Effect.void,
  });
}

export function buildLayer(cfg?: AppConfig): Layer.Layer<AllServices, never, never> {
  const dbLayer = DbLive(cfg?.sqliteDbPath);
  const configLayer = ConfigLive;

  const adapter = Layer.provide(AdapterLive, Layer.merge(configLayer, dbLayer));
  const memory = Layer.provide(MemoryLive, dbLayer);
  const audit = Layer.provide(AuditLive, dbLayer);
  const meteoraDatapi = Layer.provide(MeteoraDatapiLive, configLayer);
  // Available-but-unconsumed: PythPriceLive exposes USD prices through the
  // PythPriceService Tag; no decision/risk code reads it yet (follow-up).
  const pythPrice = Layer.provide(PythPriceLive, configLayer);

  const screenerDeps = Layer.merge(adapter, StrategyLive);
  const screener = Layer.provide(ScreenerLive(screenerLayerConfig(cfg)), screenerDeps);

  const risk = RiskLive(riskLayerConfig(cfg));
  const blacklist = BlacklistLive({
    deployerBlacklistPath: cfg?.deployerBlacklistPath ?? "./engine/data/deployer-blacklist.json",
    tokenBlacklistPath: cfg?.tokenBlacklistPath ?? "./engine/data/token-blacklist.json",
  });

  const revenueConfigDeps = Layer.merge(dbLayer, configLayer);
  const revenueConfig = Layer.provide(RevenueConfigServiceLive, revenueConfigDeps);

  const entryPrepDeps = Layer.merge(Layer.merge(adapter, configLayer), dbLayer);
  const entryPrep = Layer.provide(EntryPrepLive, entryPrepDeps);

  const merged = Layer.merge(adapter, StrategyLive);
  const merged2 = Layer.merge(merged, dbLayer);
  const merged3 = Layer.merge(merged2, memory);
  const merged4 = Layer.merge(merged3, risk);
  const merged5 = Layer.merge(merged4, blacklist);
  const merged6 = Layer.merge(merged5, audit);
  const merged7 = Layer.merge(merged6, screener);
  const merged8 = Layer.merge(merged7, configLayer);
  const merged11 = Layer.merge(merged8, revenueConfig);
  const merged11a = Layer.merge(merged11, entryPrep);
  const merged11b = Layer.merge(merged11a, meteoraDatapi);
  const merged11c = Layer.merge(merged11b, GeckoTerminalLive);
  const merged11d = Layer.merge(merged11c, DexScreenerLive);
  const raydiumMarket = Layer.provide(RaydiumMarketLive, configLayer);
  const merged11e = Layer.merge(merged11d, raydiumMarket);
  const orcaMarket = Layer.provide(OrcaMarketLive, configLayer);
  const merged11e2 = Layer.merge(merged11e, orcaMarket);
  const merged11f = Layer.merge(merged11e2, pythPrice);

  const agentStateLayer = buildAgentStateLayer();

  const httpLayer = resolveHttpLayer(cfg, agentStateLayer);

  const merged13 = Layer.merge(merged11f, agentStateLayer);
  const merged15 = Layer.merge(merged13, httpLayer);

  const alertDeps = Layer.merge(dbLayer, configLayer);
  const alertLayer = Layer.provide(AlertLive, alertDeps);
  const merged16 = Layer.merge(merged15, alertLayer);
  const copySignalLayer = Layer.provide(CopySignalLive, configLayer);
  const merged17 = Layer.merge(merged16, copySignalLayer);

  return merged17;
}

/**
 * Which token legs should be rug-blocked after a position closed at a
 * catastrophic realized loss. Returns only the NON-stable legs: a rug blocks
 * the rugged token, never the base (stablecoin/SOL) leg it was paired with, so
 * a drained token cannot lock USDC/SOL out of every other pool on the market.
 */
function rugBlockMints(input: {
  readonly realizedPnlUsd: number | null;
  readonly depositedUsd: number;
  readonly rugExitLossPct: number;
  readonly stablecoinMints: ReadonlySet<string> | undefined;
  readonly tokenX: string | undefined;
  readonly tokenY: string | undefined;
}): ReadonlyArray<string> {
  const { realizedPnlUsd, depositedUsd, rugExitLossPct } = input;
  if (realizedPnlUsd === null || depositedUsd <= 0) return [];
  if (-realizedPnlUsd / depositedUsd < rugExitLossPct) return [];
  const isStable = (mint: string) =>
    mint === SOL_MINT || (input.stablecoinMints?.has(mint) ?? false);
  return [input.tokenX, input.tokenY].filter(
    (mint): mint is string => mint !== undefined && mint !== "" && !isStable(mint),
  );
}

// ─── Paper execution ─────────────────────────────────────────────────────────

/** Paper-execution dependency and pool shapes (mirrors executePaper's contract). */
type PaperExecDeps = Parameters<typeof executePaper>[0];
type PaperExecPool = Parameters<typeof executePaper>[2];
/** Minimal pool snapshot execution/bookkeeping needs (paper + live share the shape). */
type DecisionExecPool = PaperExecPool;

function clearSolBidFillMarkerIfResearch(
  deps: PaperExecDeps,
  positionId: string,
): Effect.Effect<void, never> {
  return deps.solBidResearch === true
    ? persistMetadataIfSupported(deps.db, solBidFillMetadataKey(positionId), "")
    : Effect.void;
}

/**
 * Execution pool for a decision. Cross-pool rotation EXITs are emitted while
 * evaluating the candidate pool, so they must resolve the incumbent pool's
 * snapshot — never the candidate's mints/price — or settlement attribution and
 * rug blocks target the wrong tokens. Same-pool decisions reuse the current
 * pool; cross-pool EXIT fetches the incumbent snapshot and falls back to the
 * tracked position's identity (no wrong-pool mints) on fetch failure.
 */
function resolveDecisionExecPool(
  adapter: AdapterApi,
  decision: AgentDecision,
  pos: PositionRecord | undefined,
  currentPool: DecisionExecPool,
  currentPoolAddress: string,
): Effect.Effect<DecisionExecPool, never> {
  if (decision.action !== "EXIT" || decision.poolAddress === currentPoolAddress) {
    return Effect.succeed(currentPool);
  }
  return adapter.getPoolState(decision.poolAddress, { skipStats: true }).pipe(
    Effect.map((targetPool) => ({
      activeBinId: targetPool.activeBinId,
      binStep: targetPool.binStep,
      tokenXSymbol: targetPool.tokenXSymbol,
      tokenYSymbol: targetPool.tokenYSymbol,
      tokenX: targetPool.tokenX,
      tokenY: targetPool.tokenY,
      tokenYPriceUsd: targetPool.tokenYPriceUsd,
      currentPrice: targetPool.currentPrice,
    })),
    Effect.catch(() =>
      Effect.succeed(
        pos !== undefined
          ? {
              activeBinId: pos.activeBinId,
              binStep: 0,
              tokenXSymbol: pos.tokenXSymbol,
              tokenYSymbol: pos.tokenYSymbol,
              currentPrice: pos.entryPriceUsd ?? 0,
            }
          : currentPool,
      ),
    ),
  );
}

/** Owner contract for the shared paper position-record builder. */
interface PaperPositionInput {
  readonly decision: AgentDecision;
  readonly pool: PaperExecPool;
  readonly positionId: string;
  readonly positionPubKey: string | null;
  readonly depositedUsd: number;
  readonly fullSizeUsd: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly entryStrategySpec: EntryStrategySpec;
  readonly entryDipOffsetBins?: number | undefined;
  /** Forced single-sided leg for a below-market dip band (quote Y). */
  readonly entrySingleSidedSide?: EntrySingleSidedSide | undefined;
  readonly signalTimestamp?: number | undefined;
  readonly signalSnapshotId?: number | undefined;
  readonly paperExitedAt?: number | null | undefined;
  /** SOL price at entry for SOL-denominated realized PnL (config price in paper). */
  readonly entrySolPriceUsd?: number | null | undefined;
}

/** Nullable-field normalizer: six lockstep `?? null` call sites below. */
function orNull<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

/** Entry-leg split USD: a forced dip band goes single-sided in its leg (Y), otherwise 50/50. */
interface PaperEntryLegUsd {
  readonly xUsd: number;
  readonly yUsd: number;
}
function paperEntryLegSplit(
  fullSizeUsd: number,
  entrySingleSidedSide: EntrySingleSidedSide | undefined,
): PaperEntryLegUsd {
  if (entrySingleSidedSide === "y") return { xUsd: 0, yUsd: fullSizeUsd };
  if (entrySingleSidedSide === "x") return { xUsd: fullSizeUsd, yUsd: 0 };
  return splitTwoSidedEntryLegsUsd(fullSizeUsd);
}

/** Launch-runner seed fields: set together on dip entries, null otherwise. */
interface PaperLaunchRunnerSeed {
  readonly runner: true | null;
  readonly steps: number | null;
  readonly anchorPrice: number | null;
}
function paperLaunchRunnerSeed(dipEntry: boolean, anchorPrice: number): PaperLaunchRunnerSeed {
  if (!dipEntry) return { runner: null, steps: null, anchorPrice: null };
  return { runner: true, steps: 0, anchorPrice };
}

function supportRangePlanMetadata(plan: SupportRangePlan): JsonValue {
  return {
    lowerBinId: plan.lowerBinId,
    upperBinId: plan.upperBinId,
    reason: plan.reason,
    targetLowerPct: plan.targetLowerPct,
    actualLowerDropPct: plan.actualLowerDropPct,
    actualUpperRisePct: plan.actualUpperRisePct,
    supportLevel: plan.supportLevel,
    supportSource: plan.supportSource,
    widened: plan.widened,
    extendedPeak: plan.extendedPeak,
    widthClamped: plan.widthClamped,
    widthBins: plan.widthBins,
    allocation: {
      basePct: plan.allocation.basePct,
      quotePct: plan.allocation.quotePct,
    },
  };
}

interface SupportRangeEventFields {
  readonly supportRange?: JsonValue;
}

function supportRangeEventFields(decision: AgentDecision): SupportRangeEventFields {
  if (decision.entrySupportRange === undefined) return {};
  return { supportRange: supportRangePlanMetadata(decision.entrySupportRange) };
}

interface SupportRangeMetadataWriteOutcome {
  readonly ok: boolean;
  readonly error: string | undefined;
}

/**
 * Strict metadata-first write for a paper support-range ENTER: durable before
 * the position row/cash mutation, and any write failure ABORTS the entry
 * (never leave a position without its lifecycle metadata). Metadata has no FK
 * and startup restores only position rows, so metadata-first is safe on crash.
 */
function persistSupportRangeEntryMetadataStrict(
  db: DbApi,
  decision: AgentDecision,
  positionId: string,
  entryPriceUsd: number,
): Effect.Effect<SupportRangeMetadataWriteOutcome, never> {
  if (decision.entrySupportRange === undefined) {
    return Effect.succeed({ ok: true, error: undefined });
  }
  if (db.setMetadata == null) {
    return Effect.succeed({
      ok: false,
      error: "[support-range] metadata writer unavailable — paper ENTER aborted",
    });
  }
  const key = supportRangeMetaKey(positionId);
  const value = serializeSupportRangeEntryMeta(
    buildSupportRangeEntryMeta(decision.entrySupportRange, entryPriceUsd),
  );
  return db.setMetadata(key, value).pipe(
    Effect.as({ ok: true, error: undefined } as const),
    Effect.catch((err) =>
      Effect.succeed({
        ok: false,
        error: `[support-range] metadata persist failed for ${positionId}: ${err instanceof Error ? err.message : String(err)} — paper ENTER aborted`,
      }),
    ),
  );
}

function persistSupportRangeEntryMetadata(
  db: DbApi,
  decision: AgentDecision,
  positionId: string,
  entryPriceUsd: number,
): Effect.Effect<void, never> {
  if (decision.entrySupportRange === undefined) return Effect.void;
  return persistMetadataIfSupported(
    db,
    supportRangeMetaKey(positionId),
    serializeSupportRangeEntryMeta(
      buildSupportRangeEntryMeta(decision.entrySupportRange, entryPriceUsd),
    ),
  );
}

function expectedProfitRangeHalfWidth(
  supportRangePlan: SupportRangePlan | null,
  symmetricHalfWidth: number,
): number {
  if (supportRangePlan === null) return symmetricHalfWidth;
  return (supportRangePlan.upperBinId - supportRangePlan.lowerBinId) / 2;
}

interface EntryExecutionBounds {
  readonly lowerBinId: number;
  readonly upperBinId: number;
}

function resolveEntryRangeForExecution(
  strategy: StrategyApi,
  entryRangeBounds: EntryExecutionBounds | undefined,
  activeBinId: number,
  binStep: number,
  entryRangeHalfWidth: number | undefined,
  entryDipOffsetBins: number | undefined,
): EntryExecutionBounds {
  if (entryRangeBounds !== undefined) return entryRangeBounds;
  return strategy.recommendBinRange(activeBinId, binStep, entryRangeHalfWidth, entryDipOffsetBins);
}

function supportRangeReasonSuffix(plan: SupportRangePlan): string {
  const support =
    plan.supportLevel === null
      ? ""
      : ` support=${plan.supportSource ?? "support"}:${plan.supportLevel.toFixed(6)}`;
  const peak = plan.extendedPeak ? " extended-peak" : "";
  const clamped = plan.widthClamped ? " width-capped" : "";
  return ` [support-range:${plan.reason} lower=-${(plan.actualLowerDropPct * 100).toFixed(1)}% upper=+${(plan.actualUpperRisePct * 100).toFixed(1)}%${support}${peak}${clamped}]`;
}

function normalEntryRangeReasonSuffix(
  supportRangePlan: SupportRangePlan | null,
  poolTaDip: TaEntryDip | null,
  tpRearmPlan: ReturnType<typeof planTpRearm> | null,
): string {
  if (supportRangePlan !== null) return supportRangeReasonSuffix(supportRangePlan);
  const taSuffix = poolTaDip !== null ? ` [ta-${poolTaDip.kind}]` : "";
  const tpSuffix = poolTaDip === null && tpRearmPlan !== null ? " [tp-rearm]" : "";
  return taSuffix + tpSuffix;
}

function applyNormalEntryRangeFields(
  decision: AgentDecision,
  supportRangePlan: SupportRangePlan | null,
  poolTaDip: TaEntryDip | null,
  tpRearmPlan: ReturnType<typeof planTpRearm> | null,
): void {
  if (supportRangePlan !== null) {
    decision.entrySupportRange = supportRangePlan;
    return;
  }
  if (poolTaDip !== null) {
    decision.entryDipOffsetBins = poolTaDip.dipOffsetBins;
    decision.entrySingleSidedSide = poolTaDip.singleSided ?? undefined;
    return;
  }
  if (tpRearmPlan !== null) {
    decision.entryDipOffsetBins = tpRearmPlan.dipOffsetBins;
    decision.entrySingleSidedSide = tpRearmPlan.singleSidedSide;
  }
}

/** Build a paper PositionRecord (single + ladder legs share every dip/shape rule). */
function makePaperPositionRecord(input: PaperPositionInput): PositionRecord {
  const { decision, pool } = input;
  const dipEntry = (input.entryDipOffsetBins ?? 0) !== 0;
  const legs = paperEntryLegSplit(input.fullSizeUsd, input.entrySingleSidedSide);
  const runnerSeed = paperLaunchRunnerSeed(dipEntry, pool.currentPrice);
  return {
    positionId: input.positionId,
    poolAddress: decision.poolAddress,
    positionPubKey: input.positionPubKey,
    depositedUsd: input.depositedUsd,
    currentValueUsd: input.depositedUsd,
    tokenXSymbol: pool.tokenXSymbol,
    tokenYSymbol: pool.tokenYSymbol,
    tokenXMint: pool.tokenX,
    tokenYMint: pool.tokenY,
    activeBinId: input.activeBinId,
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
    timestamp: Date.now(),
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: Date.now(),
    trailingStopThreshold: null,
    highestValueUsd: null,
    lastRebalanceAt: 0,
    paperExitedAt: orNull(input.paperExitedAt),
    entrySignalTimestamp: orNull(input.signalTimestamp),
    entrySignalSnapshotId: orNull(input.signalSnapshotId),
    entryPriceUsd: pool.currentPrice,
    entryAmountXUsd: legs.xUsd,
    entryAmountYUsd: legs.yUsd,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    closedAt: null,
    realizedPnlUsd: null,
    entrySolPriceUsd: solPriceOrNull(input.entrySolPriceUsd),
    realizedPnlSol: null,
    positionMode: orNull(decision.positionMode),
    tpLadderJson: orNull(decision.tpLadderJson),
    invalidationStopPrice: orNull(decision.invalidationStopPrice),
    launchRunner: runnerSeed.runner,
    launchRunnerSteps: runnerSeed.steps,
    launchRunnerAnchorPrice: runnerSeed.anchorPrice,
    // CLMM valuation anchor starts at the entry print: price, bin and value.
    // REBALANCE re-stamps it (executePaperRebalance) so re-centering a range
    // never re-prices the original deposit across new bins.
    valuationAnchorPriceUsd: pool.currentPrice,
    valuationAnchorBinId: input.activeBinId,
    valuationAnchorValueUsd: input.depositedUsd,
    valuationAnchorQuotePriceUsd: poolQuotePriceUsd(pool),
    entryDistribution: input.entryStrategySpec,
    redistributionAnchorBinId: input.activeBinId,
  };
}

/** Derived ladder halves (null = fall back to a single position). */
interface PaperLadderPlan {
  readonly halfSize: number;
  readonly tightHalf: number;
  readonly wideHalf: number;
}

/** Ladder range halves from operator widths (5-bin tight floor). */
interface LadderRangeHalves {
  readonly tightHalf: number;
  readonly wideHalf: number;
}
function ladderRangeHalves(
  halfWidth: number | undefined,
  tightMult: number | undefined,
  wideMult: number | undefined,
): LadderRangeHalves {
  return {
    tightHalf: Math.max(5, Math.round((halfWidth ?? 20) * (tightMult ?? 0.6))),
    wideHalf: Math.round((halfWidth ?? 20) * (wideMult ?? 1.6)),
  };
}

/** Ladder capacity: headroom for the tight+wide pair portfolio- and pool-wide. */
function ladderCapacityOk(deps: PaperExecDeps, poolCount: number): boolean {
  return (
    deps.trackedPositions.size + 2 <= (deps.maxOpenPositions ?? 3) &&
    poolCount + 2 <= (deps.maxPositionsPerPool ?? 2)
  );
}

/** Ladder eligibility + derived halves: tight harvests fees, wide survives chop. */
function paperLadderEligible(deps: PaperExecDeps): boolean {
  if (deps.ladderEnabled !== true) return false;
  // Research entries (and support-range entries with explicit asym bounds)
  // have validated single-band geometry; splitting into tight/wide legs would
  // change the hypothesis after validation.
  if (deps.entryRangeBounds !== undefined) return false;
  return deps.solBidResearch !== true && deps.solBidResearchExitSwapCostPct === undefined;
}

function paperLadderPlan(
  deps: PaperExecDeps,
  decision: AgentDecision,
  liveExited: PositionRecord | undefined,
): PaperLadderPlan | null {
  const sizeUsd = decision.positionSizeUsd ?? 0;
  const poolCount = positionsForPool(deps.trackedPositions, decision.poolAddress).length;
  if (
    !paperLadderEligible(deps) ||
    liveExited ||
    sizeUsd < 20 ||
    !ladderCapacityOk(deps, poolCount)
  ) {
    return null;
  }
  const halves = ladderRangeHalves(
    deps.entryRangeHalfWidth,
    deps.ladderTightMult,
    deps.ladderWideMult,
  );
  return { halfSize: sizeUsd / 2, tightHalf: halves.tightHalf, wideHalf: halves.wideHalf };
}

/** Lane identity stamped on ENTER events (normal lane has no positionMode). */
function strategyIdOf(pos: PositionRecord): string {
  return pos.positionMode ?? "normal";
}

/** Persist one paper ladder leg (record + baseline + ENTER event). */
function savePaperLadderLeg(
  deps: PaperExecDeps,
  decision: AgentDecision,
  pool: PaperExecPool,
  entryStrategySpec: EntryStrategySpec,
  signalTimestamp: number | undefined,
  signalSnapshotId: number | undefined,
  lowerBinId: number,
  upperBinId: number,
  halfSize: number,
  label: "tight" | "wide",
  pairId: string,
): Effect.Effect<string, never> {
  return Effect.gen(function* () {
    const pos = makePaperPositionRecord({
      decision,
      pool,
      positionId: `paper-${decision.poolAddress}-${randomUUID()}`,
      positionPubKey: null,
      depositedUsd: halfSize,
      fullSizeUsd: halfSize,
      activeBinId: pool.activeBinId,
      lowerBinId,
      upperBinId,
      entryStrategySpec,
      entryDipOffsetBins: deps.entryDipOffsetBins,
      entrySingleSidedSide: deps.entrySingleSidedSide,
      signalTimestamp,
      signalSnapshotId,
      entrySolPriceUsd: deps.solPriceUsd ?? null,
    });
    deps.trackedPositions.set(pos.positionId, pos);
    yield* persist(`savePosition ${pos.positionId}`, deps.db.savePosition(pos));
    deps.debitPaperCash?.(halfSize);
    if (pos.positionMode !== "launch") {
      yield* persistMetadataIfSupported(
        deps.db,
        `yieldbase:${pos.positionId}`,
        JSON.stringify({ entryAprPct: deps.entryAprPct ?? 0, at: Date.now() }),
      );
    }
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "ENTER",
        valueUsd: halfSize,
        feesUsd: null,
        price: pool.currentPrice,
        metadata: {
          upperBinId: pos.upperBinId,
          lowerBinId: pos.lowerBinId,
          strategySpec: entryStrategySpec,
          strategyId: strategyIdOf(pos),
          ladder: label,
          pairId,
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    return pos.positionId;
  });
}

interface DecisionExecutionResult {
  executed: boolean;
  error: string | undefined;
  skipped?: boolean | undefined;
  pendingVerification?: boolean | undefined;
  positionIds?: readonly string[] | undefined;
}

/** Paper ladder ENTER: tight+wide pair under one shared pair id. */
function executePaperLadderEnter(
  deps: PaperExecDeps,
  decision: AgentDecision,
  pool: PaperExecPool,
  entryStrategySpec: EntryStrategySpec,
  signalTimestamp: number | undefined,
  signalSnapshotId: number | undefined,
  ladderPlan: PaperLadderPlan,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    const { halfSize } = ladderPlan;
    // Shared pair id: the tight+wide legs are ONE split unit for the
    // equal-capital cohort comparison (a $10+$10 pair vs a $20 single).
    const pairId = `paper-${decision.poolAddress}-${randomUUID()}`;
    const tightRange = deps.strategy.recommendBinRange(
      pool.activeBinId,
      pool.binStep,
      ladderPlan.tightHalf,
      deps.entryDipOffsetBins,
    );
    const wideRange = deps.strategy.recommendBinRange(
      pool.activeBinId,
      pool.binStep,
      ladderPlan.wideHalf,
      deps.entryDipOffsetBins,
    );
    const positionIds: string[] = [];
    for (const [range, label] of [[tightRange, "tight"] as const, [wideRange, "wide"] as const]) {
      positionIds.push(
        yield* savePaperLadderLeg(
          deps,
          decision,
          pool,
          entryStrategySpec,
          signalTimestamp,
          signalSnapshotId,
          range.lowerBinId,
          range.upperBinId,
          halfSize,
          label,
          pairId,
        ),
      );
    }
    return { executed: true, error: undefined, positionIds };
  });
}

function supportRangeMetadataError(outcome: SupportRangeMetadataWriteOutcome): string {
  return outcome.error ?? "[support-range] metadata persist failed";
}

interface FinalizePaperEnterArgs {
  readonly deps: PaperExecDeps;
  readonly decision: AgentDecision;
  readonly pool: PaperExecPool;
  readonly entryStrategySpec: EntryStrategySpec;
  readonly signalTimestamp: number | undefined;
  readonly signalSnapshotId: number | undefined;
  readonly liveExited: PositionRecord | undefined;
  readonly recommended: EntryExecutionBounds;
  readonly positionSizeUsd: number;
  readonly paperPositionId: string;
}

function finalizePaperEnterPosition(
  args: FinalizePaperEnterArgs,
): Effect.Effect<DecisionExecutionResult, never> {
  const { deps, decision, pool, entryStrategySpec, liveExited, recommended } = args;
  return Effect.gen(function* () {
    const pos = makePaperPositionRecord({
      decision,
      pool,
      positionId: args.paperPositionId,
      positionPubKey: liveExited ? liveExited.positionPubKey : null,
      depositedUsd: args.positionSizeUsd,
      fullSizeUsd: args.positionSizeUsd,
      activeBinId: pool.activeBinId,
      lowerBinId: recommended.lowerBinId,
      upperBinId: recommended.upperBinId,
      entryStrategySpec,
      entryDipOffsetBins: deps.entryDipOffsetBins,
      entrySingleSidedSide: deps.entrySingleSidedSide,
      signalTimestamp: args.signalTimestamp,
      signalSnapshotId: args.signalSnapshotId,
      paperExitedAt: liveExited ? liveExited.paperExitedAt : null,
      entrySolPriceUsd: deps.solPriceUsd ?? null,
    });
    deps.trackedPositions.set(pos.positionId, pos);
    yield* persist(`savePosition ${pos.positionId}`, deps.db.savePosition(pos));
    yield* clearSolBidFillMarkerIfResearch(deps, pos.positionId);
    deps.debitPaperCash?.(args.positionSizeUsd);
    if (pos.positionMode !== "launch") {
      yield* persistMetadataIfSupported(
        deps.db,
        `yieldbase:${pos.positionId}`,
        JSON.stringify({ entryAprPct: deps.entryAprPct ?? 0, at: Date.now() }),
      );
    }
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "ENTER",
        valueUsd: args.positionSizeUsd,
        feesUsd: null,
        price: pool.currentPrice,
        metadata: {
          lowerBinId: pos.lowerBinId,
          upperBinId: pos.upperBinId,
          strategySpec: entryStrategySpec,
          strategyId: strategyIdOf(pos),
          pairId: pos.positionId,
          ...supportRangeEventFields(decision),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    return { executed: true, error: undefined, positionIds: [pos.positionId] };
  });
}

/** Paper ENTER: laddered tight+wide pair or a single position (paper/live parity range). */
function executePaperEnter(
  deps: PaperExecDeps,
  decision: AgentDecision,
  pool: PaperExecPool,
  entryStrategySpec: EntryStrategySpec,
  signalTimestamp: number | undefined,
  signalSnapshotId: number | undefined,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    // Legacy parity: re-entering a pool whose live position was paper-exited
    // keeps the live identity so the rows merge instead of duplicating.
    const liveExited = positionsForPool(deps.trackedPositions, decision.poolAddress).find(
      (p) => p.paperExitedAt !== null && p.positionPubKey !== null,
    );
    // Laddering: tight+wide split (paper-first, OFF by default). Reuses existing
    // MAX_POSITIONS_PER_POOL capacity; tight harvests fees, wide survives chop.
    // Fail-closed: single position when capacity, size, or live-identity would break the invariant.
    const ladderPlan = paperLadderPlan(deps, decision, liveExited);
    if (ladderPlan) {
      return yield* executePaperLadderEnter(
        deps,
        decision,
        pool,
        entryStrategySpec,
        signalTimestamp,
        signalSnapshotId,
        ladderPlan,
      );
    }
    // Paper/live parity: the simulated range comes from the same
    // recommendBinRange live entries use, so paper validates real behavior.
    // Support-range entries carry explicit asym bounds from the decision.
    const recommended = resolveEntryRangeForExecution(
      deps.strategy,
      deps.entryRangeBounds,
      pool.activeBinId,
      pool.binStep,
      deps.entryRangeHalfWidth,
      deps.entryDipOffsetBins,
    );
    const positionSizeUsd = decision.positionSizeUsd ?? 0;
    const paperPositionId = liveExited
      ? liveExited.positionPubKey!
      : `paper-${decision.poolAddress}-${randomUUID()}`;
    // Durable metadata-first: support-range lifecycle relies on this row, so
    // write it BEFORE the position/cash/event mutations and abort on failure.
    const supportRangeMetadata = yield* persistSupportRangeEntryMetadataStrict(
      deps.db,
      decision,
      paperPositionId,
      pool.currentPrice,
    );
    if (!supportRangeMetadata.ok) {
      return { executed: false, error: supportRangeMetadataError(supportRangeMetadata) };
    }
    return yield* finalizePaperEnterPosition({
      deps,
      decision,
      pool,
      entryStrategySpec,
      signalTimestamp,
      signalSnapshotId,
      liveExited,
      recommended,
      positionSizeUsd,
      paperPositionId,
    });
  });
}

/** G2 rotation-arm re-check: a Rotation EXIT executes only while its arm is
 * fresh and the runner still qualifies — cancel-and-preserve otherwise. */
function rotationArmIsValid(raw: string, deps: RotationArmDeps): boolean {
  return isRotationArmValid({
    raw,
    nowMs: Date.now(),
    armTtlMs: deps.rotationArmMs,
    poolAprByAddress: deps.poolAprByAddress,
    runnerMinFeeApr: deps.runnerMinFeeApr,
  });
}

function checkRotationArm(
  deps: RotationArmDeps,
  decision: AgentDecision,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    const armRaw = yield* deps.db
      .getMetadata(`rotarm:${decision.poolAddress}`)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const armValid = armRaw !== null && rotationArmIsValid(armRaw, deps);
    yield* persistMetadataIfSupported(deps.db, `rotarm:${decision.poolAddress}`, "");
    if (!armValid) {
      console.warn(
        `[rotation-canceled] EXIT skipped on ${decision.poolAddress} — runner no longer qualifies; incumbent preserved`,
      );
    }
    return armValid;
  });
}

/**
 * Paper close settlement: close-time costs plus modeled rebalance costs
 * persisted in REBALANCE event metadata. Rebalance costs are charged to paper
 * cash when the rebalance succeeds; the close path only credits close-time
 * costs again.
 */
interface PaperExitSettlement {
  realizedPnlUsd: number;
  /** SOL-denominated realized PnL; null when either SOL price is unknown. */
  realizedPnlSol: number | null;
  /** All modeled costs included in realized PnL. */
  modeledCostsUsd: number;
  /** Close-only costs still due from paper cash at EXIT. */
  closeCostsUsd: number;
}

interface PaperRebalanceMetadata {
  readonly modeledCostUsd?: number;
  readonly topUpUsd?: number;
  readonly compounded?: boolean;
  readonly scaleIn?: boolean;
}

interface PaperPositionEvent {
  readonly event: string;
  readonly positionId: string | null;
  readonly valueUsd?: number | null;
  readonly metadata: string | null;
}

function parsePaperRebalanceMetadata(raw: string): PaperRebalanceMetadata | null {
  try {
    // SAFETY: Metadata is written by the paper executor; numeric consumers validate finite non-negative values before arithmetic.
    return JSON.parse(raw) as PaperRebalanceMetadata;
  } catch {
    return null;
  }
}

function paperRebalanceMetadataFor(
  event: PaperPositionEvent,
  positionId: string,
): PaperRebalanceMetadata | null {
  if (event.event !== "REBALANCE" || event.positionId !== positionId || event.metadata === null) {
    return null;
  }
  return parsePaperRebalanceMetadata(event.metadata);
}

function paperRebalanceCostsUsd(
  events: ReadonlyArray<PaperPositionEvent>,
  positionId: string,
): number {
  let total = 0;
  for (const event of events) {
    const modeledCostUsd = paperRebalanceMetadataFor(event, positionId)?.modeledCostUsd;
    if (modeledCostUsd === undefined || !finiteNonNegativeNumber(modeledCostUsd)) continue;
    total += modeledCostUsd;
  }
  return total;
}

interface PaperCompoundMetadata {
  readonly kind?: string;
  readonly compoundedFeesUsd?: number;
}

function parsePaperCompoundMetadata(raw: string): PaperCompoundMetadata | null {
  try {
    // SAFETY: Metadata is written by the paper auto-compound path; the kind and numeric fields are validated before arithmetic.
    return JSON.parse(raw) as PaperCompoundMetadata;
  } catch {
    return null;
  }
}

function paperCompoundEventFeesUsd(event: PaperPositionEvent, positionId: string): number {
  if (event.event !== "COMPOUND") return 0;
  if (event.positionId !== positionId) return 0;
  if (event.metadata === null) return 0;
  const compoundMetadata = parsePaperCompoundMetadata(event.metadata);
  if (compoundMetadata?.kind !== "paper_compound") return 0;
  const compoundedFeesUsd = compoundMetadata.compoundedFeesUsd;
  if (compoundedFeesUsd === undefined) return 0;
  return finiteNonNegativeNumber(compoundedFeesUsd) ? compoundedFeesUsd : 0;
}

function paperRebalanceCompoundedFeesUsd(
  event: PaperPositionEvent,
  positionId: string,
  launchRunner: boolean,
): number {
  const metadata = paperRebalanceMetadataFor(event, positionId);
  if (metadata === null) return 0;
  const compounded =
    metadata.compounded === true || (metadata.scaleIn === true && launchRunner === false);
  if (!compounded) return 0;
  const topUpUsd = metadata.topUpUsd;
  if (topUpUsd === undefined) return 0;
  return finiteNonNegativeNumber(topUpUsd) ? topUpUsd : 0;
}

function paperCompoundedFeesUsd(
  events: ReadonlyArray<PaperPositionEvent>,
  positionId: string,
  launchRunner: boolean,
): number {
  let total = 0;
  for (const event of events) {
    // Paper auto-compound moves accrued fees into cost basis/value WITHOUT a
    // ledger claim debit; cumulative_fees_claimed_usd still carries them, so
    // they must be excluded from liquid fees or the exit cash credit
    // double-counts them (once via currentValue, once via liquid fees).
    if (event.event === "COMPOUND") {
      total += paperCompoundEventFeesUsd(event, positionId);
    } else {
      total += paperRebalanceCompoundedFeesUsd(event, positionId, launchRunner);
    }
  }
  return total;
}

function paperLiquidFeesUsd(
  position: PositionRecord,
  events: ReadonlyArray<{
    readonly event: string;
    readonly positionId: string | null;
    readonly metadata: string | null;
  }>,
): number {
  const claimed = finiteNonNegativeNumber(position.cumulativeFeesClaimedUsd)
    ? position.cumulativeFeesClaimedUsd
    : 0;
  return Math.max(
    claimed - paperCompoundedFeesUsd(events, position.positionId, position.launchRunner === true),
    0,
  );
}

type PaperCloseCostDeps = Pick<
  PaperExecDeps,
  | "runnerSwapCostPct"
  | "feeCaptureHarvestCostUsd"
  | "feeCaptureConversionCostPct"
  | "harvestTxCostUsdEst"
  | "solPriceUsd"
  | "solBidResearchExitSwapCostPct"
>;

function resolvePaperCloseCostsUsd(
  pos: PositionRecord,
  deps: PaperCloseCostDeps,
  ageDays: number,
  solBidXLegValueUsd: number,
): number {
  if (deps.solBidResearchExitSwapCostPct !== undefined) {
    return solBidPaperCloseCostsUsd({
      positionSizeUsd: pos.depositedUsd,
      ageDays,
      cumulativeGrossFeesUsd: pos.cumulativeFeesClaimedUsd,
      exitSwapCostPct: deps.solBidResearchExitSwapCostPct,
      xLegValueUsd: solBidXLegValueUsd,
      harvestCostUsd: deps.feeCaptureHarvestCostUsd ?? 0.01,
      conversionCostPct: deps.feeCaptureConversionCostPct ?? 0.05,
      txCostUsd: deps.harvestTxCostUsdEst ?? 0.001,
    });
  }
  return paperCloseCostsUsd({
    positionSizeUsd: pos.depositedUsd,
    ageDays,
    cumulativeGrossFeesUsd: pos.cumulativeFeesClaimedUsd,
    swapCostPct: deps.runnerSwapCostPct ?? 0.005,
    harvestCostUsd: deps.feeCaptureHarvestCostUsd ?? 0.01,
    conversionCostPct: deps.feeCaptureConversionCostPct ?? 0.05,
    txCostUsd: deps.harvestTxCostUsdEst ?? 0.001,
  });
}

function paperCloseCostDepsFromConfig(config: AppConfig): PaperCloseCostDeps {
  return {
    solPriceUsd: config.solPriceUsd,
    ...(config.runnerSwapCostPct !== undefined
      ? { runnerSwapCostPct: config.runnerSwapCostPct }
      : undefined),
    ...(config.feeCaptureHarvestCostUsd !== undefined
      ? { feeCaptureHarvestCostUsd: config.feeCaptureHarvestCostUsd }
      : undefined),
    ...(config.feeCaptureConversionCostPct !== undefined
      ? { feeCaptureConversionCostPct: config.feeCaptureConversionCostPct }
      : undefined),
    ...(config.harvestTxCostUsdEst !== undefined
      ? { harvestTxCostUsdEst: config.harvestTxCostUsdEst }
      : undefined),
    ...(solBidResearchActive(config.solBidResearchEnabled, config.paperTrading)
      ? {
          solBidResearchExitSwapCostPct:
            config.solBidResearchExitSwapCostPct ?? SOL_BID_RESEARCH_DEFAULT_EXIT_SWAP_COST_PCT,
        }
      : undefined),
  };
}

function hedgeShadowConfigFromConfig(config: AppConfig): HedgeShadowConfig {
  return {
    hedgeRatio: config.hedgeShadowRatio ?? HEDGE_SHADOW_DEFAULTS.ratio,
    rebalanceBandPct: config.hedgeShadowRebalanceBandPct ?? HEDGE_SHADOW_DEFAULTS.rebalanceBandPct,
    fundingAprPct: config.hedgeShadowFundingAprPct ?? HEDGE_SHADOW_DEFAULTS.fundingAprPct,
    feeBps: config.hedgeShadowFeeBps ?? HEDGE_SHADOW_DEFAULTS.feeBps,
    slippageBps: config.hedgeShadowSlippageBps ?? HEDGE_SHADOW_DEFAULTS.slippageBps,
    minNotionalUsd: config.hedgeShadowMinNotionalUsd ?? HEDGE_SHADOW_DEFAULTS.minNotionalUsd,
  };
}

interface ShadowHedgeExecConfig {
  readonly config: HedgeShadowConfig;
  readonly allowlistMints: ReadonlySet<string>;
}

function shadowHedgeExecConfigFromConfig(config: AppConfig): ShadowHedgeExecConfig | undefined {
  if (!hedgeShadowActive(config.hedgeShadowEnabled, config.paperTrading)) return undefined;
  return {
    config: hedgeShadowConfigFromConfig(config),
    allowlistMints: config.hedgeShadowAllowlistMints ?? new Set<string>(),
  };
}

interface PaperShadowHedgeMarkDetails {
  readonly xLegUsd: number;
  readonly totalUsd: number;
}

interface PaperShadowHedgeUpdateInput {
  readonly db: DbApi;
  readonly memory: MemoryApi;
  readonly config: AppConfig;
  readonly pos: PositionRecord;
  readonly pool: PoolState;
  readonly poolAddress: string;
  readonly markDetails: PaperShadowHedgeMarkDetails | null;
  readonly notedUnhedgeable: Set<string>;
}

type PaperHedgeObservation =
  | { readonly kind: "skip" }
  | { readonly kind: "unhedgeable"; readonly mint: string }
  | {
      readonly kind: "update";
      readonly mint: string;
      readonly markPriceUsd: number;
      readonly tokenXQty: number;
      readonly shadowHedge: ShadowHedgeExecConfig;
    };

type PaperHedgeUpdatePlan =
  | { readonly kind: "none" }
  | { readonly kind: "corrupt" }
  | {
      readonly kind: "updated";
      readonly state: HedgeShadowState;
      readonly rebalanced: boolean;
      readonly targetQty: number;
    };

function resolvePaperHedgeTokenXQty(
  pos: PositionRecord,
  markDetails: PaperShadowHedgeMarkDetails | null,
  markPriceUsd: number,
): number | null {
  if (markDetails !== null) {
    const xLegUsd = markDetails.xLegUsd;
    if (!Number.isFinite(xLegUsd) || xLegUsd < 0) return null;
    return xLegUsd / markPriceUsd;
  }
  if (pos.entryAmountXUsd !== 0) return null;
  const yUsd = pos.entryAmountYUsd;
  return yUsd != null && Number.isFinite(yUsd) && yUsd > 0 ? 0 : null;
}

function resolvePaperHedgeObservation(input: {
  readonly config: AppConfig;
  readonly pos: PositionRecord;
  readonly pool: PoolState;
  readonly markDetails: PaperShadowHedgeMarkDetails | null;
}): PaperHedgeObservation {
  if (!hedgeShadowActive(input.config.hedgeShadowEnabled, input.config.paperTrading)) {
    return { kind: "skip" };
  }
  if (input.pos.positionPubKey != null) return { kind: "skip" };
  const shadowHedge = shadowHedgeExecConfigFromConfig(input.config);
  if (shadowHedge === undefined) return { kind: "skip" };
  const mint = input.pool.tokenX;
  if (!isHedgeableMint(mint, shadowHedge.allowlistMints)) {
    return { kind: "unhedgeable", mint };
  }
  const markPriceUsd = resolveHedgeMarkPriceUsd({
    tokenXPriceUsd: input.pool.tokenXPriceUsd,
    currentPrice: input.pool.currentPrice,
    tokenYPriceUsd: input.pool.tokenYPriceUsd,
  });
  if (markPriceUsd === null) return { kind: "skip" };
  const tokenXQty = resolvePaperHedgeTokenXQty(input.pos, input.markDetails, markPriceUsd);
  if (tokenXQty === null || !Number.isFinite(tokenXQty) || tokenXQty < 0) {
    return { kind: "skip" };
  }
  return { kind: "update", mint, markPriceUsd, tokenXQty, shadowHedge };
}

function planPaperShadowHedgeUpdate(input: {
  readonly raw: string | null;
  readonly observation: Extract<PaperHedgeObservation, { readonly kind: "update" }>;
  readonly positionId: string;
  readonly nowMs: number;
}): PaperHedgeUpdatePlan {
  const parsed = parseHedgeShadowState(input.raw);
  if (parsed === null && input.raw !== null && input.raw.trim() !== "") {
    return { kind: "corrupt" };
  }
  const state =
    parsed ??
    createHedgeShadowState({
      positionId: input.positionId,
      mint: input.observation.mint,
      nowMs: input.nowMs,
    });
  const last = state.lastUpdatedAtMs;
  const dtMs = last !== null && last > 0 ? Math.max(0, input.nowMs - last) : 0;
  const accrued = accrueHedgeFunding(
    state,
    input.observation.markPriceUsd,
    dtMs,
    input.observation.shadowHedge.config.fundingAprPct,
  );
  const targetQty = computeTargetShortTokenQty(
    input.observation.tokenXQty,
    input.observation.shadowHedge.config.hedgeRatio,
  );
  const next = evaluateHedgeRebalance(
    accrued,
    targetQty,
    input.observation.markPriceUsd,
    input.observation.shadowHedge.config,
  );
  return {
    kind: "updated",
    state: { ...next, lastUpdatedAtMs: input.nowMs },
    rebalanced: next.orderCount > accrued.orderCount,
    targetQty,
  };
}

function noteUnhedgeablePaperHedgeMint(
  input: PaperShadowHedgeUpdateInput,
  mint: string,
): Effect.Effect<void, never> {
  if (input.notedUnhedgeable.has(input.pos.positionId)) return Effect.void;
  input.notedUnhedgeable.add(input.pos.positionId);
  const content =
    `[hedge-shadow] skipped ${input.pos.positionId} on ${input.poolAddress}: token X mint ` +
    `${mint === "" ? "unknown" : mint} is not in HEDGE_SHADOW_ALLOWLIST_MINTS — unhedgeable mint left unhedged`;
  logger.info(content, {
    pool: input.poolAddress,
    position: input.pos.positionId,
    mint,
  });
  return input.memory
    .upsert({ category: "warning", content, poolAddress: input.poolAddress })
    .pipe(Effect.catch(() => Effect.void));
}

function updatePaperShadowHedgeForPosition(
  input: PaperShadowHedgeUpdateInput,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const observation = resolvePaperHedgeObservation(input);
    if (observation.kind === "skip") return;
    if (observation.kind === "unhedgeable") {
      yield* noteUnhedgeablePaperHedgeMint(input, observation.mint);
      return;
    }
    const key = hedgeShadowMetaKey(input.pos.positionId);
    const raw = yield* input.db.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)));
    const plan = planPaperShadowHedgeUpdate({
      raw,
      observation,
      positionId: input.pos.positionId,
      nowMs: Date.now(),
    });
    if (plan.kind === "none") return;
    if (plan.kind === "corrupt") {
      logger.warn("[hedge-shadow] unreadable persisted state — skipping update", {
        pool: input.poolAddress,
        position: input.pos.positionId,
      });
      return;
    }
    if (plan.rebalanced) {
      logger.info("[hedge-shadow] simulated rebalance", {
        pool: input.poolAddress,
        position: input.pos.positionId,
        markPriceUsd: observation.markPriceUsd,
        targetShortQty: plan.targetQty,
        currentShortQty: plan.state.currentShortQty,
        orders: plan.state.orderCount,
        hedgeCostsUsd: plan.state.hedgeCostsUsd,
      });
    }
    yield* persistMetadataIfSupported(input.db, key, serializeHedgeShadowState(plan.state));
  });
}

function resolvePaperExitSettlement(
  pos: PositionRecord,
  deps: PaperCloseCostDeps,
  rebalanceCostsUsd = 0,
  solBidXLegValueUsd = 0,
): PaperExitSettlement {
  const grossRealizedPnlUsd = computeRealizedPnlUsd(
    pos.currentValueUsd,
    pos.cumulativeFeesClaimedUsd,
    pos.depositedUsd,
    pos.cumulativeRewardsClaimedUsd,
  );
  const ageDays = Math.max(Date.now() - pos.timestamp, 0) / DAY_MS;
  const closeCostsUsd = resolvePaperCloseCostsUsd(pos, deps, ageDays, solBidXLegValueUsd);
  const modeledCostsUsd = closeCostsUsd + Math.max(rebalanceCostsUsd, 0);
  const realizedPnlUsd = grossRealizedPnlUsd - modeledCostsUsd;
  // SOL twin of the paper identity above: proceeds = currentValue + fees +
  // rewards − modeled costs (the exact USD numerator), basis = depositedUsd
  // (paper rows carry no entry overhead). Exit SOL price = the same config
  // SOL price paper entries stamp, so paper SOL PnL is USD PnL rescaled —
  // it documents the denomination without inventing a live SOL move.
  const realizedPnlSol = computeRealizedPnlSol({
    proceedsUsd: realizedPnlUsd + pos.depositedUsd,
    basisUsd: pos.depositedUsd,
    entrySolPriceUsd: pos.entrySolPriceUsd,
    exitSolPriceUsd: deps.solPriceUsd ?? null,
  });
  return {
    realizedPnlUsd,
    realizedPnlSol,
    modeledCostsUsd,
    closeCostsUsd,
  };
}

function resolveSolBidCurrentXLegValueUsd(
  pos: PositionRecord,
  pool: Pick<PaperExecPool, "binStep" | "currentPrice" | "tokenYPriceUsd">,
): number {
  const markDetails = paperClmmMarkDetailsUsd({
    depositedUsd: pos.depositedUsd,
    entryPriceUsd: pos.entryPriceUsd,
    anchorBinId: pos.activeBinId,
    currentPrice: pool.currentPrice,
    lowerBinId: pos.lowerBinId,
    upperBinId: pos.upperBinId,
    binStep: pool.binStep,
    entryAmountXUsd: pos.entryAmountXUsd,
    entryAmountYUsd: pos.entryAmountYUsd,
    valuationAnchorPriceUsd: pos.valuationAnchorPriceUsd,
    valuationAnchorBinId: pos.valuationAnchorBinId,
    valuationAnchorValueUsd: pos.valuationAnchorValueUsd,
    valuationAnchorQuotePriceUsd: pos.valuationAnchorQuotePriceUsd,
    currentQuotePriceUsd: pool.tokenYPriceUsd ?? null,
    allowSingleSidedOutsideAnchor: true,
  });
  // Conservative fallback when the mark cannot split legs: treat the whole
  // withdrawal as token-X (never undercharge the Jupiter exit shortfall).
  return markDetails !== null ? markDetails.xLegUsd : Math.max(pos.currentValueUsd, 0);
}

function resolveSolBidExitXLegValueUsd(
  pos: PositionRecord,
  pool: PaperExecPool,
  deps: PaperExecDeps,
): number {
  if (deps.solBidResearchExitSwapCostPct === undefined) return 0;
  return resolveSolBidCurrentXLegValueUsd(pos, pool);
}

/** Paper EXIT event price. A finite positive scan mark is recorded as-is. */
interface PaperExitEventPrice {
  readonly price: number | null;
  readonly markInvalid: boolean;
}

/**
 * Paper EXIT settlement-price policy for an invalid scan mark:
 * - invalidation already skips non-positive/non-finite marks (mark-dependent),
 *   while the age-based timebox still fires;
 * - `refreshPositionValue` falls back to `estimatePositionValue` → cost basis
 *   (`depositedUsd`) when the mark is invalid, so the close books no guessed
 *   market move;
 * - the EXIT event records `price: null` plus `markInvalid` and
 *   `settlementMarkSource: "cost-basis"` metadata instead of writing 0/NaN.
 */
function resolvePaperExitEventPrice(poolPrice: number): PaperExitEventPrice {
  const validPrice = positivePriceOrNull(poolPrice);
  return validPrice === null
    ? { price: null, markInvalid: true }
    : { price: validPrice, markInvalid: false };
}

function paperMarkTotalUsd(details: { readonly totalUsd: number } | null): number | null {
  return details === null ? null : details.totalUsd;
}

function clearPaperShadowHedgeState(db: DbApi, key: string | null): Effect.Effect<void, never> {
  if (key === null) return Effect.void;
  return persistMetadataIfSupported(db, key, "");
}

/** Paper EXIT shadow-hedge attribution fields + metadata key cleanup target. */
interface PaperShadowHedgeExit {
  readonly fields: Record<string, JsonValue>;
  readonly stateKeyToClear: string | null;
}

function buildPaperShadowHedgeExit(input: {
  readonly state: HedgeShadowState;
  readonly key: string;
  readonly mint: string;
  readonly pool: {
    readonly tokenXPriceUsd?: number | null | undefined;
    readonly tokenYPriceUsd?: number | null | undefined;
    readonly currentPrice: number;
  };
  readonly realizedPnlUsd: number;
  readonly shadowHedge: ShadowHedgeExecConfig;
}): PaperShadowHedgeExit {
  if (!isHedgeableMint(input.mint, input.shadowHedge.allowlistMints)) {
    return {
      fields: {
        lpPnlUsd: input.realizedPnlUsd,
        hedgedNetPnlUsd: null,
        hedgeAttributionSkipped: "unhedgeable-mint",
      },
      stateKeyToClear: input.key,
    };
  }
  const markPriceUsd = resolveHedgeMarkPriceUsd({
    tokenXPriceUsd: input.pool.tokenXPriceUsd,
    currentPrice: input.pool.currentPrice,
    tokenYPriceUsd: input.pool.tokenYPriceUsd,
  });
  const summary =
    markPriceUsd === null
      ? null
      : closeShadowHedge(input.state, markPriceUsd, input.shadowHedge.config);
  if (summary === null) {
    return {
      fields: {
        lpPnlUsd: input.realizedPnlUsd,
        hedgePnlUsd: null,
        fundingNetUsd: input.state.fundingNetUsd,
        hedgeCostsUsd: input.state.hedgeCostsUsd,
        hedgedNetPnlUsd: null,
        hedgeOrderCount: input.state.orderCount,
        hedgeAttributionUnpriced: true,
      },
      stateKeyToClear: input.key,
    };
  }
  const hedgedNetPnlUsd = computeHedgedNetPnl({
    lpPnlUsd: input.realizedPnlUsd,
    hedgeRealizedPnlUsd: summary.hedgePnlUsd,
    hedgeUnrealizedPnlUsd: 0,
    fundingNetUsd: summary.fundingNetUsd,
    hedgeCostsUsd: summary.hedgeCostsUsd,
  });
  return {
    fields: {
      lpPnlUsd: input.realizedPnlUsd,
      hedgePnlUsd: summary.hedgePnlUsd,
      fundingNetUsd: summary.fundingNetUsd,
      hedgeCostsUsd: summary.hedgeCostsUsd,
      hedgedNetPnlUsd,
      hedgeOrderCount: summary.orderCount,
      hedgeTradedNotionalUsd: summary.tradedNotionalUsd,
      hedgeMaxShortNotionalUsd: summary.maxShortNotionalUsd,
      ...(hedgedNetPnlUsd === null ? { hedgeAttributionUnpriced: true } : undefined),
    },
    stateKeyToClear: input.key,
  };
}

/**
 * Close the paper shadow short (if any) at position exit and derive the
 * net-after-hedge attribution fields for the EXIT event metadata. The unhedged
 * realized_pnl_usd baseline is passed in untouched as `lpPnlUsd`. Fail-closed:
 * an unpriceable open short stamps null attribution rather than guessing; an
 * unhedgeable mint is skipped without closing anything. Never touches live
 * execution or signing — pure paper simulation only.
 */
function resolvePaperShadowHedgeExit(input: {
  readonly db: DbApi;
  readonly pos: PositionRecord;
  readonly pool: {
    readonly tokenX?: string | undefined;
    readonly tokenXPriceUsd?: number | null | undefined;
    readonly tokenYPriceUsd?: number | null | undefined;
    readonly currentPrice: number;
  };
  readonly realizedPnlUsd: number;
  readonly shadowHedge: ShadowHedgeExecConfig | undefined;
}): Effect.Effect<PaperShadowHedgeExit, never> {
  const empty: PaperShadowHedgeExit = { fields: {}, stateKeyToClear: null };
  const shadowHedge = input.shadowHedge;
  if (shadowHedge === undefined) return Effect.succeed(empty);
  const key = hedgeShadowMetaKey(input.pos.positionId);
  const read =
    input.db.getMetadata != null
      ? input.db.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)))
      : Effect.succeed(null);
  return read.pipe(
    Effect.map((raw) => {
      const state = parseHedgeShadowState(raw);
      if (state === null) return empty;
      const mint = input.pool.tokenX ?? state.mint;
      return buildPaperShadowHedgeExit({
        state,
        key,
        mint,
        pool: input.pool,
        realizedPnlUsd: input.realizedPnlUsd,
        shadowHedge,
      });
    }),
  );
}

/** Paper EXIT: rotation-arm gate, live-position guard, ledger close + rug arm. */
function executePaperExit(
  deps: PaperExecDeps,
  decision: AgentDecision,
  pool: PaperExecPool,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    const pos = resolveTargetPosition(deps.trackedPositions, decision);
    if (!pos) {
      console.warn(
        `[PAPER] Skipping EXIT for ${decision.poolAddress} — no tracked target position`,
      );
      return {
        executed: false,
        error: `Skipping EXIT with no tracked position for ${decision.poolAddress}`,
      };
    }
    const rotationBlocked = yield* isExitRotationBlocked(deps, decision);
    if (rotationBlocked) {
      return { executed: false, error: "rotation canceled — incumbent preserved" };
    }
    if (pos.positionPubKey) {
      // Live position — paper trading must not "exit" it without an on-chain tx.
      // Skip and warn so the user can switch to live mode to actually close it.
      console.warn(
        `[PAPER] Skipping EXIT for ${pos.positionId} on ${decision.poolAddress} — this is a live position ` +
          `(pubKey: ${pos.positionPubKey}). Switch to live mode to close it on-chain.`,
      );
      return {
        executed: false,
        error: `Skipping EXIT for live position in paper mode: ${pos.positionId}`,
      };
    }
    const positionEvents = deps.db.getPositionEventsByPosition
      ? yield* deps.db
          .getPositionEventsByPosition(pos.positionId)
          .pipe(Effect.catch(() => Effect.succeed([])))
      : [];
    const rebalanceCostsUsd = paperRebalanceCostsUsd(positionEvents, pos.positionId);
    const solBidXLegValueUsd = resolveSolBidExitXLegValueUsd(pos, pool, deps);
    const settlement = resolvePaperExitSettlement(pos, deps, rebalanceCostsUsd, solBidXLegValueUsd);
    const { realizedPnlUsd, realizedPnlSol, modeledCostsUsd } = settlement;
    const liquidFeesUsd = paperLiquidFeesUsd(pos, positionEvents);
    const cashCostsUsd =
      settlement.closeCostsUsd + (deps.debitPaperCash === undefined ? rebalanceCostsUsd : 0);
    const exitPrice = resolvePaperExitEventPrice(pool.currentPrice);
    const shadowHedgeExit = yield* resolvePaperShadowHedgeExit({
      db: deps.db,
      pos,
      pool,
      realizedPnlUsd,
      shadowHedge: deps.hedgeShadow,
    });
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "EXIT",
        valueUsd: pos.currentValueUsd,
        feesUsd: pos.cumulativeFeesClaimedUsd,
        price: exitPrice.price,
        metadata: {
          realizedPnlUsd,
          realizedPnlSol,
          modeledCostsUsd,
          exitReason: decision.reasoning,
          ...shadowHedgeExit.fields,
          ...(exitPrice.markInvalid
            ? { markInvalid: true, settlementMarkSource: "cost-basis" }
            : undefined),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    yield* persist(
      `closePosition ${pos.positionId}`,
      deps.db.closePosition(pos.positionId, realizedPnlUsd, realizedPnlSol),
    );
    yield* clearPaperShadowHedgeState(deps.db, shadowHedgeExit.stateKeyToClear);
    // Rug detection: a paper position closed at a catastrophic loss arms
    // `token_rug_block` for its non-stable legs so the engine never
    // re-enters a drained token (mirrors the live executor's gate).
    const rugMints = rugBlockMints({
      realizedPnlUsd,
      depositedUsd: pos.depositedUsd,
      rugExitLossPct: deps.rugExitLossPct ?? 0.5,
      stablecoinMints: deps.stablecoinMints,
      tokenX: pool.tokenX,
      tokenY: pool.tokenY,
    });
    yield* persistPaperExitRugBlocks(deps.db, decision.poolAddress, rugMints, deps.rugTokenBlockMs);
    // Same guard as the live path (finite non-null only): an unpriceable
    // paper close must never write a training label.
    yield* recordSignalOutcomeIfKnown(deps.db, pos.entrySignalSnapshotId, realizedPnlUsd);
    yield* persist(`markPaperExited ${pos.positionId}`, deps.db.markPaperExited(pos.positionId));
    deps.trackedPositions.delete(pos.positionId);
    deps.creditPaperCash?.(
      pos.currentValueUsd +
        liquidFeesUsd +
        (finiteNonNegativeNumber(pos.cumulativeRewardsClaimedUsd)
          ? pos.cumulativeRewardsClaimedUsd
          : 0) -
        cashCostsUsd,
    );
    return { executed: true, error: undefined };
  });
}

function isPaperRunnerScaleIn(
  position: PositionRecord,
  params: RebalanceParams,
  topUpUsd: number,
): boolean {
  return position.launchRunner === true && params.topUp !== undefined && topUpUsd > 0;
}

function buildPaperRebalancedPosition(
  current: PositionRecord,
  scaled: {
    readonly depositedUsd: number;
    readonly currentValueUsd: number;
    readonly highestValueUsd: number;
  },
  params: RebalanceParams,
  pool: PaperExecPool,
  topUpUsd: number,
): PositionRecord {
  return {
    ...current,
    ...scaled,
    entryAmountXUsd:
      current.launchRunner === true
        ? (current.entryAmountXUsd ?? 0) + topUpUsd
        : current.entryAmountXUsd,
    lowerBinId: params.newLowerBinId,
    upperBinId: params.newUpperBinId,
    ...(current.launchRunner === true && params.topUp !== undefined
      ? {
          launchRunnerAnchorPrice: pool.currentPrice,
          launchRunnerSteps: (current.launchRunnerSteps ?? 0) + 1,
        }
      : undefined),
    // Re-stamp the CLMM valuation anchor at the live print: the range
    // moved, so the mark re-bases to the current (post-top-up) value
    // instead of re-pricing the original deposit across new bins (which
    // fabricates P&L). Entry fields stay untouched — cost basis and HODL
    // survive. Exception — flagged relist ABOVE market: the active bin is
    // outside the new range, so paperClmmMarkUsd would return null and fall
    // back to HODL on the ORIGINAL (pre-flip) legs, valuing the wrong asset.
    // Anchor at the range's lower edge instead (price derived by bin offset,
    // value = current holdings value); entry legs stay untouched for cost
    // basis/HODL reporting. Chase-up bands (below market) keep the active
    // anchor: unfilled X-only holdings are exactly what the HODL fallback
    // prices, and the anchor bin doubles as the chase drift origin.
    ...(() => {
      const relistAbove =
        params.allowOutsideActiveBin === true && pool.activeBinId < params.newLowerBinId;
      if (!relistAbove || !(pool.binStep > 0) || !(pool.currentPrice > 0)) {
        return {
          valuationAnchorPriceUsd: pool.currentPrice,
          valuationAnchorBinId: pool.activeBinId,
          valuationAnchorValueUsd: scaled.currentValueUsd,
          valuationAnchorQuotePriceUsd: poolQuotePriceUsd(pool),
        };
      }
      const edgePrice =
        pool.currentPrice *
        Math.pow(1 + pool.binStep / 1e4, params.newLowerBinId - pool.activeBinId);
      if (!Number.isFinite(edgePrice) || edgePrice <= 0) {
        return {
          valuationAnchorPriceUsd: pool.currentPrice,
          valuationAnchorBinId: pool.activeBinId,
          valuationAnchorValueUsd: scaled.currentValueUsd,
          valuationAnchorQuotePriceUsd: poolQuotePriceUsd(pool),
        };
      }
      return {
        valuationAnchorPriceUsd: edgePrice,
        valuationAnchorBinId: params.newLowerBinId,
        valuationAnchorValueUsd: scaled.currentValueUsd,
        valuationAnchorQuotePriceUsd: poolQuotePriceUsd(pool),
      };
    })(),
    lastRebalanceAt: Date.now(),
    redistributionAnchorBinId: pool.activeBinId,
  };
}

/** Paper REBALANCE: reshape the tracked row (runner scale-in grows the basis). */
function executePaperRebalance(
  deps: PaperExecDeps,
  decision: AgentDecision,
  pool: PaperExecPool,
): Effect.Effect<DecisionExecutionResult, never> {
  const params = decision.rebalanceParams;
  if (!params) {
    return Effect.succeed({
      executed: false,
      error: `Skipping REBALANCE without rebalance params for ${decision.poolAddress}`,
    });
  }
  return Effect.gen(function* () {
    const current = resolveTargetPosition(deps.trackedPositions, decision);
    if (!current) {
      return {
        executed: false,
        error: `Skipping REBALANCE with no tracked position for ${decision.poolAddress}`,
      };
    }
    // Runner scale-in: the top-up is FRESH capital — grow the cost basis
    // and the mark in lockstep (same invariant the live executor applies)
    // and advance the band anchor + step count.
    const topUpUsd = params.topUpUsd ?? 0;
    const scaled = applyCompoundToCostBasis({
      depositedUsd: current.depositedUsd,
      currentValueUsd: current.currentValueUsd,
      highestValueUsd: current.highestValueUsd,
      compoundedFeesUsd: topUpUsd,
    });
    const updated = buildPaperRebalancedPosition(current, scaled, params, pool, topUpUsd);
    deps.trackedPositions.set(updated.positionId, updated);
    yield* persist(`savePosition ${updated.positionId}`, deps.db.savePosition(updated));
    // Range-establishing rebalance resets realized lifetime in-range counters.
    yield* persistMetadataIfSupported(
      deps.db,
      positionRangeStatsMetadataKey(updated.positionId),
      JSON.stringify(resetPositionRangeStats(Date.now())),
    );
    if (current.positionId !== updated.positionId) {
      yield* persistMetadataIfSupported(
        deps.db,
        positionRangeStatsMetadataKey(current.positionId),
        JSON.stringify(resetPositionRangeStats(Date.now())),
      );
    }
    // Authorized re-anchor creates a fresh unfilled bid; drop any fill marker
    // from the prior anchor (marker values are also anchor-scoped).
    yield* clearSolBidFillMarkerIfResearch(deps, updated.positionId);
    if (isPaperRunnerScaleIn(current, params, topUpUsd)) {
      deps.debitPaperCash?.(topUpUsd);
    }
    const modeledCostUsd = resolvePaperRebalanceCostUsd(deps.rebalanceCostUsd);
    if (modeledCostUsd > 0) {
      // Rebalance gas/rent is paid now in paper cash; realized PnL still
      // records it from the persisted event history at EXIT.
      deps.debitPaperCash?.(modeledCostUsd);
    }
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: updated.positionPubKey,
        positionId: updated.positionId,
        event: "REBALANCE",
        valueUsd: updated.currentValueUsd,
        feesUsd: null,
        price: pool.currentPrice,
        metadata: {
          modeledCostUsd,
          newLowerBinId: params.newLowerBinId,
          newUpperBinId: params.newUpperBinId,
          ...(params.topUp !== undefined
            ? isPaperRunnerScaleIn(current, params, topUpUsd)
              ? { scaleIn: true, topUpUsd }
              : { compounded: true, topUpUsd }
            : undefined),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    return { executed: true, error: undefined };
  });
}

export function executePaper(
  deps: {
    db: DbApi;
    trackedPositions: Map<string, PositionRecord>;
    strategy: StrategyApi;
    entryStrategySpec: EntryStrategySpec;
    entryRangeHalfWidth?: number;
    /** Explicit asymmetric bin bounds (support-range lane); overrides symmetric resolution. */
    entryRangeBounds?: { readonly lowerBinId: number; readonly upperBinId: number } | undefined;
    /** SOL price (USD/SOL) stamped at ENTER and used at paper close for
     *  SOL-denominated realized PnL. Absent/0 → entry stamp null, SOL close null. */
    solPriceUsd?: number;
    /** Laddering: tight+wide split (OFF by default, paper-first). */
    ladderEnabled?: boolean;
    ladderTightMult?: number;
    ladderWideMult?: number;
    maxOpenPositions?: number;
    maxPositionsPerPool?: number;
    entryDipOffsetBins?: number;
    /** Forced single-sided leg for a below-market dip band (quote Y). */
    entrySingleSidedSide?: EntrySingleSidedSide | undefined;
    /** G2 rotation-arm + yield-baseline wiring (market-runner lane). */
    rotationArmMs?: number;
    runnerMinFeeApr?: number;
    entryAprPct?: number;
    poolAprByAddress?: ReadonlyMap<string, { feeAprPct: number; tvlUsd: number }>;
    /** G4 economic harvest gate values (executors have no AppConfig). */
    harvestMinNetUsd?: number;
    harvestMaxCostPct?: number;
    harvestTxCostUsdEst?: number;
    /** Paper close-time cost model (paperCloseCostsUsd): round-trip swaps,
     *  harvest rate, conversion haircut and tx cost. Absent → the same
     *  defaults the expected-profit gate assumes (never silent zero). */
    runnerSwapCostPct?: number;
    feeCaptureHarvestCostUsd?: number;
    feeCaptureConversionCostPct?: number;
    /** Paper-mode modeled gas/rent cost per successful rebalance. */
    rebalanceCostUsd?: number;
    /**
     * Paper-cash ledger hooks (program scope owns the balance; executors
     * report flows). Absent → tests and legacy callers run without a ledger.
     */
    debitPaperCash?: ((sizeUsd: number) => void) | undefined;
    creditPaperCash?: ((netCreditUsd: number) => void) | undefined;
    rugExitLossPct?: number;
    rugTokenBlockMs?: number;
    stablecoinMints?: ReadonlySet<string>;
    /** Paper-only SOL deep-bid research: single-exit-leg swap cost knob
     *  (present only when the research lane is active for this process). */
    solBidResearchExitSwapCostPct?: number | undefined;
    /** Paper-only SOL deep-bid research lane active (disables ladder splitting
     *  and clears anchor-scoped fill markers on re-anchor). */
    solBidResearch?: boolean | undefined;
    /** Paper-only shadow hedge attribution overlay (active only when config
     *  enabled + paper trading; never present for live execution). */
    hedgeShadow?: ShadowHedgeExecConfig | undefined;
  },
  decision: AgentDecision,
  pool: {
    activeBinId: number;
    binStep: number;
    tokenXSymbol: string;
    tokenYSymbol: string;
    tokenX?: string;
    tokenY?: string;
    /** Token-X USD price when known (paper-only shadow hedge marks). */
    tokenXPriceUsd?: number | null | undefined;
    /** Quote-token (token Y) USD price (#325); absent/null = unknown. */
    tokenYPriceUsd?: number | null | undefined;
    currentPrice: number;
  },
  signalTimestamp?: number,
  signalSnapshotId?: number,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    if (decision.action === "ENTER" && decision.positionSizeUsd) {
      return yield* executePaperEnter(
        deps,
        decision,
        pool,
        deps.entryStrategySpec,
        signalTimestamp,
        signalSnapshotId,
      );
    }
    if (decision.action === "EXIT") {
      return yield* executePaperExit(deps, decision, pool);
    }
    if (decision.action === "REBALANCE") {
      return yield* executePaperRebalance(deps, decision, pool);
    }
    return { executed: false, error: `No paper execution path for action: ${decision.action}` };
  });
}

// ─── Live execution ──────────────────────────────────────────────────────────

interface AutonomousExecutionContext {
  readonly mode: Exclude<AutonomousTokenMode, "off">;
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly settlementMaxPendingMs: number;
  readonly settlementDustUsd: number;
}

function operationRecord(input: {
  readonly context: AutonomousExecutionContext;
  readonly id: string;
  readonly candidateId: string | null;
  readonly positionId: string | null;
  readonly poolAddress: string;
  readonly tokenMint: string;
  readonly operationType: ExecutionOperationRecord["operationType"];
  readonly status: ExecutionOperationRecord["status"];
  readonly amountAtomic: string | null;
  readonly txSignature: string | null;
  readonly error: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}): ExecutionOperationRecord {
  return {
    id: input.id,
    walletAddress: input.context.walletAddress,
    agentInstanceId: input.context.agentInstanceId,
    candidateId: input.candidateId,
    positionId: input.positionId,
    poolAddress: input.poolAddress,
    tokenMint: input.tokenMint,
    operationType: input.operationType,
    status: input.status,
    amountAtomic: input.amountAtomic,
    txSignature: input.txSignature,
    error: input.error,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

function settlementJobsForReceipts(input: {
  readonly context: AutonomousExecutionContext;
  readonly positionId: string;
  readonly poolAddress: string;
  readonly receipts: EntryPreparationOutcome["receipts"];
  readonly now: number;
}): ReadonlyArray<SettlementJobRecord> {
  return input.receipts.map((receipt) => ({
    id: randomUUID(),
    walletAddress: input.context.walletAddress,
    agentInstanceId: input.context.agentInstanceId,
    positionId: input.positionId,
    poolAddress: input.poolAddress,
    tokenMint: receipt.outputMint,
    amountAtomic: receipt.acquiredAmountAtomic.toString(),
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: input.now,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: input.now + input.context.settlementMaxPendingMs,
    error: null,
    createdAt: input.now,
    updatedAt: input.now,
  }));
}

/**
 * Execute a live decision. `entryPrep` is only used for ENTER actions; callers
 * must still provide it because the function signature does not conditionally
 * expose the dependency.
 */
/** Live-execution dependency and pool shapes (mirrors executeLive's contract). */
type LiveExecDeps = Parameters<typeof executeLive>[0];
type LiveExecPool = Parameters<typeof executeLive>[2];

/** Minimal rotation-arm dependency surface (shared by the paper + live EXIT paths). */
interface RotationArmDeps {
  readonly db: LiveExecDeps["db"];
  readonly rotationArmMs?: number | undefined;
  readonly poolAprByAddress?:
    | ReadonlyMap<
        string,
        { feeAprPct: number; tvlUsd?: number | undefined; measured?: boolean | undefined }
      >
    | undefined;
  readonly runnerMinFeeApr?: number | undefined;
}

/** Live EXIT result data (adapter withdrawal + sweep accounting). */
type LiveExitResultData = Effect.Success<ReturnType<AdapterApi["exitPosition"]>>;

function targetPositionId(decision: AgentDecision, pos: PositionRecord | undefined): string | null {
  return decision.positionId ?? pos?.positionId ?? null;
}

function finalAuditPositionIds(
  decision: AgentDecision,
  pos: PositionRecord | undefined,
  positionIds: readonly string[],
): readonly (string | null)[] {
  if (decision.action === "ENTER" && positionIds.length > 0) return [...new Set(positionIds)];
  return [targetPositionId(decision, pos)];
}

function exitTxEvidence(exitResultData: LiveExitResultData | null) {
  const candidates = [
    ...(exitResultData?.txSignatures ?? []),
    ...(exitResultData?.txSignature ? [exitResultData.txSignature] : []),
  ];
  const txSignatures = [
    ...new Set(
      candidates.filter(
        (signature) =>
          signature.length > 0 && signature !== "batch-confirmed" && signature !== "empty-reap",
      ),
    ),
  ];
  return { txSignature: txSignatures[0] ?? null, txSignatures };
}

/**
 * Rug detection: a live position closed at a catastrophic realized loss arms
 * `token_rug_block` for its non-stable legs. A metadata write failure fails
 * open (warn) — it must never block the close or the cycle.
 */
function armLiveRugBlocks(input: {
  readonly db: LiveExecDeps["db"];
  readonly poolAddress: string;
  readonly realizedPnlUsd: number | null;
  readonly depositedUsd: number;
  readonly rugExitLossPct?: number | undefined;
  readonly rugTokenBlockMs?: number | undefined;
  readonly stablecoinMints?: ReadonlySet<string> | undefined;
  readonly tokenX?: string | undefined;
  readonly tokenY?: string | undefined;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const mints = rugBlockMints({
      realizedPnlUsd: input.realizedPnlUsd,
      depositedUsd: input.depositedUsd,
      rugExitLossPct: input.rugExitLossPct ?? 0.5,
      stablecoinMints: input.stablecoinMints,
      tokenX: input.tokenX,
      tokenY: input.tokenY,
    });
    if (mints.length === 0) return;
    const expiresAt = Date.now() + (input.rugTokenBlockMs ?? 604_800_000);
    for (const mint of mints) {
      yield* input.db.setMetadata(`token_rug_block:${mint}`, String(expiresAt)).pipe(
        Effect.catch((err) =>
          Effect.sync(() =>
            logger.warn("Failed to record rug-token block", {
              pool: input.poolAddress,
              mint,
              error: String(err),
            }),
          ),
        ),
      );
    }
  });
}

/** Planned entry-operation ledger row (autonomous mode only). Null = skipped. */
function planLiveEntryOperation(
  deps: LiveExecDeps,
  decision: AgentDecision,
  poolTokenX: string | undefined,
): Effect.Effect<
  { readonly operation: ExecutionOperationRecord | null; readonly fatalError: string | null },
  never
> {
  const autonomous = deps.autonomous;
  if (!(decision.action === "ENTER" && decision.positionSizeUsd && autonomous && poolTokenX)) {
    return Effect.succeed({ operation: null, fatalError: null });
  }
  return Effect.gen(function* () {
    const now = Date.now();
    const operation = operationRecord({
      context: autonomous,
      id: randomUUID(),
      candidateId: null,
      positionId: null,
      poolAddress: decision.poolAddress,
      tokenMint: poolTokenX,
      operationType: "entry",
      status: "planned",
      amountAtomic: null,
      txSignature: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
    const persisted = yield* deps.db.saveExecutionOperation(operation).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!persisted) {
      return {
        operation: null,
        fatalError: "Unable to persist entry operation before execution",
      };
    }
    return { operation, fatalError: null };
  });
}

/** Live SOL gate: deficit-sized top-up swap, balance read, entry minimum.
 * A planned entry operation is failed-closed here so the ledger never keeps
 * a dangling 'planned' row. */
/**
 * Align the automatic top-up with the live-entry SOL reserve, sized to the
 * ACTUAL DEFICIT (plus a slippage/fee buffer), not the full reserve. When the
 * balance read fails (null), skip the top-up entirely.
 */
function topUpSolReserve(
  adapter: AdapterApi,
  entryReserveSol: number,
  solPriceUsd: number,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const preSwapSol = yield* adapter.getNativeSolBalance().pipe(
      Effect.map((lamports) => Number(lamports) / 1e9),
      Effect.catch(() => Effect.succeed(null)),
    );
    if (preSwapSol === null || preSwapSol >= entryReserveSol) return;
    const deficitSol = entryReserveSol - preSwapSol;
    // Prefer a live SOL price from the adapter's price chain over the static
    // config fallback; a failed lookup falls back to the config value.
    const liveSolPrice = yield* adapter.getTokenPrices([SOL_MINT], { useFallback: false }).pipe(
      Effect.map((prices) => prices[SOL_MINT]),
      Effect.catch(() => Effect.succeed(undefined)),
    );
    const effectiveSolPrice = liveSolPrice != null && liveSolPrice > 0 ? liveSolPrice : solPriceUsd;
    const topUpUsdc =
      effectiveSolPrice > 0
        ? Math.max(GAS_TOP_UP_USDC, Math.ceil(deficitSol * effectiveSolPrice * 1.2))
        : GAS_TOP_UP_USDC;
    yield* adapter.swapUSDCForSOL(entryReserveSol, topUpUsdc).pipe(Effect.catch(() => Effect.void));
  });
}

/** Abandon a planned entry operation (failed) so the ledger keeps no dangling row. */
function failPlannedEntryOp(
  db: DbApi,
  operation: ExecutionOperationRecord,
  error: string,
): Effect.Effect<void, never> {
  return db
    .saveExecutionOperation({
      ...operation,
      status: "failed",
      error,
      updatedAt: Date.now(),
    })
    .pipe(Effect.catch(() => Effect.void));
}

function checkLiveEntrySolGate(
  deps: LiveExecDeps,
  solPriceUsd: number,
  entryOperation: ExecutionOperationRecord | null,
): Effect.Effect<{ readonly fatalError: string | null }, never> {
  const autonomous = deps.autonomous;
  return Effect.gen(function* () {
    // Align the automatic top-up with the live-entry SOL reserve, but size the
    // swap to the ACTUAL DEFICIT (plus a slippage/fee buffer), not the full
    // reserve. When the balance read fails (null), skip the top-up entirely.
    const entryReserveSol = Number(SOL_GAS_TOP_UP_THRESHOLD_LAMPORTS) / 1e9;
    yield* topUpSolReserve(deps.adapter, entryReserveSol, solPriceUsd);
    const nativeBalance = yield* deps.adapter.getNativeSolBalance().pipe(
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      Effect.map((lamports) => ({ value: lamports, error: undefined as string | undefined })),
      Effect.catch((err) =>
        Effect.succeed({
          value: null,
          error: `Unable to read native SOL balance: ${err instanceof Error ? err.message : String(err)}`,
        }),
      ),
    );
    // A planned entry operation is abandoned here — the ENTER is rejected by
    // the SOL gate before any on-chain action. Close it out (failed) so the
    // execution_operations ledger does not retain a dangling 'planned' row.
    if (nativeBalance.value === null) {
      const error = nativeBalance.error ?? "Unable to read native SOL balance";
      if (autonomous && entryOperation) {
        yield* failPlannedEntryOp(deps.db, entryOperation, error);
      }
      return { fatalError: error };
    }
    const solBalance = nativeBalance.value;
    if (solBalance < MIN_SOL_FOR_ENTRY_LAMPORTS) {
      const availableLamports = Number(solBalance);
      const neededLamports = Number(MIN_SOL_FOR_ENTRY_LAMPORTS);
      const reserve = neededLamports - Number(MIN_SOL_FOR_GAS_LAMPORTS);
      const availableHuman = (availableLamports / 1e9).toFixed(4);
      const neededHuman = (neededLamports / 1e9).toFixed(4);
      const reserveHuman = (reserve / 1e9).toFixed(4);
      console.warn(
        `Insufficient SOL for ENTER — available ${availableHuman} SOL, need ${neededHuman} SOL ` +
          `(gas ${(Number(MIN_SOL_FOR_GAS_LAMPORTS) / 1e9).toFixed(4)} + rent/fee reserve ${reserveHuman})`,
      );
      const error =
        `Insufficient SOL for ENTER — available: ${availableHuman} SOL, ` +
        `needed: ${neededHuman} SOL, ` +
        `reserve: ${reserveHuman} SOL`;
      if (autonomous && entryOperation) {
        yield* failPlannedEntryOp(deps.db, entryOperation, error);
      }
      return { fatalError: error };
    }
    return { fatalError: null };
  });
}

/** Persist rollback settlement jobs + the rollback operation row. Returns persistence ok. */
function persistRollbackSettlements(
  deps: LiveExecDeps,
  decision: AgentDecision,
  autonomous: AutonomousExecutionContext,
  entryOperation: ExecutionOperationRecord,
  rollbackPositionId: string,
  receipts: EntryPreparationOutcome["receipts"],
  opStatus: "retryable" | "failed",
  opError: string,
  now: number,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    let settlementPersisted = true;
    for (const job of settlementJobsForReceipts({
      context: autonomous,
      positionId: rollbackPositionId,
      poolAddress: decision.poolAddress,
      receipts,
      now,
    })) {
      yield* deps.db.saveSettlementJob(job).pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            settlementPersisted = false;
          }),
        ),
      );
      if (!settlementPersisted) {
        deps.reconcileRequestedPools?.add(decision.poolAddress);
        yield* deps.db
          .saveSafetyPause({
            walletAddress: autonomous.walletAddress,
            agentInstanceId: autonomous.agentInstanceId,
            reason: "settlement_persistence_failed",
            triggeredAt: now,
            resolvedAt: null,
          })
          .pipe(Effect.catch(() => Effect.void));
        break;
      }
    }
    if (settlementPersisted) {
      yield* deps.db
        .saveExecutionOperation({
          ...entryOperation,
          operationType: "rollback",
          status: opStatus,
          error: opError,
          updatedAt: now,
        })
        .pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              settlementPersisted = false;
            }),
          ),
        );
    }
    if (!settlementPersisted) {
      deps.reconcileRequestedPools?.add(decision.poolAddress);
      yield* deps.db
        .saveSafetyPause({
          walletAddress: autonomous.walletAddress,
          agentInstanceId: autonomous.agentInstanceId,
          reason: "settlement_persistence_failed",
          triggeredAt: now,
          resolvedAt: null,
        })
        .pipe(Effect.catch(() => Effect.void));
    }
    return settlementPersisted;
  });
}

/**
 * Cash cost of the entry-prep swaps (slippage vs prep-time spot + on-chain
 * tx fees incl. Jupiter priority fees), summed over receipts. Prep settles
 * BEFORE the adapter's entry-overhead snapshot, so without this the cost
 * never entered PnL — at $5 sizes it is 0.4-6% of the position, unbooked.
 * Returns 0 when no prep ran (no receipts = no swaps), and null when any
 * receipt is unpriceable — unknown cost must poison entry overhead to
 * null (realized stays unresolved), never fabricate a zero.
 */
export function bookedPrepCostUsd(
  preparation: EntryPreparationOutcome | null | undefined,
): number | null {
  if (!preparation || preparation.receipts.length === 0) return 0;
  let totalUsd = 0;
  for (const receipt of preparation.receipts) {
    const costUsd = prepReceiptCostUsd(receipt);
    if (costUsd === null) return null;
    totalUsd += costUsd;
  }
  return totalUsd;
}

/** One receipt's booked cost, or null when any component is unknown. */
function prepReceiptCostUsd(receipt: EntryPreparationReceipt): number | null {
  const { inputUsd, acquiredUsd, feeUsd } = receipt;
  // Zero acquired on a positive input means the fill read lagged the swap
  // (acquiredFill floors at 0): pricing it as $0 acquired would charge the
  // FULL input as "cost". Treat as unknown — never as a known zero fill.
  if (receipt.inputAmountAtomic > 0n && receipt.acquiredAmountAtomic === 0n) return null;
  if (inputUsd == null || acquiredUsd == null || feeUsd == null) return null;
  if (!Number.isFinite(inputUsd) || !Number.isFinite(acquiredUsd) || !Number.isFinite(feeUsd)) {
    return null;
  }
  return Math.max(0, inputUsd - acquiredUsd) + feeUsd;
}

/** Fund the ENTER legs via entry-prep; failed funding persists rollback settlements.
 * A failed prep never reaches the chain — the ENTER is rejected deterministically. */
function prepareLiveEntryTokens(
  deps: LiveExecDeps,
  decision: AgentDecision,
  entrySingleSidedSide: EntrySingleSidedSide | undefined,
  entryOperation: ExecutionOperationRecord | null,
): Effect.Effect<
  {
    readonly preparation: EntryPreparationOutcome | null;
    readonly fatalError: string | null;
  },
  never
> {
  const autonomous = deps.autonomous;
  return Effect.gen(function* () {
    const prepSizeUsd = decision.positionSizeUsd ?? 0;
    const prepResult = yield* deps.entryPrep
      .prepareEntryTokens(
        decision.poolAddress,
        prepSizeUsd,
        entrySingleSidedSide !== undefined ? { onlySide: entrySingleSidedSide } : undefined,
      )
      .pipe(
        Effect.matchEffect({
          onSuccess: (outcome) =>
            Effect.succeed({
              outcome: outcome ?? null,
              partial: null,
              // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
              error: undefined as string | undefined,
            }),
          onFailure: (err) => {
            const partial = err instanceof EntryPrepError ? (err.partialPreparation ?? null) : null;
            return Effect.succeed({
              outcome: null,
              partial,
              error: `Entry token preparation failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          },
        }),
      );
    if (prepResult.error) {
      if (autonomous && entryOperation) {
        const now = Date.now();
        yield* persistRollbackSettlements(
          deps,
          decision,
          autonomous,
          entryOperation,
          `rollback:${entryOperation.id}`,
          prepResult.partial?.receipts ?? [],
          prepResult.partial ? "retryable" : "failed",
          prepResult.error,
          now,
        );
      }
      console.warn(prepResult.error, { pool: decision.poolAddress });
      return { preparation: null, fatalError: prepResult.error };
    }
    if (entryOperation) {
      const preparedOperation = {
        ...entryOperation,
        status: "prepared" as const,
        updatedAt: Date.now(),
      };
      yield* deps.db
        .saveExecutionOperation(preparedOperation)
        .pipe(Effect.catch(() => Effect.void));
    }
    return { preparation: prepResult.outcome, fatalError: null };
  });
}

/** Owner contract for the live ENTER position record. */
interface LivePositionInput {
  readonly decision: AgentDecision;
  readonly pool: LiveExecPool;
  readonly positionPubKey: string;
  readonly depositedUsd: number;
  readonly amountXUsd: number;
  readonly amountYUsd: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly entryDipOffsetBins?: number | undefined;
  readonly signalTimestamp?: number | undefined;
  readonly signalSnapshotId?: number | undefined;
  /** Measured cash spent beyond the deposit (rent + fee + wrap). */
  readonly entryOverheadUsd?: number | null | undefined;
  /** SOL price at entry for SOL-denominated realized PnL. */
  readonly entrySolPriceUsd?: number | null | undefined;
  /** Resolved deposit distribution actually executed (preserved through
   *  rebalances via the position record). */
  readonly entryStrategySpec?: EntryStrategySpec | undefined;
}

/** Entry distribution for the live record: the executed spec wins, then the
 *  decision's lane-resolved spec, else null (legacy Spot fallback). */
function liveEntryDistribution(input: LivePositionInput): EntryStrategySpec | null {
  return input.entryStrategySpec ?? input.decision.entryStrategySpec ?? null;
}

/** Build the live ENTER PositionRecord from the adapter's executed deposit. */
function makeLivePositionRecord(input: LivePositionInput): PositionRecord {
  const { decision, pool } = input;
  const dipEntry = (input.entryDipOffsetBins ?? 0) !== 0;
  return {
    positionId: input.positionPubKey,
    poolAddress: decision.poolAddress,
    positionPubKey: input.positionPubKey,
    depositedUsd: input.depositedUsd,
    currentValueUsd: input.depositedUsd,
    tokenXSymbol: pool.tokenXSymbol,
    tokenYSymbol: pool.tokenYSymbol,
    tokenXMint: pool.tokenX,
    tokenYMint: pool.tokenY,
    activeBinId: pool.activeBinId,
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
    timestamp: Date.now(),
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: Date.now(),
    trailingStopThreshold: null,
    highestValueUsd: null,
    lastRebalanceAt: 0,
    paperExitedAt: null,
    entrySignalTimestamp: input.signalTimestamp ?? null,
    entrySignalSnapshotId: input.signalSnapshotId ?? null,
    entryPriceUsd: pool.currentPrice,
    entryAmountXUsd: input.amountXUsd,
    entryAmountYUsd: input.amountYUsd,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    closedAt: null,
    realizedPnlUsd: null,
    entrySolPriceUsd: solPriceOrNull(input.entrySolPriceUsd),
    realizedPnlSol: null,
    positionMode: decision.positionMode ?? null,
    tpLadderJson: decision.tpLadderJson ?? null,
    invalidationStopPrice: decision.invalidationStopPrice ?? null,
    launchRunner: dipEntry ? true : null,
    launchRunnerSteps: dipEntry ? 0 : null,
    launchRunnerAnchorPrice: dipEntry ? pool.currentPrice : null,
    // Valuation anchor stamped at ENTER (bin + price + value), mirroring the
    // paper record: runner chase-up measures drift from this bin, and live
    // previously left it null so no drift anchor existed on-chain.
    valuationAnchorPriceUsd: pool.currentPrice,
    valuationAnchorBinId: pool.activeBinId,
    valuationAnchorValueUsd: input.depositedUsd,
    valuationAnchorQuotePriceUsd: poolQuotePriceUsd(pool),
    entryOverheadUsd: input.entryOverheadUsd,
    entryDistribution: liveEntryDistribution(input),
    redistributionAnchorBinId: pool.activeBinId,
  };
}

/**
 * Adapter ENTER attempt with success/error settlement (never throws: the
 * caller branches on result nullability).
 */
function enterPositionAttempt(
  adapter: AdapterApi,
  poolAddress: string,
  lowerBinId: number,
  upperBinId: number,
  positionSizeUsd: number,
  entryStrategySpec: EntryStrategySpec,
  entrySingleSidedSide: EntrySingleSidedSide | undefined,
) {
  return adapter
    .enterPosition(poolAddress, lowerBinId, upperBinId, positionSizeUsd, {
      strategySpec: entryStrategySpec,
      ...(entrySingleSidedSide !== undefined
        ? { forceSingleSided: entrySingleSidedSide }
        : undefined),
    })
    .pipe(
      Effect.tap((r) =>
        Effect.sync(() =>
          console.info("Live position entered", {
            pool: poolAddress,
            position: r.positionPubKey,
            tx: r.txSignature,
          }),
        ),
      ),
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      Effect.map((r) => ({ result: r, error: undefined as string | undefined })),
      Effect.catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error("Live ENTER failed", {
          pool: poolAddress,
          err: msg,
        });
        return Effect.succeed({ result: null, error: msg });
      }),
    );
}

/** G7 yield-regression baseline for non-launch positions (launch has its own lifecycle). */
function recordYieldBaseline(
  db: DbApi,
  pos: PositionRecord,
  entryAprPct: number | undefined,
): Effect.Effect<void, never> {
  if (pos.positionMode === "launch") return Effect.void;
  return persistMetadataIfSupported(
    db,
    `yieldbase:${pos.positionId}`,
    JSON.stringify({ entryAprPct: entryAprPct ?? 0, at: Date.now() }),
  );
}

/** Confirm the planned entry operation on success (autonomous ledger continuity). */
function confirmEnterOperation(
  db: DbApi,
  entryOperation: ExecutionOperationRecord | null,
  positionId: string,
  txSignature: string,
): Effect.Effect<void, never> {
  if (!entryOperation) return Effect.void;
  return db
    .saveExecutionOperation({
      ...entryOperation,
      positionId,
      status: "confirmed",
      txSignature,
      updatedAt: Date.now(),
    })
    .pipe(Effect.catch(() => Effect.void));
}

/** Roll back a failed ENTER (autonomous mode with funding receipts only). */
function rollbackFailedEnter(
  deps: LiveExecDeps,
  decision: AgentDecision,
  autonomous: AutonomousExecutionContext | null | undefined,
  entryOperation: ExecutionOperationRecord | null,
  preparation: EntryPreparationOutcome | null,
  error: string | undefined,
): Effect.Effect<void, never> {
  if (!autonomous || !entryOperation || !preparation) return Effect.void;
  return persistRollbackSettlements(
    deps,
    decision,
    autonomous,
    entryOperation,
    `rollback:${entryOperation.id}`,
    preparation.receipts,
    "retryable",
    error ?? "Position entry failed after funding swaps",
    Date.now(),
  ).pipe(Effect.map(() => undefined));
}

/** Execute the live ENTER: range, deposit, ledger row, failure rollback. */
function executeLiveEnterPosition(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  entryStrategySpec: EntryStrategySpec,
  entryRangeHalfWidth: number | undefined,
  entryRangeBounds: { readonly lowerBinId: number; readonly upperBinId: number } | undefined,
  entryDipOffsetBins: number | undefined,
  entrySingleSidedSide: EntrySingleSidedSide | undefined,
  signalTimestamp: number | undefined,
  signalSnapshotId: number | undefined,
  preparation: EntryPreparationOutcome | null,
  entryOperation: ExecutionOperationRecord | null,
): Effect.Effect<DecisionExecutionResult, never> {
  const autonomous = deps.autonomous;
  return Effect.gen(function* () {
    const positionSizeUsd = decision.positionSizeUsd ?? 0;
    const recommended = resolveEntryRangeForExecution(
      deps.strategy,
      entryRangeBounds,
      pool.activeBinId,
      pool.binStep,
      entryRangeHalfWidth,
      entryDipOffsetBins,
    );
    const enterResult = yield* enterPositionAttempt(
      deps.adapter,
      decision.poolAddress,
      recommended.lowerBinId,
      recommended.upperBinId,
      positionSizeUsd,
      entryStrategySpec,
      entrySingleSidedSide,
    );
    if (!enterResult.result) {
      yield* rollbackFailedEnter(
        deps,
        decision,
        autonomous,
        entryOperation,
        preparation,
        enterResult.error,
      );
      return { executed: false, error: enterResult.error };
    }
    // Entry overhead = adapter-measured rent/fee/wrap PLUS prep-swap cost
    // (slippage + Jupiter fees settle before the adapter snapshot). Either
    // side unknown → overhead unknown (null), never a fabricated partial.
    const prepCostUsd = bookedPrepCostUsd(preparation);
    const adapterOverheadUsd = enterResult.result.entryOverheadUsd ?? null;
    const entryOverheadUsd =
      prepCostUsd == null || adapterOverheadUsd == null ? null : adapterOverheadUsd + prepCostUsd;
    const pos = makeLivePositionRecord({
      decision,
      pool,
      positionPubKey: enterResult.result.positionPubKey,
      depositedUsd: positionSizeUsd,
      amountXUsd: enterResult.result.amountXUsd,
      amountYUsd: enterResult.result.amountYUsd,
      lowerBinId: recommended.lowerBinId,
      upperBinId: recommended.upperBinId,
      entryDipOffsetBins,
      signalTimestamp,
      signalSnapshotId,
      entryOverheadUsd,
      entrySolPriceUsd: liveCycleSolPriceUsd(deps),
      entryStrategySpec,
    });
    deps.trackedPositions.set(pos.positionId, pos);
    yield* persist(`savePosition ${pos.positionId}`, deps.db.savePosition(pos));
    // G7 yield-regression baseline: the entry-time fee APR, recorded for
    // non-launch positions (launch has its own lifecycle).
    yield* recordYieldBaseline(deps.db, pos, deps.entryAprPct);
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "ENTER",
        valueUsd: positionSizeUsd,
        feesUsd: null,
        price: pool.currentPrice,
        metadata: {
          lowerBinId: pos.lowerBinId,
          upperBinId: pos.upperBinId,
          txSignature: enterResult.result.txSignature,
          depositMode: enterResult.result.depositMode,
          ...fillVerifiedMetadataField(enterResult.result.fillVerified),
          strategySpec: entryStrategySpec,
          strategyId: strategyIdOf(pos),
          ...supportRangeEventFields(decision),
          entryOverheadUsd: pos.entryOverheadUsd ?? null,
          prepCostUsd,
          prepReceipts: (preparation?.receipts ?? []).map((r) => ({
            inputMint: r.inputMint,
            outputMint: r.outputMint,
            inputAmountAtomic: r.inputAmountAtomic.toString(),
            acquiredAmountAtomic: r.acquiredAmountAtomic.toString(),
            txSignature: r.txSignature,
            inputUsd: r.inputUsd ?? null,
            acquiredUsd: r.acquiredUsd ?? null,
            feeUsd: r.feeUsd ?? null,
          })),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    yield* persistSupportRangeEntryMetadata(deps.db, decision, pos.positionId, pool.currentPrice);
    if (enterResult.result.fillVerified === false) {
      yield* warnFillUnverified(deps, decision, pos, enterResult.result.txSignature);
    }
    yield* confirmEnterOperation(
      deps.db,
      entryOperation,
      pos.positionId,
      enterResult.result.txSignature,
    );
    return { executed: true, error: undefined, positionIds: [pos.positionId] };
  });
}

/** Planned exit-operation ledger row (autonomous mode only). */
function planLiveExitOperation(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord | undefined,
): Effect.Effect<
  {
    readonly exitOperation: ExecutionOperationRecord | null;
    readonly fatalError: string | null;
  },
  never
> {
  const autonomous = deps.autonomous;
  if (!autonomous || !pos || !pool.tokenX) {
    return Effect.succeed({ exitOperation: null, fatalError: null });
  }
  const tokenX = pool.tokenX;
  return Effect.gen(function* () {
    const now = Date.now();
    const exitOperation = operationRecord({
      context: autonomous,
      id: randomUUID(),
      candidateId: deps.candidateId ?? null,
      positionId: pos.positionId,
      poolAddress: decision.poolAddress,
      tokenMint: tokenX,
      operationType: "exit",
      status: "planned",
      amountAtomic: null,
      txSignature: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
    const persisted = yield* deps.db.saveExecutionOperation(exitOperation).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!persisted) {
      return {
        exitOperation: null,
        fatalError: "Unable to persist exit operation before execution",
      };
    }
    return { exitOperation, fatalError: null };
  });
}

function partialWithdrawalJson(partial: NonNullable<PositionCloseError["partialWithdrawal"]>) {
  return {
    tokenXMint: partial.tokenXMint ?? null,
    tokenYMint: partial.tokenYMint ?? null,
    withdrawnXAtomic: partial.withdrawnXAtomic ?? null,
    withdrawnYAtomic: partial.withdrawnYAtomic ?? null,
    withdrawnXMeasured: partial.withdrawnXMeasured ?? null,
    withdrawnYMeasured: partial.withdrawnYMeasured ?? null,
  };
}

function closeAttemptMetadata(
  closeError: PositionCloseError | null,
  message: string,
  exitReason: string,
) {
  const base = {
    phase: "attempt",
    pendingVerification: true,
    error: message,
    exitReason,
  };
  if (closeError === null) {
    return {
      ...base,
      outcome: "unknown",
      stage: "post_broadcast",
      confirmedTxSignatures: [],
      submittedTxSignature: null,
      failedIndex: null,
      transactionCount: 0,
    };
  }
  const result = {
    ...base,
    outcome: closeError.outcome,
    stage: closeError.stage,
    confirmedTxSignatures: closeError.confirmedTxSignatures,
    submittedTxSignature: closeError.submittedTxSignature,
    failedIndex: closeError.failedIndex,
    transactionCount: closeError.transactionCount,
  };
  if (closeError.partialWithdrawal !== undefined) {
    return {
      ...result,
      partialWithdrawal: partialWithdrawalJson(closeError.partialWithdrawal),
    };
  }
  return result;
}

function recordExitAttempt(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  closeError: PositionCloseError | null,
  message: string,
): Effect.Effect<void, never> {
  return deps.db
    .savePositionEvent({
      id: randomUUID(),
      poolAddress: decision.poolAddress,
      positionPubKey: pos.positionPubKey,
      positionId: pos.positionId,
      event: "EXIT_ATTEMPT",
      valueUsd: null,
      feesUsd: null,
      price: null,
      metadata: closeAttemptMetadata(closeError, message, decision.reasoning),
      createdAt: Date.now(),
    })
    .pipe(Effect.catch(() => Effect.void));
}

function clearNotSubmittedPending(
  db: LiveExecDeps["db"],
  pos: PositionRecord,
  closeError: PositionCloseError | null,
) {
  if (closeError?.outcome !== "not_submitted") return Effect.succeed(false);
  return db.clearClosePendingVerification(pos.positionId).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
    Effect.tap(() =>
      Effect.sync(() => {
        pos.closePendingVerificationAt = null;
      }),
    ),
  );
}

function handleLiveExitFailure<T>(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  err: T,
) {
  const closeError = err instanceof PositionCloseError ? err : null;
  const message = err instanceof Error ? err.message : String(err);
  return Effect.gen(function* () {
    if (yield* clearNotSubmittedPending(deps.db, pos, closeError)) {
      console.error("Live EXIT failed", { pool: decision.poolAddress, err: message });
      return { result: null, error: message, closeError };
    }
    yield* recordExitAttempt(deps, decision, pos, closeError, message);
    console.error("Live EXIT failed", { pool: decision.poolAddress, err: message });
    return { result: null, error: message, closeError };
  });
}

function saveFailedExitOperation(
  db: LiveExecDeps["db"],
  operation: ExecutionOperationRecord,
  closeError: PositionCloseError | null,
  error: string,
): Effect.Effect<void, never> {
  const unknown = closeError?.outcome !== "not_submitted";
  return db
    .saveExecutionOperation({
      ...operation,
      status: unknown ? "submitted" : "failed",
      txSignature: closeError?.submittedTxSignature ?? operation.txSignature,
      error,
      updatedAt: Date.now(),
    })
    .pipe(Effect.catch(() => Effect.void));
}

function preparePendingClose(
  deps: LiveExecDeps,
  pos: PositionRecord,
  exitOperation: ExecutionOperationRecord | null,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    const pendingAt = Date.now();
    const marked = yield* deps.db.markClosePendingVerification(pos.positionId, pendingAt).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!marked) return false;
    pos.closePendingVerificationAt = pendingAt;
    if (exitOperation) {
      yield* deps.db
        .saveExecutionOperation({ ...exitOperation, status: "submitted", updatedAt: pendingAt })
        .pipe(Effect.catch(() => Effect.void));
    }
    return true;
  });
}

/**
 * Confirmed exit-operation row. The planned row keyed tokenX from the scan
 * pool (adapter mints are only known after the close), so correct it to the
 * authoritative lbPair mint the withdrawal was measured against when the
 * adapter reported one.
 */
function confirmedExitOperation(
  exitOperation: ExecutionOperationRecord,
  result: LiveExitResultData,
): ExecutionOperationRecord {
  const confirmed: ExecutionOperationRecord = {
    ...exitOperation,
    status: "confirmed",
    txSignature: result.txSignature,
    updatedAt: Date.now(),
  };
  return result.tokenXMint ? { ...confirmed, tokenMint: result.tokenXMint } : confirmed;
}

/** Run the on-chain EXIT + confirm/fail bookkeeping for a live position row. */
function runLiveExitPosition(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  positionPubKey: string,
  exitOperation: ExecutionOperationRecord | null,
): Effect.Effect<
  {
    readonly exited: boolean;
    readonly exitError: string | undefined;
    readonly exitResultData: LiveExitResultData | null;
    readonly closeError: PositionCloseError | null;
  },
  never
> {
  return Effect.gen(function* () {
    if (!(yield* preparePendingClose(deps, pos, exitOperation))) {
      return {
        exited: false,
        exitError: "Unable to persist pending close verification before EXIT",
        exitResultData: null,
        closeError: null,
      };
    }
    const exitResult = yield* deps.adapter
      .exitPosition(decision.poolAddress, positionPubKey, {
        entryOverheadUsd: pos.entryOverheadUsd ?? undefined,
      })
      .pipe(
        Effect.tap(() =>
          Effect.sync(() =>
            console.info("Live position exited", {
              pool: decision.poolAddress,
              position: pos.positionPubKey,
            }),
          ),
        ),
        Effect.map((result) => ({ result, error: undefined, closeError: null })),
        Effect.catch((err) => handleLiveExitFailure(deps, decision, pos, err)),
      );
    const exited = exitResult.result !== null;
    const exitError = exitResult.error;
    const exitResultData = exitResult.result;
    if (exited) deps.trackedPositions.delete(pos.positionId);
    if (exitOperation && exitResult.result) {
      const confirmedOperation = confirmedExitOperation(exitOperation, exitResult.result);
      yield* deps.db
        .saveExecutionOperation(confirmedOperation)
        .pipe(Effect.catch(() => Effect.void));
    }
    if (!exited) {
      if (exitOperation) {
        yield* saveFailedExitOperation(
          deps.db,
          exitOperation,
          exitResult.closeError,
          exitError ?? "Live EXIT failed",
        );
      }
      deps.reconcileRequestedPools?.add(decision.poolAddress);
    }
    return { exited, exitError, exitResultData, closeError: exitResult.closeError };
  });
}

/** Settlement-attributable EXIT: persist sale settlements, book the sweep CLAIMs,
 * realize withdrawal-based PnL, tombstone empty reaps, arm rug blocks, EXIT event. */
/** Tombstone a reaped-empty pubkey so reconcile never re-discovers the ghost
 * account. Bounded so a later legit refill is eventually re-admitted. */
function tombstoneReapedEmpty(
  db: LiveExecDeps["db"],
  positionPubKey: string | null,
  isEmptyReap: boolean | undefined,
): Effect.Effect<void, never> {
  if (isEmptyReap !== true || positionPubKey == null) return Effect.void;
  return persist(
    `tombstone empty ${positionPubKey}`,
    db.setMetadata(
      `reaped_empty:${positionPubKey}`,
      String(Date.now() + EMPTY_REAP_REDISCOVERY_COOLDOWN_MS),
    ),
  );
}

/** Warn + memory-flag an EXIT that closed without USD pricing. */
function warnUnpricedExit(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
): Effect.Effect<void, never> {
  if (deps.unpricedExitWarnedPools !== undefined) {
    addBoundedSet(deps.unpricedExitWarnedPools, decision.poolAddress, MAX_WARNED_POOLS);
  }
  logger.warn(
    "EXIT closed without USD pricing (price feeds unresolved) — realized PnL recorded as n/a; raw amounts in event metadata",
    { pool: decision.poolAddress, position: pos.positionId },
  );
  return deps.memory
    ? deps.memory
        .upsert({
          category: "warning",
          content: `EXIT on ${decision.poolAddress} closed without USD pricing (price feeds unresolved) — realized PnL recorded as n/a; raw amounts in event metadata`,
          poolAddress: decision.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void))
    : Effect.void;
}

/** ENTER metadata field for the adapter fill proof (absent when unmeasured). */
function fillVerifiedMetadataField(
  fillVerified: boolean | undefined,
): { readonly fillVerified: boolean } | null {
  return fillVerified === undefined ? null : { fillVerified };
}

/** Warn + memory-flag a live ENTER booked fail-open without fill verification. */
function warnFillUnverified(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  txSignature: string,
): Effect.Effect<void, never> {
  const content = `ENTER on ${decision.poolAddress} landed without fill verification (post-mutation position read unverified after retries) — booked fail-open with fillVerified=false`;
  logger.warn(`[fill-verify-unverified] ${content}`, {
    pool: decision.poolAddress,
    position: pos.positionId,
    txSignature,
  });
  return deps.memory
    ? deps.memory
        .upsert({ category: "warning", content, poolAddress: decision.poolAddress })
        .pipe(Effect.catch(() => Effect.void))
    : Effect.void;
}

/** True for a parseable atomic amount strictly above zero. */
function isPositiveAtomic(amountAtomic: string | undefined): boolean {
  if (amountAtomic === undefined) return false;
  try {
    return BigInt(amountAtomic) > 0n;
  } catch {
    return false;
  }
}

/**
 * True when a POSITIVE withdrawn leg's adapter (lbPair) mint is absent or
 * disagrees with the scan pool mint. Settlement attribution keys jobs by the
 * adapter mints, so a disagreement must fail closed to the plain ledger
 * close — never guess which mint a measured amount belongs to (field
 * forensic 2026-12-13: scan-minted jobs substituted GM8Eys… for the
 * withdrawn STONK/BP legs while the amounts were exact).
 */
function settlementMintMismatch(
  exitResultData: LiveExitResultData,
  tokenX: string,
  tokenY: string,
): boolean {
  const legs = [
    {
      scanMint: tokenX,
      adapterMint: exitResultData.tokenXMint,
      amountAtomic: exitResultData.withdrawnXAtomic,
    },
    {
      scanMint: tokenY,
      adapterMint: exitResultData.tokenYMint,
      amountAtomic: exitResultData.withdrawnYAtomic,
    },
  ];
  return legs.some((leg) => isPositiveAtomic(leg.amountAtomic) && leg.adapterMint !== leg.scanMint);
}

/** Structured warn + warning-memory audit note for a mint-mismatch fallback. */
function warnSettlementMintMismatch(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  attribution: LiveAttributionInputs,
): Effect.Effect<void, never> {
  const content = `EXIT on ${decision.poolAddress} closed with scan-pool mints disagreeing with the adapter lbPair mints for a positive withdrawn leg — using authoritative adapter mints for settlement attribution`;
  logger.warn(`[settlement-mint-mismatch] ${content}`, {
    pool: decision.poolAddress,
    position: pos.positionId,
    scanTokenX: attribution.tokenX,
    scanTokenY: attribution.tokenY,
    adapterTokenX: attribution.exitResultData.tokenXMint ?? null,
    adapterTokenY: attribution.exitResultData.tokenYMint ?? null,
  });
  return deps.memory
    ? deps.memory
        .upsert({ category: "warning", content, poolAddress: decision.poolAddress })
        .pipe(Effect.catch(() => Effect.void))
    : Effect.void;
}

/**
 * A positive withdrawn leg without an adapter lbPair mint cannot be
 * attributed safely: legacy mocks / malformed results fail closed to the plain
 * ledger close. A PRESENT adapter mint always wins over scan-pool metadata.
 */
function settlementMissingAdapterMint(exitResultData: LiveExitResultData): boolean {
  const legs = [
    { adapterMint: exitResultData.tokenXMint, amountAtomic: exitResultData.withdrawnXAtomic },
    { adapterMint: exitResultData.tokenYMint, amountAtomic: exitResultData.withdrawnYAtomic },
  ];
  return legs.some(
    (leg) =>
      isPositiveAtomic(leg.amountAtomic) &&
      (leg.adapterMint === undefined || leg.adapterMint === ""),
  );
}

/** Authoritative mints for settlement attribution: adapter mints when present. */
function settlementAttributionMints(
  exitResultData: LiveExitResultData,
  tokenX: string,
  tokenY: string,
) {
  return {
    tokenX: exitResultData.tokenXMint ?? tokenX,
    tokenY: exitResultData.tokenYMint ?? tokenY,
  };
}

/**
 * Positive exit attributions: withdrawn legs + known-mint rewards above zero.
 * Leg mints are the ADAPTER's lbPair mints (the mints the amounts were
 * measured against); callers gate on `settlementMintMismatch` first, so a
 * positive leg reaching here always carries a verified adapter mint.
 * Allowlisted-stablecoin legs/rewards are direct cash (counted in the
 * adapter's direct-leg proceeds), never sold through a settlement job —
 * swapping already-$1 cash into SOL only pays slippage to lose it.
 */
function positiveAttributions(
  exitResultData: LiveExitResultData,
  stablecoinMints?: ReadonlySet<string>,
) {
  const isDirectCash = (mint: string) => mint === SOL_MINT || stablecoinMints?.has(mint) === true;
  const withdrawnLegs = [
    { mint: exitResultData.tokenXMint, amountAtomic: exitResultData.withdrawnXAtomic ?? "0" },
    { mint: exitResultData.tokenYMint, amountAtomic: exitResultData.withdrawnYAtomic ?? "0" },
  ].filter(
    (leg): leg is { mint: string; amountAtomic: string } =>
      leg.mint !== undefined && !isDirectCash(leg.mint),
  );
  return [
    ...withdrawnLegs,
    ...(exitResultData.sweptRewards ?? [])
      .filter((reward) => reward.mint !== "unknown" && stablecoinMints?.has(reward.mint) !== true)
      .map((reward) => ({ mint: reward.mint, amountAtomic: String(reward.amountAtomic) })),
  ].filter(({ amountAtomic }) => isPositiveAtomic(amountAtomic));
}

/**
 * Withdrawn atomic of the SOL pool leg, or "0" when neither leg is SOL.
 * Adapter lbPair mints win when present; the scan-mint fallback only decides
 * zero legs (the mismatch gate owns positive legs before attribution runs).
 */
function withdrawnSolLegAtomic(
  exitResultData: LiveExitResultData,
  tokenX: string,
  tokenY: string,
): string | undefined {
  if ((exitResultData.tokenXMint ?? tokenX) === SOL_MINT) return exitResultData.withdrawnXAtomic;
  if ((exitResultData.tokenYMint ?? tokenY) === SOL_MINT) return exitResultData.withdrawnYAtomic;
  return "0";
}

/** Direct SOL withdrawn by the close, valued at the EXIT cycle price. */
function settlementCloseSolProceedsUsd(
  exitResultData: LiveExitResultData,
  tokenX: string,
  tokenY: string,
  exitSolPriceUsd: number,
): number | null {
  const amountAtomic = withdrawnSolLegAtomic(exitResultData, tokenX, tokenY);
  if (amountAtomic === undefined) return null;
  let amount: bigint;
  try {
    amount = BigInt(amountAtomic);
  } catch {
    return null;
  }
  if (amount === 0n) return 0;
  if (amount < 0n || !(exitSolPriceUsd > 0)) return null;
  const proceedsUsd = atomicToUnits(amount, 9) * exitSolPriceUsd;
  return Number.isFinite(proceedsUsd) ? proceedsUsd : null;
}

/**
 * Settlement direct-leg stamps for an attributed exit. A real adapter
 * result carrying `directLegProceedsUsd` wins: a priced total stamps both
 * columns (close-SOL kept for v35 readers), an explicit null (direct leg
 * unmeasurable/unpriceable) nulls both so the settlement group stays NULL
 * instead of composing from the SOL-only leg. Legacy/mock results without
 * the field keep the v35 stamp, mirrored into the direct column so the
 * composition reads one value either way.
 */
function settlementDirectLegStamp(
  exitResultData: LiveExitResultData,
  closeSolProceedsUsd: number | null,
) {
  const directLegAtomics = exitResultData.directLegAtomics ?? null;
  let directLegAtomicsJson: string | null = null;
  if (directLegAtomics !== null) {
    try {
      directLegAtomicsJson = JSON.stringify(directLegAtomics);
    } catch {
      directLegAtomicsJson = null;
    }
  }
  const adapterDirect = exitResultData.directLegProceedsUsd;
  if (adapterDirect === undefined) {
    return {
      directLegProceedsUsd: closeSolProceedsUsd,
      closeSolProceedsUsd,
      directLegAtomicsJson,
    };
  }
  if (adapterDirect === null || !Number.isFinite(adapterDirect) || adapterDirect < 0) {
    return { directLegProceedsUsd: null, closeSolProceedsUsd: null, directLegAtomicsJson };
  }
  return { directLegProceedsUsd: adapterDirect, closeSolProceedsUsd, directLegAtomicsJson };
}

/** Persist one exit settlement job (true when stored). */
function persistExitSettlement(
  deps: LiveExecDeps,
  autonomous: AutonomousExecutionContext,
  decision: AgentDecision,
  pos: PositionRecord,
  item: { readonly mint: string; readonly amountAtomic: string },
  now: number,
): Effect.Effect<boolean, never> {
  const job: SettlementJobRecord = {
    id: randomUUID(),
    walletAddress: autonomous.walletAddress,
    agentInstanceId: autonomous.agentInstanceId,
    positionId: pos.positionId,
    poolAddress: decision.poolAddress,
    tokenMint: item.mint,
    amountAtomic: String(item.amountAtomic),
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: now,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: now + autonomous.settlementMaxPendingMs,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  return deps.db.saveSettlementJob(job).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
}

/** Flag a settlement-persistence failure for reconcile (never blocks the exit). */
function flagSettlementPersistenceFailure(
  deps: LiveExecDeps,
  autonomous: AutonomousExecutionContext,
  decision: AgentDecision,
  now: number,
): Effect.Effect<void, never> {
  deps.reconcileRequestedPools?.add(decision.poolAddress);
  return deps.db
    .saveSafetyPause({
      walletAddress: autonomous.walletAddress,
      agentInstanceId: autonomous.agentInstanceId,
      reason: "settlement_persistence_failed",
      triggeredAt: now,
      resolvedAt: null,
    })
    .pipe(Effect.catch(() => Effect.void));
}

/**
 * Credit one swept-fee claim: the cumulative, the fee_claims row when the
 * atomics are known, and the mirrored CLAIM event either way.
 *
 * Lives on both EXIT paths: this one (autonomous, behind chain attribution)
 * never credited the cumulatives nor booked a fee_claims row, so live rows
 * kept $0.00 lifetime fees across 82 swept closes (last row 2026-09-07) while
 * the events claimed otherwise — `prism status`, fee APR and the IL-dominance
 * fee leg all read zero.
 */
function creditSweptFees(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData,
  now: number,
): Effect.Effect<void, never> {
  const pendingFeeUsd = exitResultData.pendingFeeUsd;
  if (pendingFeeUsd == null) return Effect.void;
  pos.cumulativeFeesClaimedUsd += pendingFeeUsd;
  const feeX = Number(exitResultData.pendingFeeXAtomic ?? "0");
  const feeY = Number(exitResultData.pendingFeeYAtomic ?? "0");
  if ((feeX > 0 || feeY > 0) && pos.positionPubKey != null) {
    return recordExitSweepFeeClaim(deps, decision, pool, pos, pendingFeeUsd, feeX, feeY);
  }
  // Atomically unpriced sweep: the event is the only record that a claim
  // happened alongside the close.
  return deps.db
    .savePositionEvent({
      id: randomUUID(),
      poolAddress: decision.poolAddress,
      positionPubKey: pos.positionPubKey,
      positionId: pos.positionId,
      event: "CLAIM",
      valueUsd: null,
      feesUsd: pendingFeeUsd,
      price: pool.currentPrice,
      metadata: { kind: "exit_sweep" },
      createdAt: now,
    })
    .pipe(Effect.catch(() => Effect.void));
}

/**
 * Exit-sweep CLAIM events + the post-compute cumulatives credit.
 *
 * Called AFTER the realized computation — `withdrawnUsd` already contains the
 * swept fees, so crediting first would count them twice.
 */
function recordExitSweepEvents(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData,
  now: number,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    yield* creditSweptFees(deps, decision, pool, pos, exitResultData, now);
    const credit = creditSweptRewards(pos, exitResultData.sweptRewards);
    if (credit.unpricedReward) {
      logger.warn("Exit sweep included an unpriceable LM reward — recorded with null USD", {
        pool: decision.poolAddress,
        position: pos.positionId,
      });
    }
    if ((exitResultData.sweptRewards ?? []).length > 0) {
      // Record the SAME priced partial sum `creditSweptRewards` added to the
      // cumulative (even when another reward was unpriced), so settlement
      // prior-reward reconstruction subtracts exactly the credited sweep.
      yield* deps.db
        .savePositionEvent({
          id: randomUUID(),
          poolAddress: decision.poolAddress,
          positionPubKey: pos.positionPubKey,
          positionId: pos.positionId,
          event: "CLAIM",
          valueUsd: credit.sweptRewardUsd > 0 ? credit.sweptRewardUsd : null,
          feesUsd: null,
          price: pool.currentPrice,
          metadata: { kind: "exit_sweep_reward" },
          createdAt: now,
        })
        .pipe(Effect.catch(() => Effect.void));
    }
  });
}

function settleLiveExitAttribution(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData,
  tokenX: string,
  tokenY: string,
  autonomous: AutonomousExecutionContext,
): Effect.Effect<{ readonly fatal: string | null }, never> {
  return Effect.gen(function* () {
    const now = Date.now();
    const stamp = settlementDirectLegStamp(
      exitResultData,
      settlementCloseSolProceedsUsd(exitResultData, tokenX, tokenY, liveCycleSolPriceUsd(deps)),
    );
    pos.settlementCloseSolProceedsUsd = stamp.closeSolProceedsUsd;
    pos.settlementDirectLegProceedsUsd = stamp.directLegProceedsUsd;
    pos.settlementDirectLegAtomicsJson = stamp.directLegAtomicsJson;
    pos.tokenXMint = tokenX;
    pos.tokenYMint = tokenY;
    const attributable = positiveAttributions(exitResultData, deps.stablecoinMints);
    let settlementPersisted = true;
    for (const item of attributable) {
      settlementPersisted = yield* persistExitSettlement(
        deps,
        autonomous,
        decision,
        pos,
        item,
        now,
      );
      if (!settlementPersisted) {
        yield* flagSettlementPersistenceFailure(deps, autonomous, decision, now);
        break;
      }
    }
    if (!settlementPersisted) {
      return {
        fatal: "Unable to persist all exit settlement jobs; reconciliation required",
      };
    }
    // Book the SAME ledger realized figure the non-attributed path books
    // (net withdrawn + prior fees/rewards − deposit − modeled close costs;
    // null when pricing or entry overhead is unresolved), regardless of
    // settlement attribution. The settlement finalize keeps a non-null
    // realized (#205: never clobber the withdrawal-based figure with a
    // settlement-output one), so the EXIT-time booking must already be the
    // like-measured one. Previously this path booked null for attributable
    // exits and let post-swap settlement output fill realized later — that
    // basis never contained the rent refund the entry overhead represents,
    // so it drifted ~entry-overhead per close against the audit identity
    // (live-verified 2026-12-09: 55/70 closes drifted ≈ +$2.96 each).
    const computed = computeLedgerExitRealized(
      pos,
      exitResultData,
      liveCloseCostInput(deps, pos),
      liveExitSolPrices(deps, pos),
    );
    const realizedPnlUsd = computed.realizedPnlUsd;
    // Credit the sweep after the compute (see the helper): it is the only
    // writer of the fee/reward cumulatives on this path.
    yield* recordExitSweepEvents(deps, decision, pool, pos, exitResultData, now);
    yield* persist(`savePosition ${pos.positionId}`, deps.db.savePosition(pos));
    yield* persist(
      `closePosition ${pos.positionId}`,
      deps.db.closePosition(pos.positionId, realizedPnlUsd, computed.realizedPnlSol),
    );
    yield* tombstoneReapedEmpty(deps.db, pos.positionPubKey, exitResultData.isEmptyReap);
    yield* armLiveRugBlocks({
      db: deps.db,
      poolAddress: decision.poolAddress,
      realizedPnlUsd,
      depositedUsd: pos.depositedUsd,
      rugExitLossPct: deps.rugExitLossPct,
      stablecoinMints: deps.stablecoinMints,
      tokenX: pool.tokenX,
      tokenY: pool.tokenY,
    });
    // Mirror the ledger path: an attributed close with known realized books
    // its entry-signal outcome now, instead of depending on settlement
    // finalization (which skips groups that never complete).
    yield* recordSignalOutcomeIfKnown(deps.db, pos.entrySignalSnapshotId, realizedPnlUsd);
    deps.trackedPositions.delete(pos.positionId);
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "EXIT",
        valueUsd: exitResultData.withdrawnUsd ?? null,
        feesUsd: pos.cumulativeFeesClaimedUsd,
        price: pool.currentPrice,
        metadata: {
          ...buildExitMetadata(
            realizedPnlUsd,
            computed.pricingUnresolved,
            pos.currentValueUsd,
            exitResultData,
            computed.modeledCostsUsd,
            decision.reasoning,
            computed.overheadUnknown,
            computed,
          ),
          settlementPending: attributable.length,
        },
        createdAt: now,
      })
      .pipe(Effect.catch(() => Effect.void));
    yield* warnUnpricedExitOnce(deps, decision, pos, computed.pricingUnresolved);
    return { fatal: null };
  });
}

/** Which leg priced the exit swap at close: a receipt actual or the model. */
interface CloseCostProvenance {
  readonly closeCostSource: "actual" | "modeled";
  /** Receipt swap cost when `closeCostSource` is "actual", else null. */
  readonly actualSwapCostUsd: number | null;
  /** Model swap cost (`swapCostPct × size`) for drift comparison. */
  readonly modeledSwapCostUsd: number;
}

/** Locked realized-PnL inputs for the non-attributed EXIT ledger path. */
/** Realized-PnL inputs computed for the non-attributed EXIT ledger path. */
interface LedgerExitRealized extends CloseCostProvenance {
  readonly realizedPnlUsd: number | null;
  /** SOL-denominated twin; null under exactly the conditions that null the USD figure, plus unknown SOL prices. */
  readonly realizedPnlSol: number | null;
  readonly pricedSweptRewardUsd: number;
  readonly withdrawnUsd: number | null;
  readonly pricingUnresolved: boolean;
  /** Live close with no measured entry overhead: realized is unknown, not gross. */
  readonly overheadUnknown: boolean;
  readonly isEmptyReap: boolean;
  /** Live close costs debited from realized PnL (0 on an empty reap). */
  readonly modeledCostsUsd: number;
}

/** SOL price for this cycle's live ENTER stamp / EXIT conversion: the cycle
 *  live price when the caller supplied one, else the config price. */
function liveCycleSolPriceUsd(deps: LiveExecDeps): number {
  return deps.cycleSolPriceUsd ?? deps.solPriceUsd;
}

/** Entry/exit SOL prices for a live close: entry from the position's ENTER
 *  stamp, exit from this cycle's SOL price resolution. */
function liveExitSolPrices(deps: LiveExecDeps, pos: PositionRecord) {
  return {
    entrySolPriceUsd: pos.entrySolPriceUsd,
    exitSolPriceUsd: liveCycleSolPriceUsd(deps),
  };
}

/** Live close-cost inputs from the execution knobs. Absent knobs debit 0 — the
 *  program always supplies them, so only partial callers can be cost-free. */
function liveCloseCostInput(deps: LiveExecDeps, pos: PositionRecord): LiveCloseCostsParams {
  return {
    positionSizeUsd: pos.depositedUsd,
    ageDays: Math.max(Date.now() - pos.timestamp, 0) / DAY_MS,
    swapCostPct: deps.runnerSwapCostPct ?? 0,
    harvestCostUsd: deps.feeCaptureHarvestCostUsd ?? 0,
    txCostUsd: deps.harvestTxCostUsdEst ?? 0,
  };
}

/** Sum swept rewards only when every reported amount and the total are finite. */
function sumPricedRewards(
  swept: ReadonlyArray<{ readonly amountUsd: number | null }> | null | undefined,
): number | null {
  let total = 0;
  for (const reward of swept ?? []) {
    if (reward.amountUsd == null || !Number.isFinite(reward.amountUsd)) return null;
    const nextTotal = total + reward.amountUsd;
    if (!Number.isFinite(nextTotal)) return null;
    total = nextTotal;
  }
  return total;
}

/** Realized PnL for the ledger path; null when the basis or value is unknown. */
function ledgerRealizedUsd(input: {
  readonly withdrawnUsd: number | null;
  readonly isEmptyReap: boolean;
  readonly pricingUnresolved: boolean;
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
  readonly sweptRewardUsd: number;
  readonly depositedUsd: number;
  readonly modeledCostsUsd: number;
}): number | null {
  if (input.isEmptyReap || input.pricingUnresolved || input.withdrawnUsd === null) return null;
  const gross = computeRealizedPnlUsd(
    input.withdrawnUsd,
    input.priorFeesUsd,
    input.depositedUsd,
    input.priorRewardsUsd + input.sweptRewardUsd,
  );
  return gross - input.modeledCostsUsd;
}

/**
 * A LIVE close whose entry overhead was never measured has a gross withdrawal:
 * refunded rent is inside it with no basis to remove it, so realized is
 * unknown (n/a) — never gross, and never 0.
 */
function exitOverheadUnknown(pos: PositionRecord, isEmptyReap: boolean): boolean {
  if (isEmptyReap) return false;
  if (pos.positionPubKey === null) return false;
  // A stored 0 is a legacy unmeasured overhead, not a measured free entry
  // (see hasMeasuredEntryOverhead) — `=== null` alone booked rent as profit.
  return !hasMeasuredEntryOverhead(pos.entryOverheadUsd);
}

/**
 * True when the close swept at least one reward with no USD price. Such a
 * reward is unknown value inside the withdrawal: booking realized without
 * it fabricates precision (the reward may be material), so realized stays
 * n/a — the same convention as an unpriced withdrawal leg. The sweep-credit
 * path still records the reward event with null USD.
 */
function hasUnpricedReward(exitResultData: LiveExitResultData | null): boolean {
  return sumPricedRewards(exitResultData?.sweptRewards) === null;
}

/** Any unresolved pricing input (value, overhead, reward, or net-negativity) → NULL realized. */
export function ledgerPricingUnresolved(
  withdrawnUsd: number | null,
  overheadUnknown: boolean,
  exitResultData: LiveExitResultData | null,
): boolean {
  if (withdrawnUsd === null || !Number.isFinite(withdrawnUsd)) return true;
  if (overheadUnknown) return true;
  if (hasUnpricedReward(exitResultData)) return true;
  return withdrawnBelowOverhead(exitResultData);
}

/**
 * True when the adapter's priced GROSS withdrawal is below the entry overhead
 * it subtracts: `netWithdrawnUsd` floors that difference at 0, and booking the
 * 0 realizes a full-deposit loss from a measurement inconsistency (field:
 * DB −100% of deposit on flat round trips). A negative net withdrawal is
 * unpriceable — both-legs-or-NULL — never a $0 leg. Only fires when the exit
 * result actually carries both figures (the real adapter always does).
 */
function withdrawnBelowOverhead(exitResultData: LiveExitResultData | null): boolean {
  const gross = exitResultData?.grossWithdrawnUsd;
  const overhead = exitResultData?.entryOverheadUsd;
  if (gross == null || overhead == null) return false;
  if (!Number.isFinite(gross) || !Number.isFinite(overhead)) return false;
  return gross < overhead;
}

/**
 * SOL twin of the ledger realized identity. `withdrawnUsd` is the adapter's
 * NET figure (already minus entry overhead via netWithdrawnUsd), so the SOL
 * basis is `depositedUsd` ONLY — subtracting overhead again would
 * double-count it. Null whenever the USD figure is null (unpriced /
 * overhead-unknown / empty reap) or either SOL price is unknown.
 */
function ledgerRealizedPnlSol(input: {
  readonly pos: PositionRecord;
  readonly withdrawnUsd: number | null;
  readonly pricedSweptRewardUsd: number;
  readonly modeledCostsUsd: number;
  readonly realizedPnlUsd: number | null;
  readonly solPrices?:
    | {
        readonly entrySolPriceUsd: number | null | undefined;
        readonly exitSolPriceUsd: number | null | undefined;
      }
    | undefined;
}): number | null {
  if (input.realizedPnlUsd === null || input.withdrawnUsd === null) return null;
  return computeRealizedPnlSol({
    proceedsUsd:
      input.withdrawnUsd +
      input.pos.cumulativeFeesClaimedUsd +
      input.pos.cumulativeRewardsClaimedUsd +
      input.pricedSweptRewardUsd -
      input.modeledCostsUsd,
    basisUsd: input.pos.depositedUsd,
    entrySolPriceUsd: input.solPrices?.entrySolPriceUsd ?? input.pos.entrySolPriceUsd,
    exitSolPriceUsd: input.solPrices?.exitSolPriceUsd,
  });
}

export function computeLedgerExitRealized(
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
  costs: LiveCloseCostsParams,
  solPrices?: {
    readonly entrySolPriceUsd: number | null | undefined;
    readonly exitSolPriceUsd: number | null | undefined;
  },
): LedgerExitRealized {
  // ── Locked realized-PnL ordering (Oracle-locked) ──────────────────
  // 1. finalValue = the adapter's mint-priced withdrawn USD (incl. the
  //    unswept fees the close batch claims). When pricing is unresolved
  //    (null / amounts absent) there is NO trusted value → NULL path:
  //    realized recorded n/a, never the mark, never 0.
  const withdrawnUsd = exitResultData?.withdrawnUsd ?? null;
  const pricedSweptRewardUsd = sumPricedRewards(exitResultData?.sweptRewards) ?? 0;
  const isEmptyReap = exitResultData?.isEmptyReap ?? false;
  // A live position whose ENTRY overhead was never measured (legacy row, failed
  // snapshot, pre-v26 close) has a gross withdrawal: refunded rent is inside
  // it and no basis exists to remove it. Booking that as realized is exactly
  // the defect this fixes, so the value is UNKNOWN (n/a), not gross — the same
  // convention as an unpriced exit. An empty reap has no basis at all and is
  // handled separately below.
  const overheadUnknown = exitOverheadUnknown(pos, isEmptyReap);
  const pricingUnresolved = ledgerPricingUnresolved(withdrawnUsd, overheadUnknown, exitResultData);
  // 2. Compute on the PRIOR cumulatives only — the exit sweep is credited
  //    AFTER this (step 4) so it is never double-counted. Live close costs
  //    (exit swap, entry/exit gas, claim txs) debit the gross figure: they
  //    are spent on-chain but appear in no measured USD amount above.
  const modeledCostsUsd = isEmptyReap ? 0 : liveCloseCostsUsd(costs);
  const realizedPnlUsd = ledgerRealizedUsd({
    withdrawnUsd,
    isEmptyReap,
    pricingUnresolved,
    priorFeesUsd: pos.cumulativeFeesClaimedUsd,
    priorRewardsUsd: pos.cumulativeRewardsClaimedUsd,
    sweptRewardUsd: pricedSweptRewardUsd,
    depositedUsd: pos.depositedUsd,
    modeledCostsUsd,
  });
  const realizedPnlSol = ledgerRealizedPnlSol({
    pos,
    withdrawnUsd,
    pricedSweptRewardUsd,
    modeledCostsUsd,
    realizedPnlUsd,
    solPrices,
  });
  // Close-cost provenance: the non-autonomous live close withdraws tokens
  // WITHOUT swapping them back, so no exit-swap receipt exists at booking
  // time and the modeled leg prices it (the autonomous settlement path
  // records its own post-swap actuals). When a caller supplies a receipt
  // actual via `costs.actualSwapCostUsd`, it debits instead of the model
  // and the EXIT event records both figures for drift audit.
  const swapComponent = liveCloseSwapComponentUsd(costs);
  const modeledSwapCostUsd = liveCloseSwapComponentUsd({
    ...costs,
    actualSwapCostUsd: undefined,
  }).swapCostUsd;
  return {
    realizedPnlUsd,
    realizedPnlSol,
    pricedSweptRewardUsd,
    withdrawnUsd,
    pricingUnresolved,
    overheadUnknown,
    isEmptyReap,
    modeledCostsUsd,
    closeCostSource: swapComponent.source,
    actualSwapCostUsd: swapComponent.source === "actual" ? swapComponent.swapCostUsd : null,
    modeledSwapCostUsd,
  };
}

/** Swept-reward credit rollup: USD accrual plus an unpriced flag for the warn path. */
interface SweptRewardCredit {
  readonly sweptRewardUsd: number;
  readonly unpricedReward: boolean;
}
function creditSweptRewards(
  pos: PositionRecord,
  sweptRewards:
    | ReadonlyArray<{
        readonly mint: string;
        readonly amountAtomic: number;
        readonly amountUsd: number | null;
      }>
    | null
    | undefined,
): SweptRewardCredit {
  let sweptRewardUsd = 0;
  let unpricedReward = false;
  for (const reward of sweptRewards ?? []) {
    if (reward.amountUsd == null || !Number.isFinite(reward.amountUsd)) {
      unpricedReward = true;
      continue;
    }
    const nextPositionTotal = pos.cumulativeRewardsClaimedUsd + reward.amountUsd;
    const nextSweepTotal = sweptRewardUsd + reward.amountUsd;
    if (!Number.isFinite(nextPositionTotal) || !Number.isFinite(nextSweepTotal)) {
      unpricedReward = true;
      continue;
    }
    pos.cumulativeRewardsClaimedUsd = nextPositionTotal;
    sweptRewardUsd = nextSweepTotal;
  }
  return { sweptRewardUsd, unpricedReward };
}

/**
 * Exit-sweep fee booking: fee_claims row plus the mirrored CLAIM event,
 * gated on a positive sweep with a known position pubkey.
 */
function recordExitSweepFeeClaim(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  pendingFeeUsd: number,
  pendingFeeX: number,
  pendingFeeY: number,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if ((pendingFeeX > 0 || pendingFeeY > 0) && pos.positionPubKey != null) {
      const sweepTxSignature = `exit-sweep:${pos.positionId}`;
      yield* deps.db
        .saveFeeClaim({
          id: randomUUID(),
          poolAddress: decision.poolAddress,
          positionPubkey: pos.positionPubKey,
          feeX: pendingFeeX,
          feeY: pendingFeeY,
          platformFeeX: 0,
          platformFeeY: 0,
          netFeeX: pendingFeeX,
          netFeeY: pendingFeeY,
          operatorFeeX: 0,
          operatorFeeY: 0,
          txSignature: sweepTxSignature,
          feeTransferTxSignature: null,
          reportedToApi: false,
          createdAt: Date.now(),
        })
        .pipe(Effect.catch(() => Effect.void));
      // CLAIM event mirrors every other fee booking (a CLAIM row beside
      // the fee_claims record), tagged kind exit_sweep so the swept-fee
      // leg is distinguishable from periodic claims in the event log.
      yield* deps.db
        .savePositionEvent({
          id: randomUUID(),
          poolAddress: decision.poolAddress,
          positionPubKey: pos.positionPubKey,
          positionId: pos.positionId,
          event: "CLAIM",
          valueUsd: null,
          feesUsd: pendingFeeUsd,
          price: pool.currentPrice,
          metadata: { kind: "exit_sweep", txSignature: sweepTxSignature },
          createdAt: Date.now(),
        })
        .pipe(Effect.catch(() => Effect.void));
    }
  });
}

/** Swept-reward CLAIM rollup event (best-effort row, delivery failure swallowed). */
function recordSweptRewardEvent(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  sweptRewards: ReadonlyArray<{
    readonly mint: string;
    readonly amountAtomic: number;
    readonly amountUsd: number | null;
  }>,
  sweptRewardUsd: number,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (sweptRewards.length === 0) return;
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "CLAIM",
        valueUsd: sweptRewardUsd > 0 ? sweptRewardUsd : null,
        feesUsd: null,
        price: pool.currentPrice,
        metadata: {
          kind: "exit_sweep_reward",
          rewards: sweptRewards.map((r) => ({
            mint: r.mint,
            amountAtomic: r.amountAtomic,
            amountUsd: r.amountUsd,
          })),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
  });
}
/** Pending-fee sweep reads (null USD = no sweep, zero atomics = nothing to book). */
interface ExitSweepFees {
  readonly feeUsd: number | null;
  readonly feeX: number;
  readonly feeY: number;
}
function readExitSweepFees(exitResultData: LiveExitResultData | null): ExitSweepFees {
  const feeUsd = exitResultData?.pendingFeeUsd;
  return {
    feeUsd: feeUsd != null && Number.isFinite(feeUsd) ? feeUsd : null,
    feeX: Number(exitResultData?.pendingFeeXAtomic ?? "0"),
    feeY: Number(exitResultData?.pendingFeeYAtomic ?? "0"),
  };
}
/** Credit the exit sweep post-compute (fee-APR/display/event continuity only). */

function creditExitSweep(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const sweep = readExitSweepFees(exitResultData);
    if (sweep.feeUsd != null && Number.isFinite(sweep.feeUsd)) {
      const nextFees = pos.cumulativeFeesClaimedUsd + sweep.feeUsd;
      if (Number.isFinite(nextFees)) pos.cumulativeFeesClaimedUsd = nextFees;
      yield* recordExitSweepFeeClaim(
        deps,
        decision,
        pool,
        pos,
        sweep.feeUsd,
        sweep.feeX,
        sweep.feeY,
      );
    }
    const credit = creditSweptRewards(pos, exitResultData?.sweptRewards);
    if (credit.unpricedReward) {
      logger.warn("Exit sweep included an unpriceable LM reward — recorded with null USD", {
        pool: decision.poolAddress,
        position: pos.positionId,
      });
    }
    yield* recordSweptRewardEvent(
      deps,
      decision,
      pool,
      pos,
      exitResultData?.sweptRewards ?? [],
      credit.sweptRewardUsd,
    );
  });
}

/**
 * Record the entry-signal outcome when both the signal id and PnL are known.
 * Non-finite PnL (NaN/Infinity from an unpriceable close) is unknown too —
 * it must never become an evolution training label, live or paper.
 */
function recordSignalOutcomeIfKnown(
  db: DbApi,
  entrySignalSnapshotId: number | null | undefined,
  realizedPnlUsd: number | null,
): Effect.Effect<void, never> {
  if (entrySignalSnapshotId == null || realizedPnlUsd == null || !Number.isFinite(realizedPnlUsd))
    return Effect.void;
  return db
    .recordSignalOutcome(entrySignalSnapshotId, realizedPnlUsd)
    .pipe(Effect.catch(() => Effect.void));
}

/**
 * AX-PERF: persist the signal snapshot for ENTER decisions only. Outcome
 * labelling reaches a snapshot exclusively via an ENTER's
 * entrySignalSnapshotId (recordSignalOutcomeIfKnown at close), and
 * evolution trains on labelled outcomes — HOLD/REBALANCE/EXIT rows were
 * written every cycle and never read back. Non-ENTER resolves null (the
 * cancelled/held paths never consume an id).
 */
function saveSignalSnapshotForDecision(
  db: DbApi,
  input: {
    readonly action: ActionType;
    readonly poolAddress: string;
    readonly timestamp: number;
    readonly metrics: PoolMetrics;
    readonly tvlUsd: number;
    readonly volatilityStddev: number;
    readonly binStep: number;
    readonly confidence: number;
    readonly positionMode: string | null;
  },
): Effect.Effect<number | null, never> {
  if (input.action !== "ENTER") return Effect.succeed(null);
  return db
    .saveSignalSnapshot({
      poolAddress: input.poolAddress,
      timestamp: input.timestamp,
      feeIlRatio: input.metrics.feeIlRatio,
      volumeAuthenticity: input.metrics.volumeAuthenticity,
      binUtilization: input.metrics.binUtilization,
      tvlUsd: input.tvlUsd,
      tvlVelocity: input.metrics.tvlVelocity,
      volatilityStddev: input.volatilityStddev,
      binStep: input.binStep,
      action: input.action,
      confidence: input.confidence,
      positionMode: input.positionMode,
      // Provenance known-flags (v34): evolution must not train on modeled
      // values — fee/IL known only when datapi-measured, volume when the
      // source is measured, bin util when stocked bins were observed.
      feeIlKnown: hasMeasuredFees(input.metrics),
      volumeAuthKnown: hasMeasuredVolume(input.metrics),
      binUtilKnown: input.metrics.binUtilizationKnown,
    })
    .pipe(Effect.catch(() => Effect.succeed(null)));
}

/** Pricing provenance for an unpriced exit (rent unknown vs value unknown). */
function unpricedPricing(overheadUnknown: boolean, isEmptyReap: boolean) {
  return {
    pricing: overheadUnknown ? ("rentUnresolved" as const) : ("unresolved" as const),
    ...(isEmptyReap ? { emptyReap: true as const } : undefined),
  };
}

/** Direct-leg provenance field for EXIT metadata, present only when the adapter reported it. */
function directLegMetadataField(exitResultData: LiveExitResultData | null) {
  if (exitResultData?.directLegProceedsUsd !== undefined) {
    return { directLegProceedsUsd: exitResultData.directLegProceedsUsd };
  }
  return {};
}

/** EXIT event metadata: full forensics when pricing is unresolved, PnL alone otherwise. */
function buildExitMetadata(
  realizedPnlUsd: number | null,
  pricingUnresolved: boolean,
  currentValueUsd: number,
  exitResultData: LiveExitResultData | null,
  modeledCostsUsd: number,
  exitReason?: string,
  overheadUnknown = false,
  costProvenance?: CloseCostProvenance,
) {
  const reason = exitReasonField(exitReason);
  // Cost-basis provenance: the gross measured withdrawal and the entry
  // overhead subtracted from it, so an audit can recompute realized PnL
  // without re-reading the chain either way.
  const basis = {
    grossWithdrawnUsd: exitResultData?.grossWithdrawnUsd ?? null,
    // Never coerce an unmeasured overhead to a numeric 0 in the audit trail:
    // null is unknown (rentUnresolved), 0 would masquerade as a measured free
    // entry (hasMeasuredEntryOverhead treats both as unknown, but provenance
    // readers must see the difference).
    entryOverheadUsd: exitResultData?.entryOverheadUsd ?? null,
    ...directLegMetadataField(exitResultData),
  };
  const tx = exitTxEvidence(exitResultData);
  const isEmptyReap = exitResultData?.isEmptyReap === true;
  const unpriced = pricingUnresolved || isEmptyReap;
  const provenance = costProvenance ?? null;
  if (!unpriced) {
    return { realizedPnlUsd, modeledCostsUsd, ...basis, ...tx, ...reason, ...provenance };
  }
  return {
    realizedPnlUsd,
    modeledCostsUsd,
    ...basis,
    ...tx,
    ...unpricedPricing(overheadUnknown, isEmptyReap),
    lastMarkUsd: currentValueUsd,
    ...reason,
    ...provenance,
    ...unresolvedExitRaw(exitResultData),
  };
}

/** `{ exitReason }` when present, else null (spreads cleanly either way). */
function exitReasonField(exitReason: string | undefined): { exitReason: string } | null {
  return exitReason !== undefined && exitReason.length > 0 ? { exitReason } : null;
}

/** Raw atomic amounts for an unpriced exit (never blocks the close). */
interface UnresolvedExitRaw {
  raw: {
    withdrawnXAtomic: string | null;
    withdrawnYAtomic: string | null;
    pendingFeeXAtomic: string | null;
    pendingFeeYAtomic: string | null;
  };
}
function unresolvedExitRaw(exitResultData: LiveExitResultData | null): UnresolvedExitRaw {
  return {
    raw: {
      withdrawnXAtomic: exitResultData?.withdrawnXAtomic ?? null,
      withdrawnYAtomic: exitResultData?.withdrawnYAtomic ?? null,
      pendingFeeXAtomic: exitResultData?.pendingFeeXAtomic ?? null,
      pendingFeeYAtomic: exitResultData?.pendingFeeYAtomic ?? null,
    },
  };
}

/** One-time unpriced-exit warning per pool (warned set lives in deps). */
function warnUnpricedExitOnce(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  pricingUnresolved: boolean,
): Effect.Effect<void, never> {
  if (!pricingUnresolved) return Effect.void;
  if (deps.unpricedExitWarnedPools?.has(decision.poolAddress) ?? false) return Effect.void;
  return warnUnpricedExit(deps, decision, pos);
}

/** Close the ledger for a non-attributed EXIT: persist, tombstone, rug arm,
 * signal outcome, EXIT event, unpriced warning. */
function finalizeLiveExitLedger(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
  realizedPnlUsd: number | null,
  pricingUnresolved: boolean,
  modeledCostsUsd: number,
  costProvenance?: CloseCostProvenance,
  realizedPnlSol?: number | null,
): Effect.Effect<void, never> {
  // Provenance for the EXIT event: a live close with no measured entry
  // overhead reports `rentUnresolved`, so the audit can tell "we could not
  // value this" from "we valued it and it was zero".
  const overheadUnknown = exitOverheadUnknown(pos, exitResultData?.isEmptyReap ?? false);
  return Effect.gen(function* () {
    // Persist the credited cumulatives onto the (still-open) row, THEN
    // close — closePosition runs last so the savePosition upsert (which
    // writes closed_at) cannot resurrect the row; it sets closed_at +
    // realized without touching the fee/reward columns just written.
    yield* persist(`savePosition ${pos.positionId}`, deps.db.savePosition(pos));
    yield* persist(
      `closePosition ${pos.positionId}`,
      deps.db.closePosition(pos.positionId, realizedPnlUsd, realizedPnlSol ?? null),
    );
    yield* tombstoneReapedEmpty(deps.db, pos.positionPubKey, exitResultData?.isEmptyReap);
    yield* armLiveRugBlocks({
      db: deps.db,
      poolAddress: decision.poolAddress,
      realizedPnlUsd,
      depositedUsd: pos.depositedUsd,
      rugExitLossPct: deps.rugExitLossPct,
      stablecoinMints: deps.stablecoinMints,
      tokenX: pool.tokenX,
      tokenY: pool.tokenY,
    });
    yield* recordSignalOutcomeIfKnown(deps.db, pos.entrySignalSnapshotId, realizedPnlUsd);
    const withdrawnUsd = exitResultData?.withdrawnUsd ?? null;
    // 5. EXIT event: withdrawn USD (or null) + post-credit lifetime fees.
    const exitMetadata = buildExitMetadata(
      realizedPnlUsd,
      pricingUnresolved,
      pos.currentValueUsd,
      exitResultData,
      modeledCostsUsd,
      decision.reasoning,
      overheadUnknown,
      costProvenance,
    );
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "EXIT",
        valueUsd: withdrawnUsd,
        feesUsd: pos.cumulativeFeesClaimedUsd,
        price: pool.currentPrice,
        metadata: exitMetadata,
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    yield* warnUnpricedExitOnce(deps, decision, pos, pricingUnresolved);
    deps.trackedPositions.delete(pos.positionId);
  });
}

/** Rotation EXIT gate: true when the arm lapsed and the incumbent is preserved. */
function isExitRotationBlocked(
  deps: RotationArmDeps,
  decision: AgentDecision,
): Effect.Effect<boolean, never> {
  if (exitReasonTag(decision.reasoning) !== "rotation") return Effect.succeed(false);
  return checkRotationArm(deps, decision).pipe(Effect.map((armValid) => !armValid));
}

/** Persist rug-token blocks after a catastrophic paper EXIT. */
function persistPaperExitRugBlocks(
  db: PaperExecDeps["db"],
  poolAddress: string,
  rugMints: ReadonlyArray<string>,
  rugTokenBlockMs: number | undefined,
): Effect.Effect<void, never> {
  if (rugMints.length === 0) return Effect.void;
  return Effect.gen(function* () {
    const rugExpiresAt = Date.now() + (rugTokenBlockMs ?? 604_800_000);
    for (const mint of rugMints) {
      yield* db.setMetadata(`token_rug_block:${mint}`, String(rugExpiresAt)).pipe(
        Effect.catch((err) =>
          Effect.sync(() =>
            logger.warn("Failed to record rug-token block", {
              pool: poolAddress,
              mint,
              error: String(err),
            }),
          ),
        ),
      );
    }
  });
}

/** Harvest-gate cost overrides forwarded from the executor deps (all optional). */
function harvestGateOverrides(deps: LiveExecDeps) {
  return {
    ...(deps.harvestMinNetUsd !== undefined
      ? { harvestMinNetUsd: deps.harvestMinNetUsd }
      : undefined),
    ...(deps.harvestMaxCostPct !== undefined
      ? { harvestMaxCostPct: deps.harvestMaxCostPct }
      : undefined),
    ...(deps.harvestTxCostUsdEst !== undefined
      ? { harvestTxCostUsdEst: deps.harvestTxCostUsdEst }
      : undefined),
  };
}

/** Persisted daily-baseline figure or null when unknown (absent/legacy). */
function baselineFigureOrNull(value: number | null | undefined): number | null {
  return value ?? null;
}

/** Daily drawdown pct vs the day baseline (0 when baseline unknown). */
function computeDailyDrawdownPct(baselineEquityUsd: number, equityUsd: number): number {
  return baselineEquityUsd > 0 && equityUsd < baselineEquityUsd
    ? ((baselineEquityUsd - equityUsd) / baselineEquityUsd) * 100
    : 0;
}

/** Redeploy capture site: capped pool still passing candidate gates. */
function isRedeployCaptureSite(
  idleRedeployEnabled: boolean | undefined,
  poolExitFired: boolean,
  poolPositionCount: number,
  maxPositionsPerPool: number,
  unresolved: boolean,
  managed: boolean,
): boolean {
  return (
    idleRedeployEnabled === true &&
    !poolExitFired &&
    poolPositionCount >= maxPositionsPerPool &&
    !unresolved &&
    managed
  );
}

/** Launch-lane membership for the redeploy capture site. */
function isRedeployLaunchPool(
  launchScanEnabled: boolean | undefined,
  launchExecutionEnabled: boolean | undefined,
  inLaunchScan: boolean,
): boolean {
  return launchScanEnabled === true && launchExecutionEnabled === true && inLaunchScan;
}

/** Idle-redeploy pass gate (opt-in, candidates, no live-entry block). */
function shouldRunIdleRedeploy(
  idleRedeployEnabled: boolean | undefined,
  candidateCount: number,
  entriesBlocked: boolean,
): boolean {
  return idleRedeployEnabled === true && candidateCount > 0 && !entriesBlocked;
}

/** Consecutive core-data-failure counter (full-cycle failure increments). */
/**
 * Consecutive cycles in which core data was unavailable.
 *
 * Two shapes count as unavailable: every scanned pool failed, and a cycle that
 * was EXPECTED to scan pools but scanned none. The second shape is the one
 * that used to read as healthy — a dead RPC that makes discovery return
 * nothing produces `poolsScanned === 0`, and `failuresThisCycle >= poolsScanned`
 * is `0 >= 0`, so the old formula reset the counter mid-outage and the breaker
 * saw a perfectly healthy agent. An empty scan set is only legitimate when
 * nothing was expected (`expectedPools === 0`).
 */
function updateCoreDataFailureCounter(
  consecutive: number,
  poolsScanned: number,
  failuresThisCycle: number,
  expectedPools: number,
): number {
  if (poolsScanned === 0) return expectedPools > 0 ? consecutive + 1 : 0;
  return failuresThisCycle >= poolsScanned ? consecutive + 1 : 0;
}

export { updateCoreDataFailureCounter };

/** Safety-pause armed check (autonomous with an unresolved pause). */
/** A safety pause is latched (armed) and unresolved. */
function isSafetyPauseArmed(
  activeSafetyPause: { readonly resolvedAt: number | null } | null,
): boolean {
  return activeSafetyPause !== null && activeSafetyPause.resolvedAt === null;
}

export { isSafetyPauseArmed };

/** Aggregate unrealized PnL across tracked positions (PnL formula parity). */
function computeCycleUnrealizedPnl(trackedPositions: ReadonlyMap<string, PositionRecord>): number {
  let pnl = 0;
  for (const p of trackedPositions.values()) {
    pnl +=
      p.currentValueUsd +
      p.cumulativeFeesClaimedUsd +
      p.cumulativeRewardsClaimedUsd -
      p.depositedUsd;
  }
  return pnl;
}

/** Kill-switch re-arm skip: same observation or longer cooldown already set. */
function shouldSkipKillSwitchRearm(
  existing: { readonly reason: string; readonly cooldownUntil: number } | null,
  observationMarker: string,
  desiredUntil: number,
): boolean {
  if (!existing) return false;
  if (existing.reason.startsWith(observationMarker)) return true;
  return existing.cooldownUntil >= desiredUntil;
}

/** Kill-switch cooldown row for a fresh trip. */
function buildKillSwitchCooldown(
  tripPoolAddress: string,
  tripPositionIdsLength: number,
  tripRealizedPnlUsd: number,
  existing: { readonly cooldownUntil: number; readonly consecutiveOorExits: number } | null,
  desiredUntil: number,
  thresholdUsd: number | undefined,
  observationMarker: string,
) {
  return {
    poolAddress: tripPoolAddress,
    cooldownUntil: Math.max(existing?.cooldownUntil ?? 0, desiredUntil),
    reason:
      `${observationMarker} trailing ${tripPositionIdsLength} known closes ` +
      `net $${tripRealizedPnlUsd.toFixed(2)} below ` +
      `$${(thresholdUsd ?? -15).toFixed(2)}`,
    consecutiveOorExits: existing?.consecutiveOorExits ?? 0,
  };
}

/** Trailing-sum kill-switch arm: persist a cooldown per tripped pool. */
function armTrailingPnlCooldowns(args: {
  db: DbApi;
  closedPositions: ReadonlyArray<PoolPnlObservation>;
  minClosedPositions: number;
  thresholdUsd: number;
  cooldownMs: number;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const trips = findPoolPnlKillSwitchTrips(args.closedPositions, {
      minClosedPositions: args.minClosedPositions,
      thresholdUsd: args.thresholdUsd,
    });
    for (const trip of trips) {
      const existing = yield* args.db
        .getPoolCooldown(trip.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const latestPositionId = trip.positionIds[0] ?? "unknown";
      const observationMarker = `[pool-pnl-kill-switch] ${latestPositionId}`;
      const desiredUntil = Date.now() + args.cooldownMs;
      if (shouldSkipKillSwitchRearm(existing, observationMarker, desiredUntil)) continue;
      const cooldown = buildKillSwitchCooldown(
        trip.poolAddress,
        trip.positionIds.length,
        trip.realizedPnlUsd,
        existing,
        desiredUntil,
        args.thresholdUsd,
        observationMarker,
      );
      yield* args.db.setPoolCooldown(cooldown).pipe(Effect.catch(() => Effect.void));
      console.warn(
        `[pool-pnl-kill-switch] Pool ${trip.poolAddress} cooled down until ${new Date(cooldown.cooldownUntil).toISOString()} — trailing realized PnL $${trip.realizedPnlUsd.toFixed(2)} across ${trip.positionIds.length} closes`,
      );
    }
  });
}

/**
 * AX-X consecutive-loss arm: a separate priced-loss streak counter arming
 * the SAME persisted pool cooldown. Distinct observation marker so the
 * trailing trip's re-arm skip never suppresses it (and vice versa); the
 * longer desired horizon wins via shouldSkipKillSwitchRearm + max().
 */
function armConsecutiveLossCooldowns(args: {
  db: DbApi;
  closedPositions: ReadonlyArray<PoolPnlObservation>;
  maxConsecLosses: number;
  cooldownMs: number;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const trips = findConsecutiveLossTrips(args.closedPositions, {
      maxConsecLosses: args.maxConsecLosses,
    });
    for (const trip of trips) {
      const existing = yield* args.db
        .getPoolCooldown(trip.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const latestPositionId = trip.positionIds[0] ?? "unknown";
      const observationMarker = `[pool-pnl-kill-switch-consec] ${latestPositionId}`;
      const desiredUntil = Date.now() + args.cooldownMs;
      if (shouldSkipKillSwitchRearm(existing, observationMarker, desiredUntil)) continue;
      const cooldown = {
        poolAddress: trip.poolAddress,
        cooldownUntil: Math.max(existing?.cooldownUntil ?? 0, desiredUntil),
        reason:
          `${observationMarker} ${trip.streakLength} consecutive priced losses ` +
          `net $${trip.realizedPnlUsd.toFixed(2)} (max ${args.maxConsecLosses})`,
        consecutiveOorExits: existing?.consecutiveOorExits ?? 0,
      };
      yield* args.db.setPoolCooldown(cooldown).pipe(Effect.catch(() => Effect.void));
      console.warn(
        `[pool-pnl-kill-switch-consec] Pool ${trip.poolAddress} cooled down until ${new Date(cooldown.cooldownUntil).toISOString()} — ${trip.streakLength} consecutive priced losses net $${trip.realizedPnlUsd.toFixed(2)}`,
      );
    }
  });
}

/** Market-scan gate config with operator defaults. */

/** Active market-scan set size (top-K bounded by the max pool cap). */
function resolveMarketActiveCount(config: AppConfig): number {
  return Math.min(config.marketScanTopK ?? 30, config.marketScanMaxPools ?? 60);
}

/** Expected page requests for one market-universe refresh (BR14 budget divisor). */
function resolveUniversePageRequestCount(config: AppConfig): number {
  return countUniversePageRequests(
    config.marketScanUniversePages ?? 3,
    config.marketScanUniverseSort === "fee" ? "fee" : "tvl",
    config.marketScanUniverseCreatedAxis !== false,
  );
}

/** Redeploy portfolio value: paper cash + open marks, or wallet + positions. */
function resolveRedeployPortfolioValueUsd(
  paperTrading: boolean,
  hasWallet: boolean,
  paperCashUsd: number,
  lastWalletBalanceUsd: number,
  openPositions: ReadonlyArray<{ readonly currentValueUsd: number }>,
): number {
  const openValueUsd = openPositions.reduce((sum, pos) => sum + pos.currentValueUsd, 0);
  if (paperTrading) return paperCashUsd + openValueUsd;
  if (!hasWallet) return paperCashUsd;
  return lastWalletBalanceUsd + openValueUsd;
}

/** Routable mints from probe results (positional parallel arrays). */
function collectRoutableMints(
  nonSolMints: ReadonlyArray<string>,
  routeAvailableResults: ReadonlyArray<boolean>,
): Set<string> {
  const routable = new Set<string>();
  for (let i = 0; i < nonSolMints.length; i++) {
    const mint = nonSolMints[i];
    if (mint && routeAvailableResults[i]) routable.add(mint);
  }
  return routable;
}

/** Pools needing price-scale backfill (position pools + snapshot pools). */
function collectBackfillPools(
  positions: ReadonlyArray<{ readonly poolAddress: string; readonly entryPriceUsd: number | null }>,
  snapshotPools: ReadonlyArray<string>,
): Set<string> {
  const pools = new Set<string>();
  for (const pos of positions) {
    if (pos.entryPriceUsd != null) pools.add(pos.poolAddress);
  }
  for (const pool of snapshotPools) pools.add(pool);
  return pools;
}

/** Cached-or-fetched price-scale factor for one pool (fails on invalid). */
function resolveBackfillFactor(
  db: DbApi,
  adapter: AdapterApi,
  pool: string,
): Effect.Effect<number, Error> {
  return Effect.gen(function* () {
    const key = priceScaleFactorKey(pool);
    const cached = yield* db.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)));
    if (cached != null) {
      const cachedFactor = Number(cached);
      if (Number.isFinite(cachedFactor) && cachedFactor > 0) return cachedFactor;
    }
    const factor = adapter.getPriceScale ? yield* adapter.getPriceScale(pool) : 1;
    if (!Number.isFinite(factor) || factor <= 0) {
      return yield* Effect.fail(
        new Error(`Price-scale backfill: invalid factor ${factor} for ${pool}`),
      );
    }
    yield* db.setMetadata(key, String(factor)).pipe(Effect.catch(() => Effect.void));
    return factor;
  });
}

/** Autonomous execution context (null outside canary/live with a wallet). */
function resolveAutonomousExecution(
  config: AppConfig,
  executionWalletAddress: string | null,
): AutonomousExecutionContext | null {
  if (config.autonomousTokenMode === "off" || executionWalletAddress === null) return null;
  return {
    mode: config.autonomousTokenMode,
    walletAddress: executionWalletAddress,
    agentInstanceId: config.agentInstanceId,
    settlementMaxPendingMs: config.settlementMaxPendingMs,
    settlementDustUsd: config.settlementDustUsd,
  };
}

/** SOL-funded entry mode (autonomous canary/live spend native SOL for legs). */
function isSolFundedEntryMode(autonomousTokenMode: AppConfig["autonomousTokenMode"]): boolean {
  return autonomousTokenMode === "canary" || autonomousTokenMode === "live";
}

/** Candidate wallet identity ("paper" when walletless). */
function resolveCandidateWallet(executionWalletAddress: string | null): string {
  return executionWalletAddress ?? "paper";
}

/** Exempted-leg labels for the trusted-stablecoin freeze exemption. */
function describeExemptedFreezeLegs(
  pool: PoolState,
  freezeEnabledX: boolean,
  trustedX: boolean,
  freezeEnabledY: boolean,
  trustedY: boolean,
): string {
  return [
    freezeEnabledX && trustedX ? `${pool.tokenXSymbol} (${pool.tokenX})` : null,
    freezeEnabledY && trustedY ? `${pool.tokenYSymbol} (${pool.tokenY})` : null,
  ]
    .filter((s) => s !== null)
    .join(" and ");
}

/** Freeze authority enabled via Data API flag or on-chain authority. */
function isFreezeAuthorityEnabled(
  freezeDisabledFlag: boolean | null | undefined,
  onChainFreezeAuthority: string | null | undefined,
): boolean {
  return freezeDisabledFlag === false || onChainFreezeAuthority != null;
}

/** Stablecoin-allowlist trust for a token leg. */
function isTrustedMint(stablecoinMints: ReadonlySet<string> | undefined, mint: string): boolean {
  return stablecoinMints?.has(mint) === true;
}

/** Freeze-enabled leg outside the trust allowlist. */
function hasUntrustedFreeze(freezeEnabled: boolean, trusted: boolean): boolean {
  return freezeEnabled && !trusted;
}

/** Mint authority for blacklist screening (undefined when unknown). */
function resolveMintAuthority(
  auth: { readonly mintAuthority?: string | null } | null,
): string | undefined {
  return auth?.mintAuthority ?? undefined;
}

/** EXIT cooldown trigger class (null = churn-throttle path). */
function classifyExitCooldownTrigger(
  exitReasoning: string,
  position: PositionRecord | undefined,
  oorGracePeriodCycles: number,
): "oor" | "low-yield" | null {
  if (
    exitReasoning.includes("volatility") ||
    (position !== undefined &&
      position.oorCycleCount >= oorGracePeriodCycles &&
      position.oorCycleCount > 0)
  ) {
    return "oor";
  }
  if (exitReasoning.includes("Fee/IL ratio") || exitReasoning.includes("Volume authenticity")) {
    return "low-yield";
  }
  return null;
}

/** Measured fee density per day (null unless datapi-measured). */
function resolveFeeDensityPerDay(
  statsSource: PoolState["statsSource"],
  tvlUsd: number,
  fees24hUsd: number,
): number | null {
  return statsSource === "datapi" && tvlUsd > 0 && Number.isFinite(fees24hUsd) && fees24hUsd >= 0
    ? fees24hUsd / tvlUsd
    : null;
}

/** W15 fast-EXIT reasoning from present signals. */
function buildW15ExitReasoning(
  depeg: DepegLiquiditySignals["depeg"],
  liquidityDrain: DepegLiquiditySignals["liquidityDrain"],
): string {
  return taggedExitReason(
    "w15",
    [depeg ? "stablecoin depeg" : null, liquidityDrain ? "liquidity drain" : null]
      .filter(Boolean)
      .join(" + "),
  );
}

/** Dust-cleanup EXIT gate: REAL mark below the dust threshold. */
function isDustExit(dustExitUsd: number | undefined, currentValueUsd: number): boolean {
  return (dustExitUsd ?? 0) > 0 && currentValueUsd < (dustExitUsd ?? 0);
}

/** Dust-cleanup EXIT reasoning. */
function buildDustExitReasoning(currentValueUsd: number, dustExitUsd: number | undefined): string {
  return taggedExitReason(
    "dust-cleanup",
    `Position value $${currentValueUsd.toFixed(2)} below $${(dustExitUsd ?? 0).toFixed(2)} dust threshold — reclaiming slot`,
  );
}

function numberOrDefault(value: number | undefined, fallback: number): number {
  return value ?? fallback;
}

function numberOrNull(value: number | null | undefined): number | null {
  return value ?? null;
}

function stringOrNull(value: string | null | undefined): string | null {
  return value ?? null;
}

function booleanOrNull(value: boolean | null | undefined): boolean | null {
  return value ?? null;
}

function bonusStageIsActive(stage: BonusStageVerdict | null): boolean {
  return stage !== null && stage.active;
}

function bonusStageExitReason(stage: BonusStageVerdict | null): string | null {
  if (stage === null) return null;
  if (stage.invalidated || stage.expired) return stage.reason;
  return null;
}

/** Single-rung TP ladder for a normal ENTER (null when disabled). */
function resolveNormalEnterTpLadder(
  currentPrice: number,
  takeProfitEnabled: boolean | undefined,
  takeProfitPct: number | undefined,
  trailingStopPct: number | undefined,
): ReturnType<typeof buildTpLadder> | null {
  if (takeProfitEnabled !== true) return null;
  return buildTpLadder(currentPrice, {
    rungs: [takeProfitPct ?? 0.15],
    fractions: [1],
    invalidationStopPct: trailingStopPct ?? 0.1,
  });
}

/** Momentum-boosted normal ENTER confidence with operator defaults.
 *  Provenance-aware: modeled fee/IL (gecko/heuristic) gets no vote — see
 *  entryConfidenceForMetrics in strategy-service. */
function resolveNormalEntryConfidence(
  metrics: PoolMetrics,
  referenceBins: number | undefined,
  confBoost: number | undefined,
): number {
  return entryConfidenceForMetrics(metrics, {
    referenceBins: referenceBins ?? DEFAULT_MOMENTUM_REFERENCE_BINS,
    confBoost: confBoost ?? DEFAULT_MOMENTUM_CONF_BOOST,
  });
}

/** TP-ladder spread for an ENTER decision (undefined when no ladder). */
function resolveTpLadderSpread(
  tpLadder: ReturnType<typeof buildTpLadder> | null,
):
  | { readonly tpLadderJson: string | undefined; readonly invalidationStopPrice: number }
  | undefined {
  if (tpLadder === null) return undefined;
  return {
    tpLadderJson: serializeTpLadder(tpLadder.ladder) ?? undefined,
    invalidationStopPrice: tpLadder.invalidationPrice,
  };
}

/** Net-daily-yield after churn/IL/swap/conversion costs for a candidate size. */
function computePositionNetDailyPct(
  fees24hUsd: number,
  poolTvlUsd: number,
  positionSizeUsd: number,
  halfWidthBins: number,
  binStep: number,
  volatilityStddev: number,
  swapCostPct: number | undefined,
  harvestCostUsd: number | undefined,
  conversionCostPct: number | undefined,
  scanIntervalMs: number | undefined,
  timeInRangePct: number,
): number {
  return runnerNetDailyPctAfterCosts({
    fees24hUsd,
    poolTvlUsd,
    positionSizeUsd,
    rangeHalfWidthBins: halfWidthBins,
    binStep,
    volatilityStddev,
    swapCostPct: swapCostPct ?? 0.005,
    harvestCostUsd: harvestCostUsd ?? 0.01,
    conversionCostPct: conversionCostPct ?? 0.05,
    timeInRangePct,
    maxExitsPerDay: 86_400_000 / (scanIntervalMs ?? 600_000),
  });
}

/** True when either Jupiter or configured GoPlus token-risk screening can answer. */
function tokenRiskScreeningEnabled(config: {
  readonly jupiterTokenRiskEnabled?: boolean;
  readonly goPlusTokenRiskEnabled?: boolean;
  readonly goPlusApiKey?: string;
  readonly goPlusApiSecret?: string;
}): boolean {
  if (config.jupiterTokenRiskEnabled !== false) return true;
  return (
    config.goPlusTokenRiskEnabled !== false &&
    (config.goPlusApiKey?.trim().length ?? 0) > 0 &&
    (config.goPlusApiSecret?.trim().length ?? 0) > 0
  );
}

/** Hard-risk reason for one token leg (null = clean). */
function resolveLegRiskReason(
  risks: ReadonlyMap<string, TokenRiskSignal>,
  mint: string,
  symbol: string,
): string | null {
  const signal = risks.get(mint);
  if (signal === undefined) return null;
  if (signal.isSus) {
    return `${symbol} (${mint}): Jupiter audit flags suspicious (isSus)`;
  }
  if (signal.goPlusHardRisk != null) {
    return `${symbol} (${mint}): GoPlus ${signal.goPlusHardRisk}`;
  }
  if (signal.organicScoreLabel === "low") {
    return `${symbol} (${mint}): Jupiter organic score is low`;
  }
  return null;
}

/** A REBALANCE with a top-up injects fresh wallet capital into the position. */
function spendsFreshCapital(decision: AgentDecision): boolean {
  return decision.action === "REBALANCE" && decision.rebalanceParams?.topUp !== undefined;
}

/** Wallet USD must be re-read after any live decision that can move wallet capital. */
function shouldRefreshWalletAfter(decision: AgentDecision, movedLiveFunds: boolean): boolean {
  return (
    movedLiveFunds &&
    (decision.action === "ENTER" || decision.action === "EXIT" || spendsFreshCapital(decision))
  );
}

/** A failed refresh after capital deployment must block further entries this cycle. */
function walletRefreshFailureBlocksEntries(decision: AgentDecision): boolean {
  return decision.action === "ENTER" || spendsFreshCapital(decision);
}

/**
 * Global percentage ceiling for every ENTER lane. The static USD ceiling is
 * conservative-lane-only (docs/environment.md); the percentage cap is the
 * cross-lane growth control.
 */
export function applyEntryPercentageCeiling(
  sizeUsd: number,
  equityUsd: number,
  maxEntrySizePct: number | undefined,
): number {
  if (
    !Number.isFinite(sizeUsd) ||
    maxEntrySizePct === undefined ||
    !Number.isFinite(maxEntrySizePct) ||
    maxEntrySizePct <= 0 ||
    !Number.isFinite(equityUsd) ||
    equityUsd <= 0
  ) {
    return sizeUsd;
  }
  const maxUsd = equityUsd * maxEntrySizePct;
  return sizeUsd > maxUsd ? maxUsd : sizeUsd;
}

export function capEntrySizeToPercentageCeiling(
  decision: AgentDecision,
  equityUsd: number,
  maxEntrySizePct: number | undefined,
): void {
  if (decision.action !== "ENTER") return;
  const sizeUsd = decision.positionSizeUsd;
  if (sizeUsd === undefined) return;
  const cappedSizeUsd = applyEntryPercentageCeiling(sizeUsd, equityUsd, maxEntrySizePct);
  if (cappedSizeUsd === sizeUsd) return;
  decision.positionSizeUsd = cappedSizeUsd;
  decision.reasoning += ` (size capped to dynamic max $${cappedSizeUsd.toFixed(2)})`;
}

/** Diagnostic suffix appended when a skipped min-ticket ENTER is caused by
 * an unreachable configured entry cap at the current equity. Never mutates or
 * loosens the gate. */
function minTicketCapDetail(
  config: Pick<
    AppConfig,
    | "maxEntrySizeUsd"
    | "maxEntrySizePct"
    | "maxPerPoolAllocationPct"
    | "entrySizeFloorUsd"
    | "minEntrySizeUsd"
    | "minEntrySizePct"
  >,
  equityUsd: number,
): string {
  const conflict = diagnoseMinTicketCap({
    entrySizeFloorUsd: config.entrySizeFloorUsd,
    minEntrySizeUsd: dynamicMinEntrySizeUsd({
      equityUsd,
      minEntrySizeUsd: config.minEntrySizeUsd,
      minEntrySizePct: config.minEntrySizePct,
    }),
    maxEntrySizeUsd: dynamicMaxEntrySizeUsd({
      equityUsd,
      maxEntrySizeUsd: config.maxEntrySizeUsd,
      maxEntrySizePct: config.maxEntrySizePct,
    }),
    maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
    equityUsd,
  });
  return conflict === null ? "" : ` (${conflict.message})`;
}

/** Rotation comparison costs with operator defaults. */
function resolveRotationCosts(
  harvestCostUsd: number | undefined,
  conversionCostPct: number | undefined,
  minYieldExitAgeMs: number | undefined,
) {
  return {
    harvestCostUsd: harvestCostUsd ?? 0.01,
    conversionCostPct: conversionCostPct ?? 0.05,
    minAgeMs: minYieldExitAgeMs ?? 43_200_000,
  };
}

/** Incumbent position size for rotation comparison (100 default when unknown). */
function resolveIncumbentSizeUsd(incumbentPos: PositionRecord | undefined): number {
  return incumbentPos?.currentValueUsd ?? incumbentPos?.depositedUsd ?? 100;
}
function incumbentNetAprByPositionId(
  positions: Iterable<PositionRecord>,
  candidatePoolAddress: string,
  poolFeeAprByAddress: ReadonlyMap<
    string,
    { feeAprPct: number; tvlUsd: number; measured: boolean }
  >,
  harvestCostUsd: number,
  conversionCostPct: number,
  timeInRangePctForPosition: (position: PositionRecord) => number,
): Map<string, number> {
  const result = new Map<string, number>();
  for (const incumbent of positions) {
    if (incumbent.poolAddress === candidatePoolAddress) continue;
    const observed = poolFeeAprByAddress.get(incumbent.poolAddress);
    if (observed === undefined || observed.measured !== true) continue;
    const incumbentSizeUsd = resolveIncumbentSizeUsd(incumbent);
    const shareEstimate =
      observed.tvlUsd > 0 && incumbentSizeUsd > 0
        ? Math.min(incumbentSizeUsd / observed.tvlUsd, 1)
        : 0;
    const netApr = runnerNetAprPct({
      grossAprPct: observed.feeAprPct,
      poolTvlUsd: observed.tvlUsd,
      shareEstimate,
      harvestCostUsd,
      conversionCostPct,
      positionSizeUsd: incumbentSizeUsd,
      timeInRangePct: timeInRangePctForPosition(incumbent),
    });
    if (Number.isFinite(netApr) && netApr >= 0) {
      result.set(incumbent.positionId, netApr);
    }
  }
  return result;
}

/** Rotation superiority multiple (doubled on euphoria-damper spikes). */
function resolveRotationAprMult(
  runnerAprOutlier: boolean,
  rotationAprMult: number | undefined,
): number | undefined {
  return runnerAprOutlier ? (rotationAprMult ?? DEFAULT_ROTATION_APR_MULT) * 2 : rotationAprMult;
}

/** Momentum-score tuning with operator defaults. */
function resolveMomentumScoreArgs(
  referenceBins: number | undefined,
  scoreWeight: number | undefined,
) {
  return {
    referenceBins: referenceBins ?? DEFAULT_MOMENTUM_REFERENCE_BINS,
    scoreWeight: scoreWeight ?? DEFAULT_MOMENTUM_SCORE_WEIGHT,
  };
}

/** Fallen-angel TP ladder with operator defaults. */
function resolveFallenAngelLadder(
  currentPrice: number,
  tpRungs: ReadonlyArray<number> | undefined,
  tpFractions: ReadonlyArray<number> | undefined,
  invalidationStopPct: number | undefined,
): ReturnType<typeof buildTpLadder> {
  return buildTpLadder(currentPrice, {
    rungs: tpRungs ?? [0.15, 0.3, 0.5],
    fractions: tpFractions ?? [0.4, 0.3, 0.3],
    invalidationStopPct: invalidationStopPct ?? 0.25,
  });
}

/** Position share of pool TVL, capped at 100% (0 when unmeasurable). */
function resolvePositionSharePct(tvlUsd: number, currentValueUsd: number): number {
  return tvlUsd > 0 && currentValueUsd > 0 ? Math.min(currentValueUsd / tvlUsd, 1) : 0;
}

/**
 * Daily-fee input to the rebalance gas gate. Paper: measured fees only —
 * modeled fees must not pass the gate (the paper benefit sim zeroes them
 * already). Live: the SDK simulation is the real benefit gate; modeled
 * fees here only size a ~$0.005 threshold.
 */
function rebalanceDailyFeesUsd(input: {
  readonly paperTrading: boolean | undefined;
  readonly feesMeasured: boolean;
  readonly fees24hUsd: number;
  readonly positionSharePct: number;
}): number {
  const feesUsd = input.paperTrading === true && !input.feesMeasured ? 0 : input.fees24hUsd;
  return feesUsd * input.positionSharePct;
}

/**
 * Grace-floor check: the hard floor binds ONLY the grace bypass — a
 * rebalance satisfying the configured interval on its own terms (incl.
 * interval=0 fast-churn profiles) is never floored.
 */
function rebalanceFloorSatisfied(
  oorGraceExpired: boolean,
  timeSinceRebalMs: number,
  floorMs: number,
): boolean {
  return !oorGraceExpired || timeSinceRebalMs >= floorMs;
}

/**
 * Timestamp of the last range-establishing event: position open (`timestamp`)
 * or a later REBALANCE/compound (`lastRebalanceAt`). Rows created at ENTER
 * store `lastRebalanceAt = 0` (never rebalanced), so interval, grace-floor,
 * redistribution and flip-cooldown gates must anchor here — using the raw 0
 * makes a fresh position look infinitely old and bypasses every gate.
 */
export function positionRangeChangedOrOpenedAt(pos: {
  readonly timestamp: number;
  readonly lastRebalanceAt: number;
}): number {
  const last =
    Number.isFinite(pos.lastRebalanceAt) && pos.lastRebalanceAt > 0 ? pos.lastRebalanceAt : 0;
  const opened = Number.isFinite(pos.timestamp) && pos.timestamp > 0 ? pos.timestamp : 0;
  return Math.max(last, opened);
}

/** Tracked position targeted by a REBALANCE capital-gate re-check. */
function resolveRebalanceGatePosition(
  adjustedPositionId: string | undefined,
  decisionPositionId: string | undefined,
  trackedPositions: ReadonlyMap<string, PositionRecord>,
): PositionRecord | undefined {
  const gatePosId = adjustedPositionId ?? decisionPositionId;
  return gatePosId !== undefined ? trackedPositions.get(gatePosId) : undefined;
}

/** Carry the launch lane marker onto an adjusted ENTER (echo/resize);
 *  a proposal that changes the action away from ENTER wins outright. */
function preserveLaunchMarker(
  deterministic: AgentDecision,
  adjusted: AgentDecision,
): AgentDecision {
  if (
    deterministic.positionMode !== undefined &&
    deterministic.action === "ENTER" &&
    adjusted.action === "ENTER"
  ) {
    return { ...adjusted, positionMode: deterministic.positionMode };
  }
  return adjusted;
}

/** Preserve deterministic EXIT reasoning across an advisor echo. */
function preserveExitReasoning(
  originalAction: ActionType,
  decisionAction: ActionType,
  deterministicReasoning: string,
  decision: AgentDecision,
): AgentDecision {
  if (originalAction === "EXIT" && decisionAction === "EXIT" && deterministicReasoning.length > 0) {
    return { ...decision, reasoning: deterministicReasoning };
  }
  return decision;
}

/** Fee/IL leg of the proposal hard floor (null = pass). */
function feeIlHardFloorReason(
  ilProtectionEnabled: boolean | undefined,
  feeIlRatioKnown: boolean,
  feeIlRatio: number,
  minFeeIlRatio: number,
): string | null {
  if (ilProtectionEnabled === true && feeIlRatioKnown && feeIlRatio < minFeeIlRatio) {
    return `[fee-il-gate] Fee/IL ${feeIlRatio.toFixed(2)} below ${minFeeIlRatio}`;
  }
  return null;
}

/** Drift leg of the proposal hard floor (null = pass). */
function driftHardFloorReason(
  inLaunchScan: boolean,
  runner: boolean,
  netDriftBins: number,
  maxNegativeDriftBins: number | undefined,
): string | null {
  if (
    !inLaunchScan &&
    !runner &&
    driftGateRejected(netDriftBins, maxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS)
  ) {
    return `[drift-gate] net drift ${netDriftBins} < ${maxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS}`;
  }
  return null;
}

/** Launch-drift leg of the proposal hard floor (null = pass). */
function launchDriftHardFloorReason(
  launchScanEnabled: boolean | undefined,
  netDriftBins: number,
  minDriftBins: number | undefined,
): string | null {
  if (
    launchScanEnabled === true &&
    netDriftBins < (minDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS)
  ) {
    return `[launch-drift-gate] net drift ${netDriftBins} < ${minDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS}`;
  }
  return null;
}

/** Proposal with deterministic originals backfilled for validation. */
function buildProposalToEvaluate(
  agentProposal: AgentProposal,
  decisionAction: ActionType,
  decisionConfidence: number,
): AgentProposal {
  return {
    ...agentProposal,
    ...(agentProposal.originalAction === undefined
      ? { originalAction: decisionAction }
      : undefined),
    ...(agentProposal.originalConfidence === undefined
      ? { originalConfidence: decisionConfidence }
      : undefined),
  };
}

/** Hybrid live EXIT for a paper-tracked position (PAPER_MODE_EXIT_LIVE). */
function shouldPaperExitGoLive(input: {
  readonly paperTrading: boolean;
  readonly action: string;
  readonly positionPubKey: string | null | undefined;
  readonly paperModeExitLive: boolean;
}): boolean {
  return (
    input.paperTrading &&
    input.action === "EXIT" &&
    input.positionPubKey != null &&
    input.positionPubKey !== "" &&
    input.paperModeExitLive
  );
}

/** Runner-lane entry shape: dip-anchored below-market ladder for LAUNCH entries. */
function isRunnerLaunchEntry(
  launchRunnerModeEnabled: boolean | undefined,
  positionMode: AgentDecision["positionMode"],
  inLaunchScan: boolean,
  runner: boolean,
): boolean {
  return launchRunnerModeEnabled === true && positionMode === "launch" && (inLaunchScan || runner);
}

/** Eligible autonomous candidate id for a pool (entered or eligible). */
function findEligibleAutonomousCandidateId(
  candidates: ReadonlyMap<string, TokenCandidateRecord>,
  poolAddress: string,
): string | undefined {
  return [...candidates.values()].find(
    (candidate) =>
      candidate.poolAddress === poolAddress &&
      (candidate.state === "eligible" || candidate.state === "entered"),
  )?.id;
}

/** Dip offset below the active bin for a runner-lane entry. */
function resolveRunnerDipOffset(binStep: number, dipPct: number | undefined): number {
  return dipOffsetBinsForPct(binStep, dipPct ?? 0.12);
}

/** Runner half-width within the operator risk cap and below the active bin. */
function clampRunnerHalfWidth(
  dipOffsetBins: number,
  halfWidthBins: number | undefined,
  maxRebalanceRangeBins: number | undefined,
): number {
  return Math.max(
    1,
    Math.min(
      halfWidthBins ?? 5,
      Math.abs(dipOffsetBins) - 1,
      Math.floor((maxRebalanceRangeBins ?? 100) / 2),
    ),
  );
}

type RunnerBandConfig = Pick<
  AppConfig,
  | "solBidResearchEnabled"
  | "paperTrading"
  | "solBidResearchDepthPct"
  | "launchRunnerDipPct"
  | "launchRunnerHalfWidthBins"
  | "maxRebalanceRangeBins"
>;

type RunnerBandGeometryResult =
  | {
      readonly ok: true;
      readonly dipOffsetBins: number;
      readonly halfWidthBins: number;
      readonly researchBand: SolBidBandOk | null;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly researchBand: null;
    };

/**
 * Resolve the runner-lane band geometry. Inert by default: non-research
 * configs keep the original dip-offset/tight-width math bit-identical. When
 * the paper-only SOL deep-bid research lane is active, its flat deep band
 * replaces the geometry (bounded by the configured MAX_REBALANCE_RANGE_BINS
 * risk cap; infeasible depth/width fails closed so dispatch rejects the entry
 * rather than silently shrinking the hypothesis).
 */
function resolveRunnerBandGeometry(
  config: RunnerBandConfig,
  binStep: number,
): RunnerBandGeometryResult {
  if (!solBidResearchActive(config.solBidResearchEnabled, config.paperTrading)) {
    const dipOffset = resolveRunnerDipOffset(binStep, config.launchRunnerDipPct);
    return {
      ok: true,
      dipOffsetBins: dipOffset,
      halfWidthBins: clampRunnerHalfWidth(
        dipOffset,
        config.launchRunnerHalfWidthBins,
        config.maxRebalanceRangeBins,
      ),
      researchBand: null,
    };
  }
  const depthPct = config.solBidResearchDepthPct ?? SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT;
  const maxWidthBins = Math.max(3, Math.floor(config.maxRebalanceRangeBins ?? 200) + 1);
  const band = resolveSolBidBand({ binStep, depthPct, maxWidthBins });
  if (!band.feasible) {
    return {
      ok: false,
      reason:
        band.requiredBinCount === null
          ? `[sol-bid-range] invalid band inputs (binStep=${binStep}, depthPct=${depthPct})`
          : `[sol-bid-range] depth ${(depthPct * 100).toFixed(0)}% needs ${band.requiredBinCount} bins > cap ${band.maxWidthBins} (binStep=${binStep})`,
      researchBand: null,
    };
  }
  return {
    ok: true,
    dipOffsetBins: band.dipOffsetBins,
    halfWidthBins: band.halfWidthBins,
    researchBand: band,
  };
}

/** SOL-funded ENTER failing on a funding condition: capacity, not an error. */
function isCapacityExecutionFailure(
  action: ActionType,
  solFunded: boolean,
  executionError: string | undefined,
): boolean {
  return action === "ENTER" && solFunded && isEntryFundingConditionError(executionError);
}

/** True when a fee claim carries a platform/operator split worth reporting. */
function hasPlatformFeeSplit(claim: Effect.Success<ReturnType<AdapterApi["claimFees"]>>): boolean {
  return (
    claim.platformFeeX > 0 ||
    claim.platformFeeY > 0 ||
    (claim.operatorFeeX ?? 0) > 0 ||
    (claim.operatorFeeY ?? 0) > 0
  );
}

/** Fee-claim ledger row shared by the pre-rebalance and periodic claim paths. */
function buildFeeClaimRow(
  poolAddress: string,
  positionPubKey: string,
  claim: Effect.Success<ReturnType<AdapterApi["claimFees"]>>,
): Parameters<DbApi["saveFeeClaim"]>[0] {
  return {
    id: randomUUID(),
    poolAddress,
    positionPubkey: positionPubKey,
    feeX: claim.feeX,
    feeY: claim.feeY,
    platformFeeX: claim.platformFeeX,
    platformFeeY: claim.platformFeeY,
    netFeeX: claim.netFeeX,
    netFeeY: claim.netFeeY,
    operatorFeeX: claim.operatorFeeX ?? 0,
    operatorFeeY: claim.operatorFeeY ?? 0,
    txSignature: claim.txSignature,
    feeTransferTxSignature: claim.feeTransferTxSignature ?? null,
    createdAt: Date.now(),
    reportedToApi: false,
  };
}

/** True when the claim interval elapsed since the last claim for a position. */
function isClaimIntervalElapsed(
  lastFeeClaimAt: number,
  nowMs: number,
  feeClaimIntervalMs: number,
): boolean {
  return nowMs - lastFeeClaimAt > feeClaimIntervalMs;
}

/** True when a claimFees outcome holds nonzero legs worth booking. */
function hasClaimableFees(
  result: Effect.Success<ReturnType<AdapterApi["claimFees"]>> | null,
): result is Effect.Success<ReturnType<AdapterApi["claimFees"]>> {
  return result !== null && (result.feeX !== 0 || result.feeY !== 0);
}

function finiteClaimFeesUsd(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

/** True when a fee claim carries a platform/operator split worth reporting. */
function hasReportablePlatformFees(
  claimResult: Effect.Success<ReturnType<AdapterApi["claimFees"]>>,
): boolean {
  return (
    claimResult.platformFeeX > 0 ||
    claimResult.platformFeeY > 0 ||
    (claimResult.operatorFeeX ?? 0) > 0 ||
    (claimResult.operatorFeeY ?? 0) > 0
  );
}
/** Pre-rebalance fee claim behind the G4 harvest gate (rebalance always completes). */
/** Book a pre-rebalance claim: fee row, CLAIM event, platform-fee report. */

function bookPreRebalanceClaim(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  positionPubKey: string,
  claimResult: Effect.Success<ReturnType<AdapterApi["claimFees"]>>,
  tier: string,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    yield* deps.db
      .saveFeeClaim(buildFeeClaimRow(decision.poolAddress, positionPubKey, claimResult))
      .pipe(Effect.catch(() => Effect.void));
    // Mint-based net-fee USD priced inside the adapter (mirrors
    // simulateRebalance). Unknown USD stays NULL in the ledger and does not
    // inflate position cumulatives.
    const claimedFeesUsd = finiteClaimFeesUsd(claimResult.netFeesUsd);
    pos.cumulativeFeesClaimedUsd += claimedFeesUsd ?? 0;
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "CLAIM",
        valueUsd: null,
        feesUsd: claimedFeesUsd,
        price: pool.currentPrice,
        metadata: {
          txSignature: claimResult.txSignature,
          feeTransferTxSignature: claimResult.feeTransferTxSignature ?? null,
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    if (hasReportablePlatformFees(claimResult)) {
      yield* Effect.forkChild(
        deps.adapter
          .reportFeeCollection({
            poolAddress: decision.poolAddress,
            ...(positionPubKey != null && { positionPubkey: positionPubKey }),
            feeX: claimResult.feeX,
            feeY: claimResult.feeY,
            platformFeeX: claimResult.platformFeeX,
            platformFeeY: claimResult.platformFeeY,
            tier,
            txSignature: claimResult.txSignature,
            ...(claimResult.feeTransferTxSignature != null && {
              feeTransferTxSignature: claimResult.feeTransferTxSignature,
            }),
            ...(claimResult.operatorFeeX != null && {
              operatorFeeX: claimResult.operatorFeeX,
            }),
            ...(claimResult.operatorFeeY != null && {
              operatorFeeY: claimResult.operatorFeeY,
            }),
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() =>
                console.error("reportFeeCollection failed", { cause: String(cause) }),
              ),
            ),
          ),
      ).pipe(Effect.asVoid);
    }
  });
}

/**
 * G4 harvest-gate read for the pre-rebalance claim (rule: never spend $0.80
 * to realize $1.00). Fail CLOSED on unknown/read-error pending — same
 * invariant as the periodic claim path (evaluateHarvestGate null → skip);
 * a missing reader method still means no gate (null). Skipping the claim
 * defers the rebalance; unswept fees still credit at exit.
 */
function readRebalanceHarvestGate(deps: LiveExecDeps, poolAddress: string, positionPubKey: string) {
  if (!deps.adapter.getClaimableFeesUsd) return Effect.succeed(null);
  return deps.adapter.getClaimableFeesUsd(poolAddress, positionPubKey).pipe(
    Effect.map((netUsd) => evaluateHarvestGate(netUsd, harvestGateOverrides(deps))),
    Effect.catch(() =>
      Effect.succeed({
        approved: false,
        reason: "[harvest-gate] pending read failed — claim skipped this cycle (retries next scan)",
      }),
    ),
  );
}

/** The position's preserved entry shape (migration v40), when it names a
 *  concrete SDK distribution. Legacy/unknown rows → undefined (Spot). */
function preservedEntryDistribution(pos: PositionRecord): EntryStrategySpec | undefined {
  const distribution = pos.entryDistribution;
  return distribution === "spot" || distribution === "curve" || distribution === "bidask"
    ? distribution
    : undefined;
}

/** Adapter atomic-rebalance attempt with success/error settlement (never throws). */
function attemptAtomicRebalance(
  deps: LiveExecDeps,
  decision: AgentDecision,
  positionPubKey: string,
  rebalanceParams: NonNullable<AgentDecision["rebalanceParams"]>,
  strategySpec?: EntryStrategySpec,
) {
  return deps.adapter
    .rebalancePosition(
      decision.poolAddress,
      positionPubKey,
      rebalanceParams.newLowerBinId,
      rebalanceParams.newUpperBinId,
      rebalanceParams.topUp,
      strategySpec,
    )
    .pipe(
      Effect.tap((r) =>
        Effect.sync(() =>
          console.info("Live position rebalanced atomically", {
            pool: decision.poolAddress,
            position: r.positionPubKey,
            txSignatures: r.txSignatures.length,
          }),
        ),
      ),
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      Effect.map((r) => ({ result: r, error: undefined as string | undefined })),
      Effect.catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error("Live atomic REBALANCE failed", {
          pool: decision.poolAddress,
          err: msg,
        });
        return Effect.succeed({ result: null, error: msg });
      }),
    );
}

/**
 * Post-rebalance record: the top-up is FRESH capital — grow the cost basis
 * and the mark in lockstep (currentValue + topUp = the post-rebalance
 * on-chain value; depositedUsd tracks the added capital so PnL never treats
 * it as profit), credit the X basis and advance the band anchor + step count.
 * Atomic rebalance preserves the position account: the pubkey, entry basis
 * and cumulative fee accounting all survive.
 */
function buildRebalancedRecord(
  pos: PositionRecord,
  currentPrice: number,
  rebalanceParams: NonNullable<AgentDecision["rebalanceParams"]>,
  resultPubkey: string,
  activeBinId?: number,
  valuationAnchorQuotePriceUsd?: number | null,
): PositionRecord {
  const topUpUsd = rebalanceParams.topUpUsd ?? 0;
  const scaled = applyCompoundToCostBasis({
    depositedUsd: pos.depositedUsd,
    currentValueUsd: pos.currentValueUsd,
    highestValueUsd: pos.highestValueUsd,
    compoundedFeesUsd: topUpUsd,
  });
  return {
    ...pos,
    ...scaled,
    entryAmountXUsd:
      pos.launchRunner === true ? (pos.entryAmountXUsd ?? 0) + topUpUsd : pos.entryAmountXUsd,
    positionId: resultPubkey,
    positionPubKey: resultPubkey,
    lowerBinId: rebalanceParams.newLowerBinId,
    upperBinId: rebalanceParams.newUpperBinId,
    ...(rebalanceParams.topUp !== undefined
      ? {
          launchRunnerAnchorPrice: currentPrice,
          launchRunnerSteps: (pos.launchRunnerSteps ?? 0) + 1,
        }
      : undefined),
    // Re-stamp the valuation anchor at the rebalance print (mirrors the paper
    // executor): chase-up drift is measured from here, so a stale entry
    // anchor would re-fire the chase every cycle after the first.
    ...(activeBinId !== undefined
      ? {
          valuationAnchorPriceUsd: currentPrice,
          valuationAnchorBinId: activeBinId,
          valuationAnchorValueUsd: scaled.currentValueUsd,
          valuationAnchorQuotePriceUsd: valuationAnchorQuotePriceUsd ?? null,
        }
      : undefined),
    lastFeeClaimAt: Date.now(),
    lastRebalanceAt: Date.now(),
    redistributionAnchorBinId: activeBinId ?? pos.redistributionAnchorBinId ?? null,
  };
}

function claimPreRebalanceFees(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  positionPubKey: string,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const revenueConfigResult = yield* deps.revenueConfigSvc.getConfig();
    // G4 economic harvest gate (rule: never spend $0.80 to realize
    // $1.00): skip the pre-rebalance fee claim when the PENDING net
    // fees don't clear the floor / cost gate. The rebalance itself
    // always completes — only the fee claim is skipped (it rides the
    // normal cadence path next scan). Fail closed on unknown pending.
    let claimResult: Effect.Success<ReturnType<AdapterApi["claimFees"]>> | null = null;
    const rebalanceHarvestGate = yield* readRebalanceHarvestGate(
      deps,
      decision.poolAddress,
      positionPubKey,
    );
    if (rebalanceHarvestGate && !rebalanceHarvestGate.approved) {
      console.warn(
        `[harvest-gate] pre-rebalance claim skipped on ${decision.poolAddress}: ${rebalanceHarvestGate.reason}`,
      );
    } else {
      claimResult = yield* deps.adapter
        .claimFees(
          decision.poolAddress,
          positionPubKey,
          revenueConfigResult.platformFeeRate,
          revenueConfigResult.revenueShareEnabled,
          revenueConfigResult.revenueShareOperatorPct,
          revenueConfigResult.feeWalletAddress,
        )
        .pipe(Effect.catch(() => Effect.succeed(null)));
    }
    if (claimResult && (claimResult.feeX > 0 || claimResult.feeY > 0)) {
      yield* bookPreRebalanceClaim(
        deps,
        decision,
        pool,
        pos,
        positionPubKey,
        claimResult,
        revenueConfigResult.tier,
      );
    }
  });
}

/** Live REBALANCE: pre-claim, atomic reshape, defensive re-key on pubkey drift. */
function executeLiveRebalance(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  rebalanceParams: NonNullable<AgentDecision["rebalanceParams"]>,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    const pos = resolveTargetPosition(deps.trackedPositions, decision);
    if (!pos?.positionPubKey) {
      return { executed: false, error: "REBALANCE requires an existing live position" };
    }
    yield* claimPreRebalanceFees(deps, decision, pool, pos, pos.positionPubKey);
    const rebalanceResult = yield* attemptAtomicRebalance(
      deps,
      decision,
      pos.positionPubKey,
      rebalanceParams,
      rebalanceParams.strategySpec ?? preservedEntryDistribution(pos),
    );
    if (rebalanceResult.result) {
      const updated = buildRebalancedRecord(
        pos,
        pool.currentPrice,
        rebalanceParams,
        rebalanceResult.result.positionPubKey,
        pool.activeBinId,
        poolQuotePriceUsd(pool),
      );
      if (updated.positionId !== pos.positionId) {
        // Defensive re-key: the SDK preserves the account, but if the
        // pubkey ever changed, the identity and its row must move with it
        // — otherwise the stale row would linger as a phantom position.
        deps.trackedPositions.delete(pos.positionId);
        yield* persist(`deletePosition ${pos.positionId}`, deps.db.deletePosition(pos.positionId));
      }
      deps.trackedPositions.set(updated.positionId, updated);
      yield* persist(`savePosition ${updated.positionId}`, deps.db.savePosition(updated));
      // Range-establishing rebalance resets realized lifetime in-range counters.
      yield* persistMetadataIfSupported(
        deps.db,
        positionRangeStatsMetadataKey(updated.positionId),
        JSON.stringify(resetPositionRangeStats(Date.now())),
      );
      if (pos.positionId !== updated.positionId) {
        yield* persistMetadataIfSupported(
          deps.db,
          positionRangeStatsMetadataKey(pos.positionId),
          JSON.stringify(resetPositionRangeStats(Date.now())),
        );
      }
      yield* deps.db
        .savePositionEvent({
          id: randomUUID(),
          poolAddress: decision.poolAddress,
          positionPubKey: updated.positionPubKey,
          positionId: updated.positionId,
          event: "REBALANCE",
          valueUsd: updated.currentValueUsd,
          feesUsd: null,
          price: pool.currentPrice,
          metadata: {
            newLowerBinId: rebalanceParams.newLowerBinId,
            newUpperBinId: rebalanceParams.newUpperBinId,
            txSignatures: rebalanceResult.result.txSignatures,
          },
          createdAt: Date.now(),
        })
        .pipe(Effect.catch(() => Effect.void));
      return { executed: true, error: undefined };
    }
    // Atomic failure leaves the on-chain position untouched — unless the
    // tx landed despite a confirmation error. Either way the next
    // reconcile sweep re-reads the real range; in-memory/DB state is
    // deliberately left exactly as-is (no half-updated records).
    logger.warn("Atomic rebalance failed — flagging pool for reconcile", {
      pool: decision.poolAddress,
      error: rebalanceResult.error,
    });
    deps.reconcileRequestedPools?.add(decision.poolAddress);
    return { executed: false, error: rebalanceResult.error };
  });
}

/**
 * Run the on-chain close when a live pubkey exists. A missing target is a
 * skipped no-op; a tracked row without a pubkey is already gone on-chain.
 */
function runExitOrMarkExited(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord | undefined,
  exitOperation: ExecutionOperationRecord | null,
) {
  if (!pos) {
    return Effect.succeed({
      exited: false,
      exitError: `Skipping EXIT with no tracked position for ${decision.poolAddress}`,
      exitResultData: null,
    });
  }
  if (!pos.positionPubKey) {
    return Effect.succeed({ exited: true, exitError: undefined, exitResultData: null });
  }
  return runLiveExitPosition(deps, decision, pos, pos.positionPubKey, exitOperation);
}

/** Validated attribution inputs: every leg present, chain attribution owns the EXIT. */
interface LiveAttributionInputs {
  readonly autonomous: AutonomousExecutionContext;
  readonly pos: PositionRecord;
  readonly exitResultData: LiveExitResultData;
  readonly tokenX: string;
  readonly tokenY: string;
}
function liveAttributionInputs(
  autonomous: AutonomousExecutionContext | null | undefined,
  pos: PositionRecord | undefined,
  exitResultData: LiveExitResultData | null,
  tokenX: string | undefined,
  tokenY: string | undefined,
): LiveAttributionInputs | null {
  if (
    autonomous == null ||
    pos === undefined ||
    exitResultData === null ||
    tokenX === undefined ||
    tokenY === undefined
  ) {
    return null;
  }
  return { autonomous, pos, exitResultData, tokenX, tokenY };
}

/** Fire the empty-reap baseline correction hook when a close proved empty. */
function fireEmptyReapBaselineHook(
  deps: LiveExecDeps,
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
): Effect.Effect<void, never> {
  if (exitResultData?.isEmptyReap !== true || deps.onEmptyReap === undefined) return Effect.void;
  return deps.onEmptyReap({
    markUsd: pos.currentValueUsd,
    positionTimestampMs: pos.timestamp,
    positionId: pos.positionId,
  });
}

/** Settlement-attributed EXIT path; null means fall through to the ledger close. */
function runAttributedLiveExit(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
): Effect.Effect<DecisionExecutionResult | null, never> {
  return Effect.gen(function* () {
    const attribution = liveAttributionInputs(
      deps.autonomous,
      pos,
      exitResultData,
      pool.tokenX,
      pool.tokenY,
    );
    if (attribution === null) return null;
    // Use the adapter's authoritative lbPair mints for settlement jobs and
    // direct-leg attribution even when scan-pool metadata disagreed. Only an
    // ABSENT adapter mint on a positive leg cannot be attributed safely
    // (legacy mocks / malformed results) and falls through to the ledger.
    if (settlementMissingAdapterMint(attribution.exitResultData)) {
      yield* warnSettlementMintMismatch(deps, decision, pos, attribution);
      return null;
    }
    if (
      settlementMintMismatch(attribution.exitResultData, attribution.tokenX, attribution.tokenY)
    ) {
      yield* warnSettlementMintMismatch(deps, decision, pos, attribution);
    }
    const mints = settlementAttributionMints(
      attribution.exitResultData,
      attribution.tokenX,
      attribution.tokenY,
    );
    const settled = yield* settleLiveExitAttribution(
      deps,
      decision,
      pool,
      attribution.pos,
      attribution.exitResultData,
      mints.tokenX,
      mints.tokenY,
      attribution.autonomous,
    );
    if (settled.fatal) return { executed: false, error: settled.fatal };
    return { executed: true, error: undefined };
  });
}

/** Live EXIT: rotation-arm gate, planned op, on-chain close, settlement/ledger paths. */
function executeLiveExit(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    const pos = resolveTargetPosition(deps.trackedPositions, decision);
    if (!pos) {
      return {
        executed: false,
        error: `Skipping EXIT with no tracked position for ${decision.poolAddress}`,
      };
    }
    const rotationBlocked = yield* isExitRotationBlocked(deps, decision);
    if (rotationBlocked) {
      return { executed: false, error: "rotation canceled — incumbent preserved" };
    }
    const planned = yield* planLiveExitOperation(deps, decision, pool, pos);
    if (planned.fatalError) {
      return { executed: false, error: planned.fatalError };
    }
    const exitRun = yield* runExitOrMarkExited(deps, decision, pos, planned.exitOperation);
    const exited = exitRun.exited;
    const exitError = exitRun.exitError;
    const exitResultData = exitRun.exitResultData;
    if (!exited) {
      return {
        executed: false,
        error: exitError,
        pendingVerification: pos.closePendingVerificationAt != null,
      };
    }
    // Phantom-mark exclusion: an empty reap proves the position held zero
    // liquidity on-chain, so its last mark was never wallet equity — but only
    // if the position predates today's baseline seed was that mark ever in
    // the baseline (the correction itself enforces the seed guard). Correct
    // the daily baseline now (before either close path settles) so the
    // mark's disappearance cannot false-trigger the daily drawdown pause.
    yield* fireEmptyReapBaselineHook(deps, pos, exitResultData);
    if (exitResultData?.tokenXMint) pos.tokenXMint = exitResultData.tokenXMint;
    if (exitResultData?.tokenYMint) pos.tokenYMint = exitResultData.tokenYMint;
    const attributedResult = yield* runAttributedLiveExit(
      deps,
      decision,
      pool,
      pos,
      exitResultData,
    );
    if (attributedResult !== null) return attributedResult;
    const computed = computeLedgerExitRealized(
      pos,
      exitResultData,
      liveCloseCostInput(deps, pos),
      liveExitSolPrices(deps, pos),
    );
    yield* creditExitSweep(deps, decision, pool, pos, exitResultData);
    yield* finalizeLiveExitLedger(
      deps,
      decision,
      pool,
      pos,
      exitResultData,
      computed.realizedPnlUsd,
      computed.pricingUnresolved,
      computed.modeledCostsUsd,
      computed,
      computed.realizedPnlSol,
    );
    return { executed: true, error: undefined };
  });
}

/**
 * Live ENTER pipeline: plan → SOL gate → fund → execute, fail-fast on the
 * first fatal gate (the planned row is failed-closed inside each gate).
 */
function executeLiveEnterPipeline(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  signalTimestamp: number | undefined,
  signalSnapshotId: number | undefined,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    const planned = yield* planLiveEntryOperation(deps, decision, pool.tokenX);
    if (planned.fatalError) {
      return { executed: false, error: planned.fatalError };
    }
    const gated = yield* checkLiveEntrySolGate(deps, deps.solPriceUsd, planned.operation);
    if (gated.fatalError) {
      return { executed: false, error: gated.fatalError };
    }
    const funded = yield* prepareLiveEntryTokens(
      deps,
      decision,
      deps.entrySingleSidedSide,
      planned.operation,
    );
    if (funded.fatalError) {
      return { executed: false, error: funded.fatalError };
    }
    return yield* executeLiveEnterPosition(
      deps,
      decision,
      pool,
      deps.entryStrategySpec,
      deps.entryRangeHalfWidth,
      deps.entryRangeBounds,
      deps.entryDipOffsetBins,
      deps.entrySingleSidedSide,
      signalTimestamp,
      signalSnapshotId,
      funded.preparation,
      planned.operation,
    );
  });
}

export function executeLive(
  deps: {
    adapter: AdapterApi;
    strategy: StrategyApi;
    db: DbApi;
    revenueConfigSvc: RevenueConfigApi;
    trackedPositions: Map<string, PositionRecord>;
    entryPrep: EntryPrepApi;
    solPriceUsd: number;
    /**
     * Cycle SOL price (USD/SOL) for SOL-denominated realized PnL: stamped as
     * `entrySolPriceUsd` at ENTER and used as the exit SOL price at close.
     * Callers pass the per-cycle live price (`entrySolPriceUsd`, floored at
     * config) when available; absent → falls back to `solPriceUsd` (config).
     */
    cycleSolPriceUsd?: number;
    entryStrategySpec: EntryStrategySpec;
    entryRangeHalfWidth?: number;
    /** Explicit asymmetric bin bounds (support-range lane); overrides symmetric resolution. */
    entryRangeBounds?: { readonly lowerBinId: number; readonly upperBinId: number } | undefined;
    entryDipOffsetBins?: number;
    entrySingleSidedSide?: EntrySingleSidedSide | undefined;
    reconcileRequestedPools?: Set<string>;
    memory?: MemoryApi;
    unpricedExitWarnedPools?: Set<string>;
    /** Fired once when a tracked position closes via the empty-reap path
     *  (zero withdrawn on-chain): the caller excludes the position's last
     *  mark from the daily drawdown baseline, only when the position
     *  predates the baseline seed instant. Absent → no correction. */
    onEmptyReap?: (input: {
      readonly markUsd: number;
      readonly positionTimestampMs: number;
      readonly positionId: string;
    }) => Effect.Effect<void, never>;
    autonomous?: AutonomousExecutionContext;
    candidateId?: string;
    /** G2 rotation-arm + yield-baseline wiring (market-runner lane). */
    rotationArmMs?: number;
    runnerMinFeeApr?: number;
    entryAprPct?: number;
    poolAprByAddress?: ReadonlyMap<string, { feeAprPct: number; tvlUsd: number }>;
    /** G4 economic harvest gate values (executors have no AppConfig). */
    harvestMinNetUsd?: number;
    harvestMaxCostPct?: number;
    harvestTxCostUsdEst?: number;
    /** Live close costs: exit-swap cost and per-claim tx cost. Absent → 0. */
    runnerSwapCostPct?: number;
    feeCaptureHarvestCostUsd?: number;
    /** Rug detection: arm `token_rug_block` on a catastrophic realized loss. */
    rugExitLossPct?: number;
    rugTokenBlockMs?: number;
    stablecoinMints?: ReadonlySet<string>;
  },
  decision: AgentDecision,
  pool: {
    activeBinId: number;
    binStep: number;
    tokenXSymbol: string;
    tokenYSymbol: string;
    tokenX?: string;
    tokenY?: string;
    /** Quote-token (token Y) USD price (#325); absent/null = unknown. */
    tokenYPriceUsd?: number | null | undefined;
    currentPrice: number;
  },
  signalTimestamp?: number,
  signalSnapshotId?: number,
): Effect.Effect<DecisionExecutionResult, never, never> {
  return Effect.gen(function* () {
    if (!deps.adapter.hasWallet()) {
      console.error("Live trading enabled but no wallet configured");
      return { executed: false, error: "Live trading enabled but no wallet configured" };
    }
    const pending = pendingMutationPosition(deps.trackedPositions, decision);
    if (pending !== undefined) {
      return {
        executed: false,
        skipped: true,
        error: `Position ${pending.positionId} has an EXIT awaiting chain verification`,
      };
    }
    if (decision.action === "ENTER" && decision.positionSizeUsd) {
      return yield* executeLiveEnterPipeline(
        deps,
        decision,
        pool,
        signalTimestamp,
        signalSnapshotId,
      );
    }
    if (decision.action === "ENTER") {
      return { executed: false, error: "ENTER decision missing position size" };
    }
    if (decision.action === "EXIT") {
      return yield* executeLiveExit(deps, decision, pool);
    }
    if (decision.action === "REBALANCE" && decision.rebalanceParams) {
      return yield* executeLiveRebalance(deps, decision, pool, decision.rebalanceParams);
    }
    return { executed: false, error: `No live execution path for action: ${decision.action}` };
  });
}

// ─── Main program ────────────────────────────────────────────────────────────

export const buildPositionSnapshots = (
  positions: Iterable<PositionRecord>,
): Array<PositionSnapshot> =>
  Array.from(positions).map((p) => ({
    poolAddress: p.poolAddress,
    positionId: p.positionId,
    tokenXSymbol: p.tokenXSymbol,
    tokenYSymbol: p.tokenYSymbol,
    depositedUsd: p.depositedUsd,
    currentValueUsd: p.currentValueUsd,
    activeBinId: p.activeBinId,
    lowerBinId: p.lowerBinId,
    upperBinId: p.upperBinId,
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    lastAction: (p.lastRebalanceAt > p.timestamp ? "REBALANCE" : "ENTER") as
      | "ENTER"
      | "EXIT"
      | "REBALANCE"
      | "HOLD",
    lastActionAt: p.lastRebalanceAt > p.timestamp ? p.lastRebalanceAt : p.timestamp,
    hoursHeld: (Date.now() - p.timestamp) / 3_600_000,
  }));

/**
 * One-time legacy raw-price → real-price backfill. `getPoolState` now reports
 * `pricePerToken` (real human price); legacy rows stored the raw geometric
 * `pricePerLamport` (SOL/USDC showed ~0.0758 instead of ~$76). Each pool's
 * stored prices are rescaled by its per-pool constant (pricePerToken / price)
 * exactly once. FAIL-CLOSED: every factor must resolve (one RPC failure fails
 * the program before the scan loop starts — the engine must never evaluate a
 * position with raw `entry_price_usd` against real `currentPrice`, which would
 * fabricate a ~1000x HODL/IL signal), then ONE transaction applies the rescale
 * + flag so a crash mid-apply rolls back and the next startup retries.
 */
const PRICE_SCALE_FACTOR_PREFIX = "price_scale_factor:";

function priceScaleFactorKey(poolAddress: string): string {
  return `${PRICE_SCALE_FACTOR_PREFIX}${poolAddress}`;
}

function runPriceScaleBackfill(db: DbApi, adapter: AdapterApi): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const applied = yield* db.getMetadata(PRICE_SCALE_MIGRATION_KEY);
    if (applied === "applied") return;

    const positions = yield* db.getAllPositions();
    const snapshotPools = yield* db.getSnapshotPools();
    const pools = collectBackfillPools(positions, snapshotPools);

    // Resolve each pool's scale factor, reusing the persistent per-pool cache so
    // a transient RPC failure on one pool never discards the factors already
    // resolved for the rest (progress survives restarts). The factor is a
    // per-pool constant (token decimals), so caching it is exact.
    const updates: Array<{ poolAddress: string; factor: number }> = [];
    for (const pool of pools) {
      updates.push({
        poolAddress: pool,
        factor: yield* resolveBackfillFactor(db, adapter, pool),
      });
    }

    const result = db.applyPriceScaleMigration
      ? yield* db.applyPriceScaleMigration(updates)
      : { positions: 0, snapshots: 0 };
    if (result.positions > 0 || result.snapshots > 0) {
      logger.warn("Price-scale backfill applied (legacy raw prices rescaled to real)", {
        pools: pools.size,
        positions: result.positions,
        snapshots: result.snapshots,
      });
    }
  });
}

/**
 * Reconcile paper-exited rows from a previous paper-trading run into live mode:
 * live-identity rows are kept (so the engine will not re-enter a pool whose
 * on-chain position is still open), paper-only rows are deleted.
 */
function cleanupLegacyPaperPositions(
  config: AppConfig,
  db: DbApi,
  trackedPositions: Map<string, PositionRecord>,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    if (config.paperTrading) return;
    const paperExited = yield* db
      .getPaperExitedPositions()
      .pipe(Effect.catch(() => Effect.succeed([])));
    if (paperExited.length > 0) {
      console.warn(
        `Found ${paperExited.length} paper-exited position(s) from a previous paper-trading run. ` +
          `If you entered these in live mode, the on-chain position is NOT closed by the paper exit — ` +
          `close it manually. The engine tracks these rows to prevent re-entering the same pool ` +
          `while the on-chain position is still open.`,
      );
      for (const pos of paperExited) {
        console.warn(`  Paper-exited: ${pos.poolAddress} (${pos.positionId})`);
        if (pos.positionPubKey) {
          trackedPositions.set(pos.positionId, pos);
        }
      }
      for (const pos of paperExited) {
        if (!pos.positionPubKey) {
          yield* persist(`deletePosition ${pos.positionId}`, db.deletePosition(pos.positionId));
        }
      }
    }

    for (const [positionId, pos] of trackedPositions) {
      if (!pos.positionPubKey) {
        const deleted = yield* db.deletePosition(positionId).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!deleted) continue;
        trackedPositions.delete(positionId);
      }
    }
  });
}

function loadPersistedCandidates(
  config: AppConfig,
  db: DbApi,
  walletAddress: string,
  candidates: Map<string, TokenCandidateRecord>,
  candidatePools: Set<string>,
  candidatePoolAddresses: Set<string>,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    if (config.autonomousTokenMode === "off") return;
    const persistedCandidates = yield* db
      .listTokenCandidates(walletAddress, config.agentInstanceId)
      .pipe(Effect.catch(() => Effect.succeed([])));
    for (const candidate of persistedCandidates) {
      setBoundedMap(candidates, candidate.id, candidate, MAX_CANDIDATE_CACHE_ENTRIES);
      addBoundedSet(candidatePools, candidate.poolAddress, MAX_CANDIDATE_CACHE_ENTRIES);
      addBoundedSet(candidatePoolAddresses, candidate.poolAddress, MAX_CANDIDATE_CACHE_ENTRIES);
    }
  });
}

/**
 * Opt-in one-shot discovery (ENABLE_POOL_DISCOVERY, non-market-scan mode):
 * top-3 screened candidates extend the watchlist. A discovery-transport error
 * falls back to watchlist-only mode; any other error propagates so the cycle
 * fails loudly instead of masking bugs as an empty discovery result.
 */
function loadDiscoveryPools(
  config: AppConfig,
  screener: ScreenerApi,
  poolsToScan: Array<string>,
): Effect.Effect<void, Error, never> {
  return Effect.gen(function* () {
    if (!shouldDiscoverPools(config) && config.enablePoolDiscovery) {
      logger.warn(
        "Live pool discovery is disabled; configure WATCHLIST_POOLS for approved pools.",
        {
          paperTrading: config.paperTrading,
        },
      );
    }
    if (!shouldDiscoverPools(config) || config.autonomousTokenMode !== "off") return;
    const screened = yield* screener.screenPools().pipe(
      Effect.catch((err) => {
        if (
          err instanceof DiscoverPoolsError ||
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          (err as { _tag?: string })?._tag === "DiscoverPoolsError"
        ) {
          console.warn(
            "Pool discovery failed; falling back to watchlist-only mode:",
            err instanceof Error ? err.message : String(err),
          );
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          return Effect.succeed([] as ReadonlyArray<ScreenedPool>);
        }
        // Non-discovery error: let it propagate so the cycle fails loudly
        // instead of silently masking bugs as an empty discovery result.
        return Effect.fail(err);
      }),
    );
    if (screened.length === 0) return;
    console.info(`Discovered ${screened.length} candidate pools`);
    for (const pool of screened.slice(0, 3)) {
      console.info(`  Candidate: ${pool.address} (fee/IL: ${pool.feeIlRatio.toFixed(2)})`);
      if (!poolsToScan.includes(pool.address)) {
        poolsToScan.push(pool.address);
      }
    }
  });
}

/** Cross-validated launch turnover cap: non-positive would wash-reject every
 *  pool (0 is not a disable sentinel here) — fall back to the default. */
function resolveLaunchMaxTurnover(configured: number | undefined): number {
  return configured != null && configured > 0 ? configured : 50;
}

function launchGateConfig(config: AppConfig, now: number): LaunchGateConfig {
  return {
    minTvlUsd: config.launchScanMinTvlUsd ?? 5_000,
    maxTvlUsd: config.launchScanMaxTvlUsd ?? 1_000_000,
    maxAgeHours: config.launchScanMaxAgeHours ?? 24,
    minVolume1hUsd: config.launchScanMinVolume1hUsd ?? 5_000,
    minBaseFeePct: config.launchScanMinBaseFeePct ?? 1,
    minBinStep: config.launchScanMinBinStep ?? 50,
    maxBinStep: config.launchScanMaxBinStep ?? 200,
    maxVolumeTurnover: resolveLaunchMaxTurnover(config.launchScanMaxTurnover),
    minHolders: 1000,
    stablecoinMints: config.stablecoinMints ?? new Set<string>(),
    now,
  };
}

/**
 * Launch Mode v2 wash forensics: per-pool evidence fetched during the radar
 * refresh (one Helius call per admitted pool) and consumed by the launch
 * ENTER gate. Stale evidence must not outlive its pool: a pool that left the
 * top-K, or a refresh whose fetch failed (null), drops its entry — otherwise
 * an old suspicious flag would gate ENTER forever. Fail-open: evidence for
 * pools beyond the fetch width stays undefined.
 */
function refreshWashEvidence(
  config: AppConfig,
  adapter: AdapterApi,
  ranked: ReadonlyArray<LaunchPoolRank>,
  washEvidenceByPool: Map<string, WashEvidence>,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    if (config.launchWashForensicsEnabled !== true) return;
    if (adapter.getPoolWashEvidence === undefined) return;
    washEvidenceByPool.clear();
    // Bound both the fetch WIDTH (top-30 by fee yield — the pools most
    // likely to reach ENTER; evidence for the rest fails open) and the
    // CONCURRENCY (5): 200 pools at unbounded concurrency would burst
    // the Helius rate tier and 429 everything to null.
    const topK = ranked.slice(0, Math.min(config.launchScanTopK ?? 30, 30));
    const evidences = yield* Effect.forEach(
      topK,
      (r) =>
        adapter.getPoolWashEvidence!(r.pool.address).pipe(Effect.catch(() => Effect.succeed(null))),
      { concurrency: 5 },
    );
    for (let i = 0; i < topK.length; i++) {
      const evidence = evidences[i];
      if (evidence !== null && evidence !== undefined) {
        setBoundedMap(washEvidenceByPool, topK[i]!.pool.address, evidence, MAX_TRACKED_POOL_STATE);
      }
    }
  });
}

interface PaperLedgerCapital {
  entryUsd: number;
  scaleInUsd: number;
  rebalanceCostUsd: number;
  hasEntry: boolean;
}

function finiteNonNegativeValue(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && finiteNonNegativeNumber(value) ? value : null;
}

function paperFreshScaleInUsd(
  metadata: PaperRebalanceMetadata | null,
  position: PositionRecord | undefined,
): number {
  const topUpUsd = finiteNonNegativeValue(metadata?.topUpUsd);
  return metadata?.scaleIn === true &&
    metadata.compounded !== true &&
    position?.launchRunner === true
    ? (topUpUsd ?? 0)
    : 0;
}

function applyPaperCapitalEvent(
  capital: PaperLedgerCapital,
  event: PaperPositionEvent,
  position: PositionRecord | undefined,
): void {
  if (event.event === "ENTER") {
    const entryUsd = finiteNonNegativeValue(event.valueUsd);
    if (entryUsd !== null) {
      capital.entryUsd += entryUsd;
      capital.hasEntry = true;
    }
    return;
  }
  if (event.event !== "REBALANCE" || event.metadata === null) return;
  const metadata = parsePaperRebalanceMetadata(event.metadata);
  if (metadata === null) return;
  const modeledCostUsd = finiteNonNegativeValue(metadata.modeledCostUsd);
  if (modeledCostUsd !== null) capital.rebalanceCostUsd += modeledCostUsd;
  capital.scaleInUsd += paperFreshScaleInUsd(metadata, position);
}

function replayPaperCapitalEvents(
  events: ReadonlyArray<PaperPositionEvent>,
  openPaperIds: ReadonlySet<string>,
  openPaperById: ReadonlyMap<string, PositionRecord>,
  capitalByPosition: Map<string, PaperLedgerCapital>,
): void {
  for (const event of events) {
    const positionId = event.positionId;
    if (positionId === null || !openPaperIds.has(positionId)) continue;
    const capital = capitalByPosition.get(positionId) ?? {
      entryUsd: 0,
      scaleInUsd: 0,
      rebalanceCostUsd: 0,
      hasEntry: false,
    };
    applyPaperCapitalEvent(capital, event, openPaperById.get(positionId));
    capitalByPosition.set(positionId, capital);
  }
}

function committedPaperCapitalUsd(
  position: PositionRecord,
  capital: PaperLedgerCapital | undefined,
): number {
  if (!Number.isFinite(position.depositedUsd)) return 0;
  const committedUsd =
    capital?.hasEntry === true ? capital.entryUsd + capital.scaleInUsd : position.depositedUsd;
  return Number.isFinite(committedUsd) ? committedUsd : position.depositedUsd;
}

function paperRebalanceCostForPosition(capital: PaperLedgerCapital | undefined): number {
  const costUsd = capital?.rebalanceCostUsd ?? 0;
  return finiteNonNegativeNumber(costUsd) ? costUsd : 0;
}

function loadPaperCashLedger(
  db: DbApi,
  seedUsd: number,
  allPositions: ReadonlyArray<PositionRecord>,
): Effect.Effect<number, never, never> {
  return Effect.gen(function* () {
    // AX-PERF: SQL SUM over closed paper rows (the JS reduce below only
    // needed the total, not every closed row).
    const closedPaperRealizedUsd = yield* db
      .getPaperClosedRealizedSum()
      .pipe(Effect.catch(() => Effect.succeed(0)));
    const openPaperPositions = allPositions.filter((pos) => pos.positionPubKey === null);
    const openPaperIds = new Set(openPaperPositions.map((pos) => pos.positionId));
    const openPaperById = new Map(openPaperPositions.map((pos) => [pos.positionId, pos]));
    const capitalByPosition = new Map<string, PaperLedgerCapital>();
    for (const poolAddress of new Set(openPaperPositions.map((pos) => pos.poolAddress))) {
      const events = yield* db
        .getPositionEvents(poolAddress)
        .pipe(Effect.catch(() => Effect.succeed([])));
      replayPaperCapitalEvents(events, openPaperIds, openPaperById, capitalByPosition);
    }
    const openPaperCapitalUsd = openPaperPositions.reduce(
      (sum, pos) => sum + committedPaperCapitalUsd(pos, capitalByPosition.get(pos.positionId)),
      0,
    );
    const openPaperRebalanceCostsUsd = openPaperPositions.reduce(
      (sum, pos) => sum + paperRebalanceCostForPosition(capitalByPosition.get(pos.positionId)),
      0,
    );
    return Math.max(
      seedUsd + closedPaperRealizedUsd - openPaperCapitalUsd - openPaperRebalanceCostsUsd,
      0,
    );
  });
}

function clearRebalanceRangeStatsCache(
  decision: AgentDecision,
  pos: PositionRecord | undefined,
  executed: boolean,
  executionError: string | undefined,
  cache: Map<string, PositionRangeStats>,
): void {
  if (decision.action !== "REBALANCE" || !executed || executionError !== undefined) return;
  if (pos !== undefined) cache.delete(pos.positionId);
  if (decision.positionId !== undefined) cache.delete(decision.positionId);
}

export const program = Effect.gen(function* () {
  const config = yield* ConfigService;
  // Micro-capital SOL-budget overrides (defaults preserve the constants).
  const microSol = resolveMicroSolConfig(config);
  const solMinEntryLamports = microSol.minEntryLamports;
  const solGasReserveLamports = microSol.gasReserveLamports;
  const solWrapBufferLamports = microSol.wrapBufferLamports;
  const entrySizeFloorUsd = microSol.entrySizeFloorUsd;
  // AX-X min ticket (0/absent = off): finalized sizes below this are skipped,
  // never raised. The static floor can be raised dynamically by a percentage
  // of current equity; the dust floor still wins. Effective floor also bounds
  // SOL-budget resizes below.
  const minEntrySizeUsdFor = (equityUsd: number): number =>
    effectiveMinEntrySizeUsd(
      entrySizeFloorUsd,
      dynamicMinEntrySizeUsd({
        equityUsd,
        minEntrySizeUsd: config.minEntrySizeUsd,
        minEntrySizePct: config.minEntrySizePct,
      }),
    );
  const maxEntrySizeUsdFor = (equityUsd: number): number =>
    dynamicMaxEntrySizeUsd({
      equityUsd,
      maxEntrySizeUsd: config.maxEntrySizeUsd,
      maxEntrySizePct: config.maxEntrySizePct,
    });
  const adapter = yield* AdapterService;
  const executionWalletAddress = adapter.getWalletAddress();
  const autonomousExecution: AutonomousExecutionContext | null = resolveAutonomousExecution(
    config,
    executionWalletAddress,
  );
  const strategy = yield* StrategyService;
  const memory = yield* MemoryService;
  const risk = yield* RiskService;
  const blacklist = yield* BlacklistService;
  const audit = yield* AuditService;
  const screener = yield* ScreenerService;
  const db = yield* DbService;
  const revenueConfigSvc = yield* RevenueConfigService;
  const agentState = yield* AgentStateService;
  const httpStatusServer = yield* HttpStatusServerService;
  const meteoraDatapi = yield* MeteoraDatapiService;
  const gecko = yield* GeckoTerminalService;
  // DexScreener is an optional resilience fallback (mirrors the optional
  // CopySignalService): layers that don't provide it (e.g. older test fixtures)
  // still scan normally — the service handle is only used when a pool actually
  // needs the dexscreener fallback and the layer provided it.
  const dexscreenerOption = yield* Effect.serviceOption(DexScreenerService);
  // Read-only Raydium market-data surface: optional like DexScreener so
  // existing test layers without it still run; when absent the opt-in
  // observability radar is a no-op. Never consumed by decision/risk code.
  const raydiumMarketOption = yield* Effect.serviceOption(RaydiumMarketService);
  // Read-only Orca Whirlpool market surface: optional like Raydium; consumed
  // ONLY by the opt-in paper-only Orca lane. Never decision/risk/execution.
  const orcaMarketOption = yield* Effect.serviceOption(OrcaMarketService);
  const alertSvc = yield* AlertService;
  const copySignalsOption = yield* Effect.serviceOption(CopySignalService);

  // Rescale legacy raw prices to real units exactly once BEFORE positions are
  // loaded into memory, so trackedPositions sees the same real prices the DB
  // now holds (idempotent, all-or-nothing; see runPriceScaleBackfill).
  yield* runPriceScaleBackfill(db, adapter);

  // Load persisted positions at startup (keyed by position identity — a pool
  // may hold several positions).
  const allPositions = yield* db.getAllPositions().pipe(Effect.catch(() => Effect.succeed([])));
  const trackedPositions = new Map<string, PositionRecord>();
  for (const pos of allPositions) {
    trackedPositions.set(pos.positionId, pos);
  }
  // Unknown closes stay exposed until an authoritative chain read resolves them.
  // They are excluded from getAllPositions, so restore them explicitly at startup.
  const pendingCloseIds = yield* db
    .getPendingCloseVerificationPositions()
    .pipe(Effect.catch(() => Effect.succeed([])));
  for (const positionId of pendingCloseIds) {
    const pos = yield* db.getPosition(positionId).pipe(Effect.catch(() => Effect.succeed(null)));
    if (pos !== null) trackedPositions.set(positionId, pos);
  }
  // Realized lifetime time-in-range counters (metadata-persisted); hydrated
  // lazily from the DB on each position's first trackPositionRange cycle.
  const positionRangeStatsCache = new Map<string, PositionRangeStats>();

  const coldStartInRangePrior = (): number => {
    const configured = config.expectedProfitColdStartInRangePct;
    return configured !== undefined && Number.isFinite(configured)
      ? configured
      : DEFAULT_COLD_START_IN_RANGE_PCT;
  };

  const resolveEmpiricalTimeInRangePct = (
    activeBinSeries: ReadonlyArray<number>,
    halfWidthBins: number,
  ): number =>
    estimateEmpiricalTimeInRange({
      activeBinSeries,
      halfWidthBins,
      coldStartPrior: coldStartInRangePrior(),
    }).timeInRangePct;

  const resolvePositionRealizedTimeInRangePct = (positionId: string): number | null => {
    const fraction = timeInRangeFractionFromStats(positionRangeStatsCache.get(positionId));
    return fraction === null ? null : fraction;
  };

  const entryFailureBackoff = new Map<string, EntryFailureBackoff>();
  // Stale-read guard (2026-12-14): last successful live position-value read
  // per position, in-memory only. `refreshPositionValue` records every live
  // chain read; evaluatePool derives the per-cycle stale set from it.
  // In-memory by design: a restart re-anchors on its first observed failure,
  // so a boot during an RPC outage gets the full grace instead of a mass
  // forced exit on positions whose pre-restart reads were healthy.
  const stalePositionReads = new StalePositionReadTracker();
  const staleReadThresholds: StalePositionReadThresholds = {
    staleMs: config.positionStaleReadMs ?? 300_000,
    staleExitMs: config.positionStaleExitMs ?? 1_800_000,
  };
  let activeSafetyPause =
    autonomousExecution === null
      ? null
      : yield* db
          .getSafetyPause(autonomousExecution.walletAddress, autonomousExecution.agentInstanceId)
          .pipe(Effect.catch(() => Effect.succeed(null)));
  let consecutiveCoreDataFailures = 0;
  let consecutiveExecutionFailures = 0;
  // Execution failures recorded in the CURRENT scan cycle (reset at cycle
  // start) — the recovery signal for the issue #182 execution_failures
  // pause auto-resolution: while the pause blocks ENTER/REBALANCE the
  // consecutive counter cannot decay on its own, so a quiet cycle is what
  // proves the spike passed.
  let executionFailuresThisCycle = 0;
  let coreDataFailuresThisCycle = 0;
  // Proposal ids already applied THIS cycle (in-slot tail or redeploy):
  // a retained-after-failure proposal must not re-apply to a second
  // decision (e.g. another position on the same pool) in the same cycle.
  let cycleAppliedProposalIds = new Set<string>();
  // Regime-gate verdict for the CURRENT cycle, recomputed at the top of
  // runScanCycle (module scope: the ENTER gate chain lives in a sibling
  // function). Advisory-only — see the runScanCycle block for semantics.
  let cycleHerdingBlock = false;
  const dailyBaselineScope = {
    walletAddress: resolveCandidateWallet(executionWalletAddress),
    agentInstanceId: config.agentInstanceId,
  };
  const dailyBaseline = yield* loadDailyEquityBaseline(db, dailyBaselineScope);
  const loadedSeedContributions = yield* loadDailyBaselineSeedContributions(db, dailyBaselineScope);
  let dailyBaselineDay = dailyBaseline.day;
  let dailyBaselineEquityUsd = dailyBaseline.equityUsd;
  // SOL-denominated twin baseline (docs/plan/2026-12-15-sol-denominated-
  // drawdown-and-pnl.md): null = unknown that day (no live SOL price or no
  // SOL realized sum at seed time); the SOL gate stays quiet while unknown
  // and the USD baseline/drawdown above are completely unaffected.
  let dailyBaselineEquitySol: number | null = baselineFigureOrNull(dailyBaseline.equitySol);
  let dailyBaselineSolPriceUsd: number | null = baselineFigureOrNull(dailyBaseline.solPriceUsd);
  let dailyDrawdownPctSol: number | null = null;
  // Live SOL price resolved once per cycle for SOL-equity conversion (null
  // = unknown this cycle). Only fetched when SOL telemetry or the SOL gate
  // is enabled; the config SOL_PRICE_USD fallback is never used here.
  let cycleSolPriceUsdForEquity: number | null = null;
  // True only when this cycle's liquid wallet value came from a successful
  // measurement (live chain read or paper cash ledger) whose SOL price was
  // captured in the same coherent observation. Unmeasured fallbacks never seed
  // or compute the SOL baseline/drawdown.
  let cycleWalletValuationMeasured = false;
  let dailyBaselineSeedContributions: DailyBaselineSeedContributions | null =
    loadedSeedContributions !== null && loadedSeedContributions.day === dailyBaseline.day
      ? loadedSeedContributions
      : null;
  let pendingDailyBaselineWrite: {
    readonly baseline: DailyEquityBaseline;
    readonly seedContributions?: DailyBaselineSeedContributions | undefined;
  } | null = null;
  let dailyDrawdownPct = 0;

  /** Retry the latest absolute baseline snapshot until metadata persistence succeeds. */
  function flushPendingDailyBaselineWrite(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const pending = pendingDailyBaselineWrite;
      if (pending === null) return;
      const persisted = yield* persistDailyEquityBaseline(
        db,
        dailyBaselineScope,
        pending.baseline,
        pending.seedContributions,
      );
      if (persisted && pendingDailyBaselineWrite === pending) {
        pendingDailyBaselineWrite = null;
      }
    });
  }

  /** Queue the current in-memory baseline as the absolute write to persist/retry. */
  function queueDailyBaselinePersist(
    seedContributions: DailyBaselineSeedContributions | null,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      pendingDailyBaselineWrite = {
        baseline: {
          day: dailyBaselineDay,
          equityUsd: dailyBaselineEquityUsd,
          equitySol: dailyBaselineEquitySol,
          solPriceUsd: dailyBaselineSolPriceUsd,
        },
        ...(seedContributions !== null ? { seedContributions } : undefined),
      };
      yield* flushPendingDailyBaselineWrite();
    });
  }

  /** Per-position marks included in the currently seeded baseline equity. */
  function buildDailySeedContributions(day: string): DailyBaselineSeedContributions {
    const contributions: Record<string, number> = {};
    for (const pos of trackedPositions.values()) {
      contributions[pos.positionId] =
        Number.isFinite(pos.currentValueUsd) && pos.currentValueUsd > 0 ? pos.currentValueUsd : 0;
    }
    return { day, contributions };
  }

  /**
   * SOL twin of the empty-reap baseline correction: the seeded USD
   * contribution converted at the seed-time SOL price is the position's SOL
   * baseline contribution. Returns the corrected SOL baseline, or null when
   * the SOL side is unknown / no correction applies.
   */
  function solBaselineAfterEmptyReapCorrection(input: {
    readonly seededContributionUsd: number | undefined;
    readonly reapDay: string;
    readonly positionTimestampMs: number;
  }): number | null {
    if (dailyBaselineEquitySol === null || input.seededContributionUsd === undefined) return null;
    const solContribution = usdToSol(input.seededContributionUsd, dailyBaselineSolPriceUsd);
    if (solContribution === null) return null;
    const correctedSol = applyEmptyReapBaselineCorrection({
      baselineDay: dailyBaselineDay,
      baselineEquityUsd: dailyBaselineEquitySol,
      reapDay: input.reapDay,
      reapMarkUsd: solContribution,
      isEmptyReap: true,
      positionTimestampMs: input.positionTimestampMs,
      seededContributionUsd: solContribution,
    });
    return correctedSol.adjusted ? correctedSol.equityUsd : null;
  }

  // Empty-reap baseline correction: subtract the position's SEED-TIME
  // contribution (persisted with the baseline) from today's baseline, once,
  // on the matching baseline day. The position's latest fallback mark can
  // change during the day, so subtracting it would over/under-correct the
  // baseline. Legacy baselines without a persisted contribution map fall back
  // to the previous mark + seed-instant timestamp guard. Metadata persistence
  // failures retain the absolute in-memory snapshot and retry later without
  // reapplying the subtraction.
  const correctDailyBaselineForEmptyReap = (input: {
    readonly markUsd: number;
    readonly positionTimestampMs: number;
    readonly positionId: string;
  }): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      const reapDayStart = new Date(Date.now()).setUTCHours(0, 0, 0, 0);
      const reapDay = new Date(reapDayStart).toISOString().slice(0, 10);
      if (reapDay !== dailyBaselineDay) return;
      const seedState =
        dailyBaselineSeedContributions !== null &&
        dailyBaselineSeedContributions.day === dailyBaselineDay
          ? dailyBaselineSeedContributions
          : null;
      if (seedState !== null) {
        if (!Object.prototype.hasOwnProperty.call(seedState.contributions, input.positionId)) {
          return;
        }
        const seededContributionUsd = seedState.contributions[input.positionId];
        const nextContributions = { ...seedState.contributions };
        delete nextContributions[input.positionId];
        dailyBaselineSeedContributions = { day: seedState.day, contributions: nextContributions };
        const corrected = applyEmptyReapBaselineCorrection({
          baselineDay: dailyBaselineDay,
          baselineEquityUsd: dailyBaselineEquityUsd,
          reapDay,
          reapMarkUsd: input.markUsd,
          isEmptyReap: true,
          positionTimestampMs: input.positionTimestampMs,
          seededContributionUsd,
        });
        if (corrected.adjusted) dailyBaselineEquityUsd = corrected.equityUsd;
        if (corrected.adjusted) {
          const nextSolBaseline = solBaselineAfterEmptyReapCorrection({
            seededContributionUsd,
            reapDay,
            positionTimestampMs: input.positionTimestampMs,
          });
          if (nextSolBaseline !== null) dailyBaselineEquitySol = nextSolBaseline;
        }
        yield* queueDailyBaselinePersist(dailyBaselineSeedContributions);
        return;
      }
      const corrected = applyEmptyReapBaselineCorrection({
        baselineDay: dailyBaselineDay,
        baselineEquityUsd: dailyBaselineEquityUsd,
        reapDay,
        reapMarkUsd: input.markUsd,
        isEmptyReap: true,
        positionTimestampMs: input.positionTimestampMs,
      });
      if (!corrected.adjusted) return;
      dailyBaselineEquityUsd = corrected.equityUsd;
      yield* queueDailyBaselinePersist(null);
    });

  let scanCount = 0;
  let lastWalletBalanceUsd = config.paperPortfolioUsd;
  // Latch for the once-per-distinct-state entry-cap config diagnostic.
  let lastEntryCapWarningKey: string | null = null;
  // Paper-cash ledger: the single paper equity source. Seeded from
  // config.paperPortfolioUsd, then debited per paper ENTER and credited per
  // paper EXIT settlement via the executor hooks below. Sizing,
  // idle-capital, allocation and drawdown read cash + open marks — never
  // seed + open marks (the old double-count inflated a 40% cap to 52%).
  let paperCashUsd = config.paperPortfolioUsd;
  if (config.paperTrading) {
    paperCashUsd = yield* loadPaperCashLedger(db, config.paperPortfolioUsd, allPositions);
  }
  // False until the first SUCCESSFUL live chain wallet read. The session-local
  // seed (config.paperPortfolioUsd, default $10,000) is fictional for live mode;
  // this flag keeps it from ever authorizing a live entry during an RPC outage
  // before any real balance is known.
  let walletEverReadSuccessfully = false;
  // Set when a post-transaction wallet re-read FAILS after a successful LIVE
  // ENTER: trackedPositions already holds the new position while the cycle-top
  // balance still includes the deployed capital, so the next pool would
  // double-count (wallet + position) and could authorize exposure above the
  // allocation cap. Blocks all further entries for the rest of the cycle;
  // reset at the top wallet read every cycle. EXIT-origin failures do NOT set
  // it (a stale balance under-counts → gates tighten → the safe direction).
  let liveEntriesBlockedRestOfCycle = false;
  // Issue #170: per-cycle native-SOL budget for SOL-funded (autonomous
  // canary/live) entries. Read once at cycle start; each live ENTER commits
  // its estimated SOL cost and is refreshed from chain after every live
  // ENTER/EXIT attempt. When unknown (read failed), the gate skips entries
  // fail-closed — never commit SOL the engine cannot confirm exists.
  let entrySolBudgetLamports = 0n;
  let entrySolBudgetKnown = false;
  // Live SOL price the estimate keys off (0 = unknown → budget unknown →
  // entries skipped fail-closed). Set together with the budget at cycle start.
  let entrySolPriceUsd = 0;
  // SOL-funded entries (autonomous canary/live) buy pool-token deficits with
  // SOL swaps; plain live entries are USDC-funded and only need SOL for gas,
  // which the top-up mechanism handles per entry. The batch reserve gate
  // applies only to the SOL-funded mode (the issue #170 drain scenario).
  const solFundedEntryMode = isSolFundedEntryMode(config.autonomousTokenMode);
  const recordExecutionOutcome = (executed: boolean): void => {
    consecutiveExecutionFailures = executed ? 0 : consecutiveExecutionFailures + 1;
    if (!executed) executionFailuresThisCycle++;
  };

  // Token-level breaker: a genuine live EXIT failure arms `token_block:<mint>`
  // and a catastrophic realized loss (rug/drain) arms `token_rug_block:<mint>`.
  // Every ENTER gate checks both legs against active blocks, so a broken exit
  // route or a drained token blocks new deployment into that TOKEN (any pool
  // holding it), not just into the pool that failed/rugged. Both keys store an
  // EXPIRY timestamp (now + window) so each block reason can carry its own
  // window (failure = tokenFailureBlockMs, rug = rugTokenBlockMs). Reads fail
  // open (null on error) — a broken read must never freeze entry; a set block
  // fails closed.
  const findBlockedToken = (pool: {
    readonly tokenX: string;
    readonly tokenY: string;
  }): Effect.Effect<{ mint: string; kind: "execution-failure" | "rug" } | null, never> =>
    Effect.gen(function* () {
      const now = Date.now();
      for (const mint of [pool.tokenX, pool.tokenY]) {
        const failureRaw = yield* db
          .getMetadata(`token_block:${mint}`)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (failureRaw !== null && now < Number(failureRaw)) {
          return { mint, kind: "execution-failure" };
        }
        const rugRaw = yield* db
          .getMetadata(`token_rug_block:${mint}`)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (rugRaw !== null && now < Number(rugRaw)) {
          return { mint, kind: "rug" };
        }
      }
      return null;
    });
  let lastSnapshotPruneAt = 0;
  // BR5: status-heartbeat throttle. The 46 B report body is trivial, but a
  // per-cycle POST at fast cadence pays full request/TLS overhead per cycle
  // (~1 MB/day at 60 s for registered installs; handshakes dominate). A
  // 15-min cadence keeps liveness semantics with ~99% fewer requests. The
  // shutdown report bypasses the throttle (separate call site).
  let lastHeartbeatAtMs = 0;
  const HEARTBEAT_MIN_INTERVAL_MS = 900_000;
  // AX-PERF: fallen-angel discovery previously fetched a fresh discovery
  // page EVERY cycle (1,440 fetches/day at 60 s cadence, each followed by
  // per-pool signal consults). A 30-min cadence matches the market
  // universe refresh; qualified candidates persist in the scan set
  // between refreshes. Page rotation uses its OWN ordinal advancing by 1
  // per refresh (review M3): reusing scanOrdinal would sample every ~30th
  // ordinal, aliasing forever to one page whenever pageCount divides the
  // stride. The throttle stamps only on a successful (non-empty) fetch,
  // so a discovery outage retries next cycle instead of burning 30 min.
  let lastFallenAngelRefreshAtMs = 0;
  let fallenAngelPageOrdinal = 0;
  const FALLEN_ANGEL_REFRESH_INTERVAL_MS = 30 * 60_000;
  // Lower bound (epoch ms) of the next per-cycle PnL audit window. Advances
  // after every completed audit so closes from cycles that never reach
  // finalizeScanCycle (empty scan set after the settlement phase) are still
  // audited by the next finalizing cycle instead of falling between windows.
  let lastPnlAuditAt = 0;
  // The first cycle's start, captured once: if that cycle (or several) return
  // early before any audit completes, the opening window must still begin
  // here — not at the first finalizing cycle's own start.
  let firstPnlAuditBoundary = 0;

  // F2: per-pool recent active-bin history (in-memory ring buffer; resets on restart)
  const binHistoryCap = Math.max(
    config.volatilityLookbackSnapshots,
    config.oorRecoveryLookbackCycles,
    2,
  );
  const binHistory = new Map<string, number[]>();
  const binHistoryLastPushAt = new Map<string, number>();
  // Latest bin step per pool (regime-gate needs it to convert bin deltas into
  // price-return space; refreshed alongside the bin history).
  const binStepByAddress = new Map<string, number>();
  // Issue #196 follow-up: route-probe results cache. The autonomous-candidate
  // refresh probes every non-SOL candidate mint in both directions (SOL→token
  // and token→SOL) with FIXED probe amounts — identical requests repeated
  // every cycle, up to ~80 quote calls per cycle (the dominant Jupiter
  // traffic term, ~70% of the self-inflicted keyless rate-limit pressure).
  // Successful probes are cached for one scan interval (min 10 min): route
  // availability is stable, and a miss only re-probes. Failures are NOT
  // cached — during a Jupiter 429 cooldown the gate fails them fast with
  // zero network, so a transient ban can never poison route availability.
  const routeProbeResults = new Map<string, { available: boolean; expiresAt: number }>();
  const routeProbeCacheTtlMs = Math.max(config.scanIntervalMs, 10 * 60_000);
  const readRouteProbeCache = (key: string): boolean | null => {
    const entry = routeProbeResults.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAt > Date.now()) return entry.available;
    routeProbeResults.delete(key);
    return null;
  };
  const pruneRouteProbeCache = (): void => {
    // Discovery keeps finding new mints; without a sweep, expired entries for
    // old mints would accumulate for the process lifetime.
    const now = Date.now();
    for (const [key, entry] of routeProbeResults) {
      if (entry.expiresAt <= now) routeProbeResults.delete(key);
    }
  };
  const writeRouteProbeCache = (key: string, available: boolean): void => {
    if (available) {
      setBoundedMap(
        routeProbeResults,
        key,
        { available, expiresAt: Date.now() + routeProbeCacheTtlMs },
        5000,
      );
    }
  };
  const pushBinHistory = (poolAddress: string, activeBinId: number): void => {
    const now = Date.now();
    const arr = binHistory.get(poolAddress) ?? [];
    // A long gap between successful pool-state reads (RPC 429 outage) must
    // not splice stale pre-outage bins into a fresh sigma window — reset the
    // ring so the next observation is a cold start instead of false volatility.
    const maxGapMs = Math.max(15 * 60_000, (config.scanIntervalMs ?? 600_000) * 3);
    const lastPushAt = binHistoryLastPushAt.get(poolAddress);
    if (lastPushAt !== undefined && now - lastPushAt > maxGapMs) arr.length = 0;
    arr.push(activeBinId);
    while (arr.length > binHistoryCap) arr.shift();
    setBoundedMap(binHistory, poolAddress, arr, MAX_TRACKED_POOL_STATE);
    setBoundedMap(binHistoryLastPushAt, poolAddress, now, MAX_TRACKED_POOL_STATE);
  };

  // F6: paper-trading day counter — persisted in metadata table so it
  // survives restarts. Increments when the day boundary rolls over.
  const PAPER_DAYS_KEY = "paperTradingDaysAccumulated";
  const PAPER_DAYS_LAST_KEY = "paperTradingLastDayIso";
  const todayIso = (): string => new Date().toISOString().slice(0, 10);

  const tickPaperDays = Effect.gen(function* () {
    if (!config.paperTrading) return 0;
    const lastDay = yield* db
      .getMetadata(PAPER_DAYS_LAST_KEY)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const today = todayIso();
    if (lastDay === today) return 0;
    const stored = yield* db
      .getMetadata(PAPER_DAYS_KEY)
      .pipe(Effect.catch(() => Effect.succeed("0")));
    const current = Number(stored) || 0;
    const next = current + 1;
    yield* db
      .setMetadataBatch([
        { key: PAPER_DAYS_KEY, value: String(next) },
        { key: PAPER_DAYS_LAST_KEY, value: today },
      ])
      .pipe(Effect.catch(() => Effect.void));
    if (next % 7 === 0) {
      console.info(`[paper-validation] ${next} paper days accumulated`);
    }
    return next;
  });

  const readPaperDays = Effect.gen(function* () {
    const stored = yield* db
      .getMetadata(PAPER_DAYS_KEY)
      .pipe(Effect.catch(() => Effect.succeed("0")));
    return Number(stored) || 0;
  });

  // ─── Threshold evolution state ────────────────────────────────────────
  const EVOLUTION_COUNT_KEY = "threshold_evolution_count";
  let evolvedThresholds: EvolvableThresholds = {
    minFeeIlRatio: config.minFeeIlRatio,
    volumeAuthThreshold: config.volumeAuthThreshold,
    minBinUtilization: config.minBinUtilization,
  };

  const loadEvolvedThresholds = Effect.gen(function* () {
    const stored = yield* db.getEvolvedThresholds().pipe(Effect.catch(() => Effect.succeed(null)));
    if (!stored) return;
    // Persisted thresholds are read verbatim, so a value written before the
    // evolution bands existed (live DB carried volumeAuth 1.01 / feeIl 5.21)
    // would wedge the gates forever: a volume-auth floor above the score's 1.0
    // ceiling is unsatisfiable. Repair it at startup and write the repair back.
    const bounded = clampEvolvedThresholds(stored);
    evolvedThresholds = bounded;
    if (
      bounded.minFeeIlRatio !== stored.minFeeIlRatio ||
      bounded.volumeAuthThreshold !== stored.volumeAuthThreshold ||
      bounded.minBinUtilization !== stored.minBinUtilization
    ) {
      yield* db.saveEvolvedThresholds(bounded).pipe(Effect.catch(() => Effect.void));
      console.warn("[threshold-evolution] Repaired out-of-band persisted thresholds", {
        stored,
        repaired: bounded,
      });
    }
  });

  yield* loadEvolvedThresholds;

  // ─── Per-lane evolved thresholds + signal weights (AX-I, AX-L) ─────────
  // Outcomes carry the producing lane (signal_snapshots.position_mode);
  // each lane evolves its own thresholds/weights so launch-runner outcomes
  // cannot tighten the normal lane's gates (and vice versa). Consumed at
  // position-known sites (thresholdsFor) and at ENTER/pre-filter sites via
  // the prospective lane (branch precedence classifier). The hard fee/IL
  // ENTER floor stays on the static config minimum by design.
  const LANE_IDS: ReadonlyArray<LaneId> = ["normal", "launch", "fallen-angel", "hot-window"];
  function laneIdOf(mode: string | null | undefined): LaneId {
    return laneIdOfMode(mode);
  }
  function prospectiveLaneFor(
    poolAddress: string,
    hotLaneOwnsPool: boolean,
    isLaunchPool: boolean,
  ): LaneId {
    return prospectiveLaneId({
      hotLaneOwnsPool,
      isFallenAngel: fallenAngelCandidatePools.has(poolAddress),
      isLaunch: isLaunchPool || launchScanPools.has(poolAddress),
    });
  }
  const laneThresholds: Record<LaneId, EvolvableThresholds> = {
    normal: evolvedThresholds,
    launch: evolvedThresholds,
    "fallen-angel": evolvedThresholds,
    "hot-window": evolvedThresholds,
  };
  function thresholdsFor(pos: PositionRecord): EvolvableThresholds {
    return laneThresholds[laneIdOf(pos.positionMode)];
  }
  interface LaneThresholdsRecord {
    readonly minFeeIlRatio?: unknown;
    readonly volumeAuthThreshold?: unknown;
    readonly minBinUtilization?: unknown;
  }
  function readFiniteLaneNumber<T>(value: T): number | null {
    if (Object.prototype.toString.call(value) !== "[object Number]") return null;
    // SAFETY: The preceding runtime branch establishes the asserted primitive type.
    const number = value as number;
    return Number.isFinite(number) ? number : null;
  }
  function parseLaneThresholdsJson(raw: string): EvolvableThresholds | null {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
      // SAFETY: The tag check above establishes a plain object; fields are re-validated below.
      const rec = parsed as LaneThresholdsRecord;
      const minFeeIlRatio = readFiniteLaneNumber(rec.minFeeIlRatio);
      const volumeAuthThreshold = readFiniteLaneNumber(rec.volumeAuthThreshold);
      const minBinUtilization = readFiniteLaneNumber(rec.minBinUtilization);
      if (minFeeIlRatio === null || volumeAuthThreshold === null || minBinUtilization === null) {
        return null;
      }
      return clampEvolvedThresholds({ minFeeIlRatio, volumeAuthThreshold, minBinUtilization });
    } catch {
      return null;
    }
  }

  const loadLaneThresholds = Effect.gen(function* () {
    for (const lane of LANE_IDS) {
      const raw = yield* db
        .getMetadata(`evolved_thresholds:${lane}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (raw === null) continue;
      const parsed = parseLaneThresholdsJson(raw);
      if (parsed !== null) laneThresholds[lane] = parsed;
    }
  });

  yield* loadLaneThresholds;

  /** Per-lane evolution pass over the same outcome window as the global one. */
  const evolveLaneThresholds = (outcomes: ReadonlyArray<LaneOutcomeRecord>) =>
    Effect.gen(function* () {
      for (const lane of LANE_IDS) {
        const laneOutcomes = outcomes.filter((o) => laneIdOf(o.positionMode) === lane);
        const laneResult = evolveThresholds(laneOutcomes, laneThresholds[lane], {
          maxChangePct: config.evolutionMaxChangePct,
          minOutcomes: config.evolutionInterval,
        });
        if (!laneResult.changed) continue;
        laneThresholds[lane] = laneResult.thresholds;
        yield* db
          .setMetadata(`evolved_thresholds:${lane}`, JSON.stringify(laneResult.thresholds))
          .pipe(Effect.catch(() => Effect.void));
        console.info("[threshold-evolution] Evolved lane thresholds", {
          lane,
          minFeeIlRatio: laneResult.thresholds.minFeeIlRatio.toFixed(3),
          volumeAuthThreshold: laneResult.thresholds.volumeAuthThreshold.toFixed(3),
          minBinUtilization: laneResult.thresholds.minBinUtilization.toFixed(3),
        });
      }
    });

  const tryEvolveThresholds = Effect.gen(function* () {
    const countStr = yield* db
      .getMetadata(EVOLUTION_COUNT_KEY)
      .pipe(Effect.catch(() => Effect.succeed("0")));
    const count = Number(countStr) || 0;

    if (count < config.evolutionInterval) return;

    const outcomes = yield* db
      .getClosedPositionOutcomes(1000)
      .pipe(Effect.catch(() => Effect.succeed([])));

    const result = evolveThresholds(outcomes, evolvedThresholds, {
      maxChangePct: config.evolutionMaxChangePct,
      minOutcomes: config.evolutionInterval,
    });

    if (result.changed) {
      evolvedThresholds = result.thresholds;
      yield* db.saveEvolvedThresholds(result.thresholds).pipe(Effect.catch(() => Effect.void));
      console.info("[threshold-evolution] Evolved thresholds", {
        minFeeIlRatio: result.thresholds.minFeeIlRatio.toFixed(3),
        volumeAuthThreshold: result.thresholds.volumeAuthThreshold.toFixed(3),
        minBinUtilization: result.thresholds.minBinUtilization.toFixed(3),
      });

      const newWeights = computeSignalWeights(outcomes, signalWeights, {
        windowDays: config.signalWeightWindowDays,
        minOutcomes: config.signalWeightMinOutcomes,
        boostFactor: config.signalWeightBoostFactor,
        decayFactor: config.signalWeightDecayFactor,
        weightFloor: config.signalWeightFloor,
        weightCeiling: config.signalWeightCeiling,
      });
      if (newWeights.updatedAt !== signalWeights.updatedAt) {
        signalWeights = newWeights;
        yield* db.saveSignalWeights(newWeights).pipe(Effect.catch(() => Effect.void));
        console.info("[signal-weights] Recomputed weights", {
          feeIlRatio: newWeights.feeIlRatio.toFixed(3),
          volumeAuthenticity: newWeights.volumeAuthenticity.toFixed(3),
          binUtilization: newWeights.binUtilization.toFixed(3),
          tvlUsd: newWeights.tvlUsd.toFixed(3),
          tvlVelocity: newWeights.tvlVelocity.toFixed(3),
        });
      }
    }
    yield* evolveLaneThresholds(outcomes);
    yield* evolveLaneSignalWeights(outcomes);
    yield* db.setMetadata(EVOLUTION_COUNT_KEY, "0").pipe(Effect.catch(() => Effect.void));
  });

  const incrementEvolutionCount = Effect.gen(function* () {
    const countStr = yield* db
      .getMetadata(EVOLUTION_COUNT_KEY)
      .pipe(Effect.catch(() => Effect.succeed("0")));
    const count = Number(countStr) || 0;
    yield* db
      .setMetadata(EVOLUTION_COUNT_KEY, String(count + 1))
      .pipe(Effect.catch(() => Effect.void));
  });

  // ─── Signal weights state ─────────────────────────────────────────────
  const DEFAULT_SIGNAL_WEIGHTS: SignalWeights = {
    feeIlRatio: 1.0,
    volumeAuthenticity: 1.0,
    binUtilization: 1.0,
    tvlUsd: 1.0,
    tvlVelocity: 1.0,
    updatedAt: Date.now(),
  };
  let signalWeights: SignalWeights = DEFAULT_SIGNAL_WEIGHTS;

  const loadSignalWeights = Effect.gen(function* () {
    const stored = yield* db.getSignalWeights().pipe(Effect.catch(() => Effect.succeed(null)));
    if (stored) {
      signalWeights = stored;
    }
  });

  yield* loadSignalWeights;

  // Per-lane signal weights (AX-L): seeded from the global row, evolved per
  // lane from lane outcomes, persisted as signal_weights:<lane>. Global
  // weights remain the fallback/seed and keep evolving as before.
  const laneSignalWeights: Record<LaneId, SignalWeights> = {
    normal: signalWeights,
    launch: signalWeights,
    "fallen-angel": signalWeights,
    "hot-window": signalWeights,
  };
  interface SignalWeightsRecord {
    readonly feeIlRatio?: unknown;
    readonly volumeAuthenticity?: unknown;
    readonly binUtilization?: unknown;
    readonly tvlUsd?: unknown;
    readonly tvlVelocity?: unknown;
    readonly updatedAt?: unknown;
  }
  function parseSignalWeightsJson(raw: string): SignalWeights | null {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
      // SAFETY: The tag check above establishes a plain object; fields are re-validated below.
      const rec = parsed as SignalWeightsRecord;
      const feeIlRatio = readFiniteLaneNumber(rec.feeIlRatio);
      const volumeAuthenticity = readFiniteLaneNumber(rec.volumeAuthenticity);
      const binUtilization = readFiniteLaneNumber(rec.binUtilization);
      const tvlUsd = readFiniteLaneNumber(rec.tvlUsd);
      const tvlVelocity = readFiniteLaneNumber(rec.tvlVelocity);
      const updatedAt = readFiniteLaneNumber(rec.updatedAt);
      if (
        feeIlRatio === null ||
        volumeAuthenticity === null ||
        binUtilization === null ||
        tvlUsd === null ||
        tvlVelocity === null ||
        updatedAt === null
      ) {
        return null;
      }
      return { feeIlRatio, volumeAuthenticity, binUtilization, tvlUsd, tvlVelocity, updatedAt };
    } catch {
      return null;
    }
  }
  const loadLaneSignalWeights = Effect.gen(function* () {
    for (const lane of LANE_IDS) {
      const raw = yield* db
        .getMetadata(`signal_weights:${lane}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (raw === null) continue;
      const parsed = parseSignalWeightsJson(raw);
      if (parsed !== null) laneSignalWeights[lane] = parsed;
    }
  });
  yield* loadLaneSignalWeights;

  const evolveLaneSignalWeights = (outcomes: ReadonlyArray<LaneOutcomeRecord>) =>
    Effect.gen(function* () {
      for (const lane of LANE_IDS) {
        const laneOutcomes = outcomes.filter((o) => laneIdOf(o.positionMode) === lane);
        const laneWeights = computeSignalWeights(laneOutcomes, laneSignalWeights[lane], {
          windowDays: config.signalWeightWindowDays,
          minOutcomes: config.signalWeightMinOutcomes,
          boostFactor: config.signalWeightBoostFactor,
          decayFactor: config.signalWeightDecayFactor,
          weightFloor: config.signalWeightFloor,
          weightCeiling: config.signalWeightCeiling,
        });
        if (laneWeights.updatedAt === laneSignalWeights[lane].updatedAt) continue;
        laneSignalWeights[lane] = laneWeights;
        yield* db
          .setMetadata(`signal_weights:${lane}`, JSON.stringify(laneWeights))
          .pipe(Effect.catch(() => Effect.void));
      }
    });

  yield* cleanupLegacyPaperPositions(config, db, trackedPositions);

  // ─── Pool discovery ────────────────────────────────────────────────────────

  let poolsToScan = [...config.watchlistPools];
  // Round-robin cursor into the positionless candidate tail (buildActiveScanSet
  // rotates that tail while keeping held pools first). Advanced by the number
  // of positionless pools actually evaluated each cycle so a cycle truncated
  // by SCAN_CYCLE_BUDGET_MS resumes at the first pool it skipped.
  let positionlessCandidateCursor = 0;
  const autonomousCandidateWallet = resolveCandidateWallet(executionWalletAddress);
  const autonomousCandidates = new Map<string, TokenCandidateRecord>();
  const autonomousCandidatePools = new Set<string>();
  // Fallen-angel candidates (Wave 19): pools that cleared the fallen-angel
  // gate (RugCheck security + GeckoTerminal drawdown/vol). Opt-in, inert when
  // FALLEN_ANGEL_ENABLED is off. `fallenAngelSignals` carries the per-pool
  // qualification so the ENTER gate can re-confirm without re-fetching.
  const fallenAngelCandidatePools = new Set<string>();
  const fallenAngelSignals = new Map<
    string,
    { readonly assetMint: string; readonly drawdownPct: number }
  >();
  const autonomousCandidatePoolAddresses = new Set<string>();

  /**
   * Persist `rejected` on this pool's candidate for a safety verdict that no
   * configuration can rehabilitate.
   *
   * `rejected` was unreachable from the engine: the only producer is a
   * `hard_safety_failure` scan verdict, and the discovery pass always builds
   * `{ kind: "safe" }`. A blacklisted pool's candidate therefore stayed
   * `eligible` in SQL and kept being counted every cycle.
   *
   * Only the third-party Data-API blacklist uses this, because `rejected` has
   * no outgoing edge: the operator-configurable gates (transfer-fee legs via
   * ALLOW_TRANSFER_FEE_TOKENS, the operator-maintained token/deployer
   * blacklist, freeze-authority adjudication) must stay re-evaluable instead.
   */
  function rejectCandidatesForPool(
    poolAddress: string,
    reason: string,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      for (const candidate of autonomousCandidates.values()) {
        if (candidate.poolAddress !== poolAddress || candidate.state === "rejected") continue;
        const rejectedCandidate = transitionCandidate(
          candidate,
          {
            kind: "scan",
            observedAt: Date.now(),
            health: { kind: "hard_safety_failure", reason },
          },
          {
            minHealthyScans: config.candidateMinHealthyScans,
            minObservationMs: config.candidateMinObservationMs,
          },
        );
        setBoundedMap(
          autonomousCandidates,
          rejectedCandidate.id,
          rejectedCandidate,
          MAX_CANDIDATE_CACHE_ENTRIES,
        );
        // catchCause, not catch: saveTokenCandidate wraps Effect.sync, so a
        // SQLite throw surfaces as a DEFECT and would kill the scheduler fiber.
        // The in-memory rejection stands regardless — the row is advisory.
        yield* db.saveTokenCandidate(rejectedCandidate).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() =>
              logger.warn("Rejected-candidate persistence failed", {
                candidate: rejectedCandidate.id,
                cause: String(cause),
              }),
            ),
          ),
        );
      }
    });
  }

  yield* loadPersistedCandidates(
    config,
    db,
    autonomousCandidateWallet,
    autonomousCandidates,
    autonomousCandidatePools,
    autonomousCandidatePoolAddresses,
  );

  yield* loadDiscoveryPools(config, screener, poolsToScan);

  const approvedPoolAddresses = [...poolsToScan];
  let unresolvedPoolAddresses = new Set<string>();
  // Pools whose atomic rebalance failed mid-execution — re-read on-chain
  // state at the next cycle's reconcile before deciding again.
  const reconcileRequestedPools = new Set<string>();
  // Pools already warned about an unpriced EXIT this session, so the warning
  // + memory entry fire once per pool instead of every cycle.
  const unpricedExitWarnedPools = new Set<string>();
  // Paper notional-fee accrual clock keyed by stable ledger identity so range
  // updates and rebalances keep the same elapsed-time baseline.
  const paperFeeAccrualAt = new Map<string, number>();
  // Paper auto-compound simulation state: accrued-not-yet-compounded fees and
  // the last simulated compound timestamp, keyed by ledger identity.
  const paperPendingCompoundFeesUsd = new Map<string, number>();
  const paperLastCompoundAt = new Map<string, number>();
  // Session-local one-time warning memory marks for unhedgeable paper mints.
  const hedgeShadowUnhedgeableNoted = new Set<string>();
  function pruneClosedPaperFeeAccruals(): void {
    for (const positionId of paperFeeAccrualAt.keys()) {
      if (!trackedPositions.has(positionId)) {
        paperFeeAccrualAt.delete(positionId);
        hedgeShadowUnhedgeableNoted.delete(positionId);
      }
    }
    for (const positionId of paperPendingCompoundFeesUsd.keys()) {
      if (!trackedPositions.has(positionId)) paperPendingCompoundFeesUsd.delete(positionId);
    }
    for (const positionId of paperLastCompoundAt.keys()) {
      if (!trackedPositions.has(positionId)) paperLastCompoundAt.delete(positionId);
    }
  }
  // Trailing-stop phantom-EXIT guard (#153): consecutive cycles the drawdown
  // has breached the stop. EXIT fires only after the breach persists for
  // TRAILING_STOP_CONFIRM_CYCLES cycles, so a single noisy snapshot read
  // (unstable tracked-peak / value) cannot trigger EXIT churn. Session-local.
  const trailingStopBreachCount = new Map<string, number>();
  // BR25a: one wallet-wide position-head getProgramAccounts fetch per scan
  // cycle, shared by every held pool's external-close reconcile.
  let cycleWalletPositionHeads: {
    readonly walletAddress: string;
    readonly rows: ReadonlyArray<{
      readonly poolAddress: string;
      readonly positionPubKey: string;
    }> | null;
  } | null = null;

  // ─── Market-scan state (universe-driven trading, no manual watchlist) ────
  // The ranked universe snapshot from the last gate refresh, the addresses of
  // the top-K pools actively scanned this cycle, and the last refresh time.
  // When MARKET_SCAN_ENABLED, the watchlist is an OPTIONAL overlay: the
  // active set is rebuilt each cycle from these + eligible candidates + held
  // positions (exits must never stall).
  let marketRankedPools: ReadonlyArray<MarketPoolRank> = [];
  // AX-PERF: address index over marketRankedPools, rebuilt at each refresh
  // assignment — runnerExemptMintSet previously linear-scanned per pool.
  let marketRankedByAddress = new Map<string, MarketPoolRank>();
  // BR28: address index over the launch radar's admitted rows (refreshed with
  // the radar) so token-risk prefetch can include launch-pool leg mints.
  let launchRankedByAddress = new Map<string, LaunchPoolRank>();
  // BR7/BR22: discovery-row stats cache shared by the market universe and
  // launch radar refreshes (positionless pools only — see resolvePoolStats).
  // Entries carry the refresh timestamp + source-specific staleness bound so
  // reuse is age-bounded and the runner ring can dedupe by print time.
  const discoveredStatsCache = new DiscoveredStatsCache();
  let lastMarketRefreshAt = 0;
  // Raw merged size of the last successful universe fetch: a later fetch
  // merging at <50% of it is a partial-page-failure incident (the adapter
  // isolates failed pages to []), not a market event — keep the last set.
  let lastUniverseFetchCount = 0;
  let truncatedUniverseFetches = 0;
  const marketScanPools = new Set<string>();
  // Per-cycle fee APR observations keyed by pool. Rotation uses the current
  // cycle's values; `measured` keeps modeled gecko/heuristic fees out.
  const poolFeeAprByAddress = new Map<
    string,
    { feeAprPct: number; tvlUsd: number; measured: boolean; scanCount: number }
  >();
  // Dispatch-deps builders shared by the in-slot tail and the idle-redeploy
  // pass: the executor wiring (entry APR, rotation arm, runner floor, harvest
  // values) must not drift between lanes. exactOptionalPropertyTypes-safe.
  const runnerDispatchDeps = (poolAddress: string) => {
    // Yield-regression baseline must be MEASURED: a modeled (gecko) entry
    // APR off the generic binStep model can overstate the true rate ~4x, so
    // the first datapi print would tautologically read <50% of baseline and
    // confidence-1 EXIT at maturity. Unmeasured → no baseline (gate inert).
    const observedApr = poolFeeAprByAddress.get(poolAddress);
    const entryAprPct = observedApr?.measured === true ? observedApr.feeAprPct : undefined;
    return {
      ...(entryAprPct !== undefined ? { entryAprPct } : undefined),
      poolAprByAddress: poolFeeAprByAddress,
      ...(config.marketScanRotationArmMs !== undefined
        ? { rotationArmMs: config.marketScanRotationArmMs }
        : undefined),
      ...(config.marketScanRunnerMinFeeApr !== undefined
        ? { runnerMinFeeApr: config.marketScanRunnerMinFeeApr }
        : undefined),
    };
  };
  const harvestDispatchDeps = () => ({
    ...(config.harvestMinNetUsd !== undefined
      ? { harvestMinNetUsd: config.harvestMinNetUsd }
      : undefined),
    ...(config.harvestMaxCostPct !== undefined
      ? { harvestMaxCostPct: config.harvestMaxCostPct }
      : undefined),
    ...(config.harvestTxCostUsdEst !== undefined
      ? { harvestTxCostUsdEst: config.harvestTxCostUsdEst }
      : undefined),
  });
  // Live close costs (liveCloseCostsUsd): the exit-swap cost and the per-claim
  // tx cost the live ledger previously never debited. Spread into every
  // executeLive dispatch so paper and live price a close the same way.
  const liveCostDispatchDeps = () => ({
    ...(config.runnerSwapCostPct !== undefined
      ? { runnerSwapCostPct: config.runnerSwapCostPct }
      : undefined),
    ...(config.feeCaptureHarvestCostUsd !== undefined
      ? { feeCaptureHarvestCostUsd: config.feeCaptureHarvestCostUsd }
      : undefined),
    // AX-R: cycle SOL price for the ENTER stamp / EXIT conversion (absent →
    // executors fall back to config.solPriceUsd).
    ...(entrySolPriceUsd > 0 ? { cycleSolPriceUsd: entrySolPriceUsd } : undefined),
  });
  const rugDispatchDeps = () => ({
    ...(config.rugExitLossPct !== undefined
      ? { rugExitLossPct: config.rugExitLossPct }
      : undefined),
    ...(config.rugTokenBlockMs !== undefined
      ? { rugTokenBlockMs: config.rugTokenBlockMs }
      : undefined),
    ...(config.stablecoinMints !== undefined
      ? { stablecoinMints: config.stablecoinMints }
      : undefined),
  });

  // ─── Launch-mode execution state (Launch Mode v2) ────────────────────────
  // The launch radar's admitted pool set, populated by refreshLaunchScan ONLY
  // when both launchScanEnabled AND launchExecutionEnabled are on (the default
  // path never fills it, so the scan loop and ENTER gates below stay
  // behavior-identical).
  // Paper close-time cost wiring (paperCloseCostsUsd): the same cost knobs the
  // expected-profit ENTER gate assumes, so the ledger and the gate agree.
  const paperCostDispatchDeps = () => {
    const hedgeShadow = shadowHedgeExecConfigFromConfig(config);
    return {
      // Shared selected paper close-cost wiring (same helper feeds TA projection).
      ...paperCloseCostDepsFromConfig(config),
      ...(solBidResearchActive(config.solBidResearchEnabled, config.paperTrading)
        ? { solBidResearch: true }
        : undefined),
      ...(hedgeShadow !== undefined ? { hedgeShadow } : undefined),
      rebalanceCostUsd:
        config.rebalanceGasCostSol * effectiveSolPriceUsd(entrySolPriceUsd, config.solPriceUsd),
      debitPaperCash: (sizeUsd: number): void => {
        if (finiteNonNegativeNumber(sizeUsd)) paperCashUsd -= sizeUsd;
      },
      creditPaperCash: (netCreditUsd: number): void => {
        if (Number.isFinite(netCreditUsd)) paperCashUsd += netCreditUsd;
      },
    };
  };
  // blacklist/freeze/token-risk, metrics, pre-filter, risk tail — plus the
  // launch-specific ENTER criteria.
  const launchScanPools = new Set<string>();
  // Wash forensics: per-pool evidence fetched during the radar refresh
  // (one Helius call per admitted pool) and consumed by the launch ENTER
  // gate. Stale-by-one-refresh is fine — the evidence is a trend signal.
  const washEvidenceByPool = new Map<string, WashEvidence>();
  // In-memory per-position peak 1h fees (USD) for the volume-decay exit.
  // Session-local by design: a restart resets it and the time-box exit
  // backstops the gap (contract: no persistence for the peak tracker).
  const launchPeakFees1h = new Map<string, number>();

  // Runner-classification admission scope: pools admitted to the scan set via
  // ANY managed path (watchlist / market top-K / autonomous candidates /
  // launch radar) — the same set the ENTER unmanaged-pool guard accepts.
  // Bare marketScanPools membership evaluated equally-hot watchlist pools on
  // the normal lane, where [ta-gate] blocked them forever (field: PUNCH/SOL
  // measured APR ~8600%, [ta-gate] 161x, 0 executed).
  // AX-PERF: built once per rebuildPoolsToScan (all four source sets are
  // mutated only by the cycle-start refreshes that precede the rebuild),
  // instead of a fresh 4-set spread per pool evaluation.
  let runnerAdmittedPoolsCache: ReadonlySet<string> = new Set(approvedPoolAddresses);
  const runnerAdmittedPoolSet = (): ReadonlySet<string> => runnerAdmittedPoolsCache;

  // Rebuild the active scan set via the pure buildActiveScanSet helper
  // (engine/scan-set.ts): the approved (watchlist) snapshot, the market-scan
  // top-K, eligible autonomous candidates, fallen-angel candidates and launch
  // pools — plus every held pool. Held pools must survive every rebuild: a
  // pool that drops out of the market top-K while a position is still open
  // needs its protective exits (timebox/max-age/fee-il) evaluated until it
  // actually closes. Previously only refreshPoolsToScan (reconcile path)
  // added held pools and runScanCycle's rebuild wiped them, so survivors
  // were never re-scanned. Several positions can share a pool, so the held
  // set dedupes on the address.
  const rebuildPoolsToScan = (): void => {
    const heldPools = new Set<string>();
    for (const pos of trackedPositions.values()) heldPools.add(pos.poolAddress);
    poolsToScan = buildActiveScanSet({
      approvedPoolAddresses,
      marketScanPools,
      autonomousCandidatePools,
      fallenAngelCandidatePools,
      launchScanPools,
      heldPoolAddresses: heldPools,
      candidateRotationOffset: positionlessCandidateCursor,
    });
    runnerAdmittedPoolsCache = new Set([
      ...approvedPoolAddresses,
      ...marketScanPools,
      ...autonomousCandidatePools,
      ...launchScanPools,
    ]);
  };
  const refreshPoolsToScan = (reconcileResult: PositionReconcileResult) => {
    unresolvedPoolAddresses = new Set(reconcileResult.unresolvedPoolAddresses);
    rebuildPoolsToScan();
  };
  const refreshAutonomousCandidates = (scanOrdinal: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (config.autonomousTokenMode === "off") return;
      // Market-scan mode replaces the rotating single-page discovery with the
      // ranked universe snapshot (refreshed on MARKET_SCAN_REFRESH_INTERVAL_MS),
      // so candidates always mirror the freshest gate — no manual whitelist.
      const screened: ReadonlyArray<ScreenedPool> =
        config.marketScanEnabled === true && marketRankedPools.length > 0
          ? marketRankedPools.slice(0, config.candidateScanLimit).map((rank) => ({
              address: rank.pool.address,
              tvlUsd: rank.pool.tvlUsd,
              volume24hUsd: rank.pool.volume24hUsd,
              fees24hUsd: rank.pool.fees24hUsd,
              apr: rank.pool.apr,
              // Same convention as the screener: annualized fee/TVL.
              feeIlRatio: rank.feeAprPct / 100,
              volumeAuth: 1,
              binUtilization: 0,
              tokenX: rank.pool.tokenX,
              tokenY: rank.pool.tokenY,
              ...(rank.pool.createdAtMs === undefined
                ? undefined
                : { createdAtMs: rank.pool.createdAtMs }),
            }))
          : yield* screener.screenPools(scanOrdinal).pipe(
              Effect.catch((error) => {
                logger.warn("Autonomous candidate discovery failed", {
                  error: String(error),
                });
                // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                return Effect.succeed([] as ReadonlyArray<ScreenedPool>);
              }),
            );
      const now = Date.now();
      /**
       * The one state advance a candidate is owed this cycle, or null.
       *
       * `cooling_down` returns to discovery once its cooldown lapsed. `entered`
       * returns to discovery when its pool holds NO tracked position — the
       * close may have happened through reconcile, an empty reap or a paper
       * exit, none of which pass through the EXIT tail that used to be the only
       * `cooldown_started` writer. Without this branch a candidate is "entered"
       * forever and its token is never re-admitted for the life of the row.
       */
      function candidateSettlementEvent(
        candidate: TokenCandidateRecord,
        poolsWithPositions: ReadonlySet<string>,
        observedAt: number,
      ): Parameters<typeof transitionCandidate>[1] | null {
        if (candidate.state === "cooling_down" && candidate.cooldownUntil !== null) {
          return { kind: "cooldown_elapsed", occurredAt: observedAt };
        }
        if (candidate.state === "entered" && !poolsWithPositions.has(candidate.poolAddress)) {
          // Same re-entry window the decision tail arms on a normal exit, so an
          // externally-closed position cannot re-qualify immediately.
          return {
            kind: "entry_closed",
            occurredAt: observedAt,
            cooldownUntil: observedAt + (config.minReentryCooldownMs ?? 0),
          };
        }
        return null;
      }

      function settleCandidateStates(observedAt: number): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const poolsWithPositions = new Set<string>();
          for (const pos of trackedPositions.values()) poolsWithPositions.add(pos.poolAddress);
          for (const candidate of autonomousCandidates.values()) {
            const event = candidateSettlementEvent(candidate, poolsWithPositions, observedAt);
            if (event === null) continue;
            const advancedCandidate = transitionCandidate(candidate, event, {
              minHealthyScans: config.candidateMinHealthyScans,
              minObservationMs: config.candidateMinObservationMs,
            });
            if (advancedCandidate === candidate) continue;
            setBoundedMap(
              autonomousCandidates,
              advancedCandidate.id,
              advancedCandidate,
              MAX_CANDIDATE_CACHE_ENTRIES,
            );
            yield* db.saveTokenCandidate(advancedCandidate).pipe(Effect.catch(() => Effect.void));
          }
        });
      }

      yield* settleCandidateStates(now);
      const candidatePools = screened
        .filter(
          (pool) =>
            config.candidateMinPoolAgeMs <= 0 ||
            (pool.createdAtMs !== undefined &&
              now - pool.createdAtMs >= config.candidateMinPoolAgeMs),
        )
        .slice(0, config.candidateScanLimit);
      const mints = [...new Set(candidatePools.flatMap((pool) => [pool.tokenX, pool.tokenY]))];
      const priceEvidence =
        adapter.getTokenPriceEvidence === undefined
          ? []
          : yield* adapter
              .getTokenPriceEvidence(mints)
              .pipe(Effect.catch(() => Effect.succeed([])));
      function fetchSolPriceUsd(): Effect.Effect<number, never> {
        return Effect.gen(function* () {
          const prices = yield* adapter
            .getTokenPrices([SOL_MINT], { useFallback: false })
            .pipe(Effect.catch(() => Effect.succeed<Record<string, number>>({})));
          return prices[SOL_MINT] ?? 0;
        });
      }

      function fetchProbeDecimals(nonSolMints: ReadonlyArray<string>) {
        return Effect.gen(function* () {
          const decimalsByMint = new Map<string, number>();
          for (const mint of nonSolMints) {
            const decimals = yield* adapter
              .getTokenDecimals(mint)
              .pipe(Effect.catch(() => Effect.succeed(null)));
            if (decimals !== null) decimalsByMint.set(mint, decimals);
          }
          return decimalsByMint;
        });
      }

      let routeAvailableMints = new Set<string>();
      if (adapter.quoteSwap !== undefined) {
        const quoteSwap = adapter.quoteSwap;
        const nonSolMints = mints.filter((mint) => mint !== SOL_MINT);
        const solPrice = yield* fetchSolPriceUsd();
        const tokenPrices = new Map(
          priceEvidence.map((evidence) => [evidence.mint, evidence.priceUsd]),
        );
        const decimalsByMint = yield* fetchProbeDecimals(nonSolMints);
        // Sweep expired route-probe cache entries once per refresh: discovery
        // keeps finding new mints, so without pruning expired keys would
        // accumulate for the process lifetime.
        pruneRouteProbeCache();
        const routeProbes = nonSolMints.map((mint) => {
          const tokenPrice = tokenPrices.get(mint) ?? 0;
          const decimals = decimalsByMint.get(mint);
          const solAtomic = routeProbeAmountAtomic(solPrice, 9);
          const tokenAtomic =
            decimals === undefined ? 0n : routeProbeAmountAtomic(tokenPrice, decimals);
          if (solAtomic === 0n || tokenAtomic === 0n) return Effect.succeed(false);
          const probeRoute = (
            direction: "sol-to-token" | "token-to-sol",
            quote: Effect.Effect<unknown, Error>,
          ): Effect.Effect<boolean, never> => {
            const key = `${direction}:${mint}`;
            const cached = readRouteProbeCache(key);
            if (cached !== null) return Effect.succeed(cached);
            // catchCause, not catch: a defect (e.g. a sync throw from a
            // malformed mint in the quote path) must degrade to "route
            // unavailable" for this probe, never fail the whole refresh.
            return quote.pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
              Effect.tap((available) => Effect.sync(() => writeRouteProbeCache(key, available))),
            );
          };
          return Effect.all(
            [
              probeRoute(
                "sol-to-token",
                quoteSwap({
                  inputMint: SOL_MINT,
                  outputMint: mint,
                  amountAtomic: solAtomic,
                  slippageBps: config.maxSwapSlippageBps,
                }),
              ),
              probeRoute(
                "token-to-sol",
                quoteSwap({
                  inputMint: mint,
                  outputMint: SOL_MINT,
                  amountAtomic: tokenAtomic,
                  slippageBps: config.maxSwapSlippageBps,
                }),
              ),
            ],
            { concurrency: 4 },
          ).pipe(Effect.map(([solToToken, tokenToSol]) => solToToken && tokenToSol));
        });
        const routeAvailableResults = yield* Effect.all(routeProbes, { concurrency: 4 });
        routeAvailableMints = collectRoutableMints(nonSolMints, routeAvailableResults);
      }
      const advanced = advanceScreenedCandidates({
        walletAddress: autonomousCandidateWallet,
        agentInstanceId: config.agentInstanceId,
        screenedPools: candidatePools,
        existingCandidates: Array.from(autonomousCandidates.values()),
        priceEvidence,
        routeAvailableMints,
        now: Date.now(),
        policy: {
          minHealthyScans: config.candidateMinHealthyScans,
          minObservationMs: config.candidateMinObservationMs,
        },
        maxMarketDataAgeMs: config.maxMarketDataAgeMs,
      });
      for (const candidate of advanced.updatedCandidates) {
        addBoundedSet(
          autonomousCandidatePoolAddresses,
          candidate.poolAddress,
          MAX_CANDIDATE_CACHE_ENTRIES,
        );
        yield* db.saveTokenCandidate(candidate).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              setBoundedMap(
                autonomousCandidates,
                candidate.id,
                candidate,
                MAX_CANDIDATE_CACHE_ENTRIES,
              );
            }),
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              logger.warn("Autonomous candidate persistence failed", {
                candidate: candidate.id,
                error: String(error),
              });
            }),
          ),
        );
      }
      autonomousCandidatePools.clear();
      for (const poolAddress of advanced.eligiblePoolAddresses) {
        autonomousCandidatePools.add(poolAddress);
        if (!poolsToScan.includes(poolAddress)) poolsToScan.push(poolAddress);
      }
    });

  // Fallen-angel discovery refresh (Wave 19). Opt-in via FALLEN_ANGEL_ENABLED.
  // Re-runs the gate each cycle over a fresh discovery page (any TVL above
  // fallenAngelMinTvlUsd) and feeds qualified pools into poolsToScan. RugCheck
  // reports use a bounded TTL cache; the gecko OHLCV fetch is shared with the
  // main stats path and bounded by the discovery page size.
  const refreshFallenAngelCandidates = (_scanOrdinal: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (config.fallenAngelEnabled !== true || !shouldDiscoverPools(config)) return;
      const refreshNow = Date.now();
      if (refreshNow - lastFallenAngelRefreshAtMs < FALLEN_ANGEL_REFRESH_INTERVAL_MS) return;
      // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
      const discovered = yield* (
        adapter
          .discoverPools(fallenAngelPageOrdinal)
          // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<DiscoveredPool>)))
      );
      if (discovered.length === 0) return;
      lastFallenAngelRefreshAtMs = refreshNow;
      fallenAngelPageOrdinal++;

      const fetchSignals = async (pool: {
        readonly address: string;
        readonly tokenX: string;
        readonly tokenY: string;
      }) => {
        // Single-sourced asset-leg resolution (same helper the gate uses), so
        // the RugCheck report is fetched for the exact mint the gate evaluates.
        const assetMint = identifyAssetMint(
          pool.tokenX,
          pool.tokenY,
          config.stablecoinMints,
          SOL_MINT,
        );
        const ohlcv: GeckoOhlcvSignals | null = await getGeckoPoolOhlcv(pool.address);
        let rugcheck: RugCheckReport | null = null;
        if (assetMint) {
          rugcheck = await getCachedRugCheckReport(assetMint);
        }
        return { ohlcv, rugcheck };
      };

      const result = yield* Effect.promise(() =>
        evaluateFallenAngelDiscovery(
          discovered.filter(
            (p) => Number.isFinite(p.tvlUsd) && p.tvlUsd >= (config.fallenAngelMinTvlUsd ?? 0),
          ),
          {
            minTvlUsd: config.fallenAngelMinTvlUsd ?? 0,
            minDrawdownPct: config.fallenAngelMinDrawdownPct ?? 0.6,
            maxDrawdownPct: config.fallenAngelMaxDrawdownPct ?? 0.95,
            volBaselineMin: config.fallenAngelVolBaselineMin ?? 0.02,
            volBaselineMax: config.fallenAngelVolBaselineMax ?? 0.35,
            maxRugcheckScore: config.fallenAngelMaxRugcheckScore ?? 60,
            minHolders: config.fallenAngelMinHolders ?? 300,
            maxTop10HolderPct: config.fallenAngelMaxTop10HolderPct ?? 0.5,
          },
          config.stablecoinMints,
          SOL_MINT,
          fetchSignals,
        ),
      );

      fallenAngelCandidatePools.clear();
      fallenAngelSignals.clear();
      for (const qualified of result.qualified) {
        fallenAngelCandidatePools.add(qualified.poolAddress);
        setBoundedMap(
          fallenAngelSignals,
          qualified.poolAddress,
          {
            assetMint: qualified.assetMint,
            drawdownPct: qualified.drawdownPct,
          },
          MAX_CANDIDATE_POOL_ENTRIES,
        );
        if (!poolsToScan.includes(qualified.poolAddress)) {
          poolsToScan.push(qualified.poolAddress);
        }
      }
      if (result.qualified.length > 0) {
        logger.info(`Fallen-angel discovery: ${result.qualified.length} qualified pool(s)`, {
          pools: result.qualified.map((q) => q.poolAddress),
        });
      }
      for (const rejected of result.rejected.slice(0, 5)) {
        logger.debug("Fallen-angel candidate rejected", {
          pool: rejected.poolAddress,
          reasons: rejected.reasons,
        });
      }
    });

  const initialReconcileResult = yield* reconcilePositions(
    adapter,
    db,
    memory,
    trackedPositions,
    [...new Set([...approvedPoolAddresses, ...marketScanPools, ...autonomousCandidatePools])],
    config.reconcileAdoptExternalPositions !== false,
    // Paper books never adopt chain positions (even scan-set pools): a paper
    // profile that happens to carry a wallet key would otherwise book the
    // live wallet's positions as $0-basis shadow rows (2026-12-12).
    config.paperTrading === true,
  );
  refreshPoolsToScan(initialReconcileResult);

  // Seed the agent state snapshot with current positions before exposing the
  // Seed the HTTP read snapshot so held pools are visible immediately after
  // startup (not just after the first scan cycle).
  yield* agentState
    .updateSnapshot({ positions: buildPositionSnapshots(trackedPositions.values()) })
    .pipe(Effect.catch(() => Effect.void));

  // Seed the resolved policy BEFORE exposing the HTTP API so /agent-policy
  // never reports initialSnapshot defaults on a non-default config.
  yield* agentState
    .setAgentPolicy(initialAgentPolicyFromConfig(config))
    .pipe(Effect.catch(() => Effect.void));

  // Start the read-only HTTP status server (proposals go through the
  // DB queue via `prism propose|approve` / `prism mcp`, not HTTP).
  yield* httpStatusServer.start().pipe(Effect.catch(() => Effect.void));

  // ─── Agent state snapshot ──────────────────────────────────────────────────

  const refreshAgentState = (): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      const snapshot = yield* agentState
        .getSnapshot()
        .pipe(Effect.catch(() => Effect.succeed(initialSnapshot)));
      const positions = buildPositionSnapshots(trackedPositions.values());
      const positionsValueUsd = positions.reduce((sum, p) => sum + p.currentValueUsd, 0);
      const unrealizedPnlUsd = positions.reduce(
        (sum, p) => sum + (p.currentValueUsd - p.depositedUsd),
        0,
      );
      const recentDecisions = yield* audit
        .getRecentDecisions(20)
        .pipe(Effect.catch(() => Effect.succeed([])));

      const now = Date.now();
      // Mirror the DB proposal queue into the HTTP snapshot (prune first so
      // expired pending rows disappear from /agent-policy).
      yield* db
        .pruneProposals(now, config.agentProposalStaleMs)
        .pipe(Effect.catch(() => Effect.void));
      // SAFETY: the catch fallback is an empty list satisfying ReadonlyArray<AgentProposal>.
      const queuedProposals = yield* db
        .listProposals({ statuses: ["pending", "approved"] })
        .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<AgentProposal>)));
      const lastProposalAt =
        queuedProposals.length > 0
          ? Math.max(...queuedProposals.map((p) => p.proposedAt))
          : snapshot.agentPolicy.lastProposalAt;

      const reportedWalletBalanceUsd = config.paperTrading
        ? Math.max(paperCashUsd, 0)
        : lastWalletBalanceUsd;

      yield* agentState.updateSnapshot({
        scanCount,
        lastCycleAt: now,
        portfolio: {
          totalValueUsd: reportedWalletBalanceUsd + positionsValueUsd,
          unrealizedPnlUsd,
          realizedPnlUsd: 0,
          openPositions: trackedPositions.size,
          maxPositions: config.maxOpenPositions,
          walletBalanceUsd: reportedWalletBalanceUsd,
        },
        positions,
        recentDecisions: recentDecisions.map((d) => ({
          timestamp: d.timestamp,
          cycleId: d.cycleId,
          poolAddress: d.poolAddress,
          action: d.action,
          confidence: d.confidence,
          reasoning: d.reasoning,
          executed: d.executed,
        })),
        pendingProposals: queuedProposals,
        agentPolicy: {
          ...initialAgentPolicyFromConfig(config),
          proposalsQueued: queuedProposals.length,
          lastProposalAt,
        },
      });
    });

  // ─── Idle-capital auto-redeploy pass (opt-in) ─────────────────────────────

  /**
   * Deploy idle wallet capital into the cycle's best qualified entry
   * candidate at a wider (still fully capped) size. Candidates passed their
   * in-pool ENTER gates this cycle; this pass re-runs
   * evaluatePerPoolAllocation and the risk tail VERBATIM before execution —
   * caps can reject or shrink, the pass never bypasses a gate, and never
   * re-runs pool screening (cooldown, wallet-read, paper-validation and
   * token-risk stand as decided in-pool). At most one redeploy ENTER per
   * cycle. Failures degrade to an audited skip.
   */
  /** Shared per-candidate context for the idle-redeploy walk. */
  interface RedeployCandidateContext {
    readonly candidate: IdleRedeployCandidate;
    readonly cycleId: string;
    readonly executedExitPools: ReadonlySet<string>;
    readonly idleCapitalUsd: number;
    readonly portfolioValueUsd: number;
    readonly openPositions: ReadonlyArray<Position>;
    readonly recentPnlUsd: number;
    readonly rollingRealizedPnlHalted: boolean;
  }

  /** Result of the overlay + risk + execution pipeline for one candidate. */
  type RedeployCandidateVerdict = { readonly verdict: "next" } | { readonly verdict: "done" };

  // Follow-up 3655288395: every per-candidate rejection records its own audit
  // decision; cycle-global aborts and dispatched executions end the walk.
  function recordRedeploySkip(
    candidate: IdleRedeployCandidate,
    cycleId: string,
    reasoning: string,
    riskReason: string,
  ): Effect.Effect<void, never> {
    return audit
      .recordDecision({
        timestamp: Date.now(),
        cycleId,
        poolAddress: candidate.poolAddress,
        action: "ENTER",
        confidence: 0,
        reasoning,
        metrics: candidate.metrics,
        riskResult: { approved: false, reason: riskReason },
        executed: false,
        paperTrading: config.paperTrading,
      })
      .pipe(Effect.catch(() => Effect.void));
  }

  // Fresh per-candidate gates: exit-pool exclusion, entry-backoff honor,
  // open-position cap, widened-size floor, allocation headroom. "next" walks
  // to the next candidate, "done" aborts the pass, "go" carries the capped size.
  function checkRedeployEligibility(
    ctx: RedeployCandidateContext,
  ): Effect.Effect<
    | RedeployCandidateVerdict
    | { readonly verdict: "go"; readonly allocation: PerPoolAllocationResult },
    never
  > {
    const { candidate, cycleId } = ctx;
    return Effect.gen(function* () {
      // Follow-up 3655404926: a pool whose EXIT executed earlier THIS cycle may
      // NOT re-enter in the same cycle — the no-exit-and-reenter invariant.
      if (ctx.executedExitPools.has(candidate.poolAddress)) {
        yield* recordRedeploySkip(
          candidate,
          cycleId,
          "[idle-redeploy] skipped — an EXIT executed on this pool earlier this cycle (no exit-and-reenter)",
          "[idle-redeploy] pool exited earlier this cycle",
        );
        return { verdict: "next" } as const;
      }
      // P2 (3654054425, entry backoff): honor the SAME active-backoff predicate
      // the normal ENTER gate uses — retrying at the widened size would repeat
      // a known-doomed entry.
      const redeployEntryBackoff = entryFailureBackoff.get(candidate.poolAddress);
      if (redeployEntryBackoff && redeployEntryBackoff.nextAttemptAt > Date.now()) {
        yield* recordRedeploySkip(
          candidate,
          cycleId,
          `[idle-redeploy] skipped — entry backoff active (entry funding condition; retry in ${Math.ceil((redeployEntryBackoff.nextAttemptAt - Date.now()) / 60_000)} minutes)`,
          "[idle-redeploy] entry-failure backoff active",
        );
        return { verdict: "next" } as const;
      }
      // The pass never pushes past the hard open-position cap.
      if (ctx.openPositions.length >= config.maxOpenPositions) {
        yield* recordRedeploySkip(
          candidate,
          cycleId,
          `[idle-redeploy] skipped — max open positions reached (${ctx.openPositions.length}/${config.maxOpenPositions})`,
          `[idle-redeploy] max open positions reached (${ctx.openPositions.length}/${config.maxOpenPositions})`,
        );
        return { verdict: "done" } as const;
      }
      // Wider size: half the idle capital, bounded by the per-pool allocation
      // share of the portfolio AND the configured idle ceiling.
      const proposedSizeUsd = computeIdleRedeploySizeUsd({
        idleCapitalUsd: ctx.idleCapitalUsd,
        portfolioValueUsd: ctx.portfolioValueUsd,
        maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
        maxSizeUsd: config.idleRedeployMaxSizeUsd,
        walletFraction: config.entrySizeWalletFraction,
      });
      if (proposedSizeUsd < entrySizeFloorUsd) {
        yield* recordRedeploySkip(
          candidate,
          cycleId,
          `[idle-redeploy] skipped — widened size $${proposedSizeUsd.toFixed(2)} below $${entrySizeFloorUsd} floor`,
          "[idle-redeploy] proposed size below entry floor",
        );
        return { verdict: "done" } as const;
      }
      const allocation = evaluatePerPoolAllocation({
        proposedDepositUsd: proposedSizeUsd,
        portfolioValueUsd: ctx.portfolioValueUsd,
        openPositions: ctx.openPositions,
        maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
        maxOpenPositions: config.maxOpenPositions,
        poolAddress: candidate.poolAddress,
        maxPositionsPerPool: config.maxPositionsPerPool,
      });
      if (!allocation.approved) {
        idleRedeployLogger.info("Idle redeploy capped by allocation", {
          pool: candidate.poolAddress,
          reason: allocation.reason,
        });
        yield* recordRedeploySkip(
          candidate,
          cycleId,
          `[idle-redeploy] capped — ${allocation.reason}`,
          `[idle-redeploy] ${allocation.reason}`,
        );
        return { verdict: "next" } as const;
      }
      return { verdict: "go", allocation } as const;
    });
  }

  // Build the redeploy ENTER decision (same single-rung TP ladder as the
  // in-slot normal ENTER when TAKE_PROFIT_ENABLED).
  function buildRedeployDecision(
    ctx: RedeployCandidateContext,
    allocation: PerPoolAllocationResult,
  ): AgentDecision {
    const { candidate } = ctx;
    return {
      action: "ENTER",
      poolAddress: candidate.poolAddress,
      // P2 (3654054423) + follow-up 3655288403: a modeled fee/IL ratio
      // (gecko, feeIlRatioKnown=false) gets NO fee vote; when fee/IL is
      // unknown confidence is derived from the signals that ARE known.
      confidence: computeIdleRedeployConfidence({
        feeIlRatio: candidate.feeIlRatio,
        feeIlRatioKnown: hasMeasuredFees(candidate.metrics),
        volumeAuthenticity: candidate.metrics.volumeAuthenticity,
        volumeAuthenticityKnown: hasMeasuredVolume(candidate.metrics),
        binUtilization: candidate.metrics.binUtilization,
        binUtilizationKnown: candidate.metrics.binUtilizationKnown,
      }),
      reasoning: `[idle-redeploy] Deploying $${ctx.idleCapitalUsd.toFixed(0)} idle capital — Fee/IL ${candidate.feeIlRatio.toFixed(2)}, score ${candidate.entryScore.toFixed(3)}, TVL $${candidate.pool.tvlUsd.toFixed(0)}`,
      positionSizeUsd: allocation.adjustedDepositUsd,
      // Mirror the in-slot normal ENTER: a redeployed position carries the
      // same single-rung TP ladder when TAKE_PROFIT_ENABLED (CodeRabbit P2).
      ...((config.takeProfitEnabled ?? false) === true
        ? (() => {
            const tpLadder = buildTpLadder(candidate.pool.currentPrice, {
              rungs: [config.takeProfitPct ?? 0.15],
              fractions: [1],
              invalidationStopPct: config.trailingStopPct ?? 0.1,
            });
            if (tpLadder === null) return {};
            return {
              tpLadderJson: serializeTpLadder(tpLadder.ladder) ?? undefined,
              invalidationStopPrice: tpLadder.invalidationPrice,
            };
          })()
        : undefined),
    };
  }

  /** Mutable overlay outcome threaded through the redeploy agent-overlay stages. */
  interface RedeployOverlayState {
    readonly decision: AgentDecision;
    readonly overlaySkip: boolean;
    readonly appliedProposalId: string | undefined;
    readonly preApplyDecision: AgentDecision | undefined;
    readonly appliedAgentProposal: boolean;
    readonly proposalValidated: boolean;
  }

  /** Agent-overlay proposal fetch: veto override or queued/synced proposal. */
  function fetchRedeployAgentProposal(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): Effect.Effect<
    {
      readonly decision: AgentDecision;
      readonly agentProposal: AgentProposal | null;
    },
    never
  > {
    const overlayPoolAddress = ctx.candidate.poolAddress;
    return Effect.gen(function* () {
      if (config.agentProposalMode !== "supervised") {
        return { decision, agentProposal: null } as const;
      }
      // SAFETY: the catch fallback is an empty list satisfying ReadonlyArray<AgentProposal>.
      const proposals = yield* db
        .listProposals({ poolAddress: overlayPoolAddress, statuses: ["approved"] })
        .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<AgentProposal>)));
      const found =
        findPendingProposal(
          proposals,
          overlayPoolAddress,
          config.agentProposalStaleMs,
          Date.now(),
        ) ?? null;
      const agentProposal =
        found !== null && cycleAppliedProposalIds.has(found.proposalId) ? null : found;
      return { decision, agentProposal } as const;
    });
  }

  // Apply a resolved (approved) proposal to the redeploy decision: an ENTER
  // must clear the proposal hard floor, anything else cancels.
  function applyRedeployProposalValidation(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
    agentProposal: AgentProposal | null,
  ): Effect.Effect<RedeployOverlayState, never> {
    const { candidate } = ctx;
    const overlayPoolAddress = candidate.poolAddress;
    const idle: RedeployOverlayState = {
      decision,
      overlaySkip: false,
      appliedProposalId: undefined,
      preApplyDecision: undefined,
      appliedAgentProposal: false,
      proposalValidated: false,
    };
    if (!agentProposal) return Effect.succeed(idle);
    return Effect.gen(function* () {
      const proposalMode = config.agentProposalMode;
      const proposalToEvaluate: AgentProposal = buildProposalToEvaluate(
        agentProposal,
        decision.action,
        decision.confidence,
      );
      const validation = evaluateAgentProposal(
        proposalToEvaluate,
        {
          openPositions: ctx.openPositions,
          portfolioValueUsd: ctx.portfolioValueUsd,
          recentPnlUsd: ctx.recentPnlUsd,
          poolAddress: overlayPoolAddress,
          originalDecision: decision,
          activeBinId: candidate.pool.activeBinId,
        },
        config,
      );
      if (validation.valid && validation.adjustedDecision) {
        if (validation.adjustedDecision.action === "ENTER") {
          // Proposal hard-floor (0.2.27): the idle-redeploy overlay can also
          // apply an agent ENTER — it must not bypass the engine's hard
          // rejections. Re-run the same predicates the in-slot tail enforces.
          const candidateMetrics = candidate.metrics;
          const candidateDrift = candidate.netDriftBins;
          const hardRejectReason: string | null =
            feeIlHardFloorReason(
              config.ilProtectionEnabled,
              hasMeasuredFees(candidateMetrics),
              candidateMetrics.feeIlRatio,
              config.minFeeIlRatio,
            ) ??
            // No lane exemptions on the redeploy floor: the drift gate fires
            // unconditionally, mirroring the in-slot tail's hard rejections.
            driftHardFloorReason(
              false,
              false,
              candidateDrift,
              config.marketScanMaxNegativeDriftBins,
            );
          if (hardRejectReason !== null) {
            idleRedeployLogger.warn("Agent proposal ENTER blocked by hard floor on idle-redeploy", {
              pool: overlayPoolAddress,
              reason: hardRejectReason,
            });
            yield* recordRedeploySkip(
              candidate,
              ctx.cycleId,
              `[proposal-hard-floor] ${hardRejectReason} — agent-proposed redeploy ENTER overridden`,
              `[proposal-hard-floor] ${hardRejectReason}`,
            );
            return { ...idle, overlaySkip: true };
          }
          idleRedeployLogger.info("Agent proposal applied to idle-redeploy", {
            pool: overlayPoolAddress,
            to: validation.adjustedDecision.action,
          });
          // Follow-up 3655404920: capture the pre-apply decision and flag a
          // real executable change so a later deterministic risk denial can
          // penalize the advisor exactly as the in-slot tail does.
          const applied = validation.adjustedDecision;
          const changed = decisionChangesExecutableBehavior(
            decision,
            applied,
            config.confidenceThreshold,
          );
          cycleAppliedProposalIds.add(agentProposal.proposalId);
          return {
            decision: applied,
            overlaySkip: false,
            appliedProposalId: agentProposal.proposalId,
            preApplyDecision: decision,
            appliedAgentProposal: changed,
            proposalValidated: true,
          };
        }
        idleRedeployLogger.info("Agent proposal cancelled idle-redeploy", {
          pool: overlayPoolAddress,
          to: validation.adjustedDecision.action,
        });
        yield* recordRedeploySkip(
          candidate,
          ctx.cycleId,
          `[idle-redeploy] [${proposalMode}] agent proposal adjusted to ${validation.adjustedDecision.action} — redeploy cancelled`,
          `[idle-redeploy] agent proposal adjusted to ${validation.adjustedDecision.action}`,
        );
        return { ...idle, overlaySkip: true };
      }
      // An invalid proposal must not let the redeploy proceed as if
      // unconstrained; reject it in the DB queue and skip.
      idleRedeployLogger.warn("Agent proposal rejected on idle-redeploy", {
        pool: overlayPoolAddress,
        reason: validation.reason,
      });
      yield* db
        .setProposalStatus(agentProposal.proposalId, "rejected")
        .pipe(Effect.catch(() => Effect.void));
      return idle;
    });
  }

  // Supervised approval hold + non-ENTER overlay outcomes both skip the
  // redeploy (it has no HOLD/EXIT execution path).
  function finishRedeployOverlay(
    ctx: RedeployCandidateContext,
    state: RedeployOverlayState,
  ): Effect.Effect<RedeployOverlayState, never> {
    const { candidate } = ctx;
    const overlayPoolAddress = candidate.poolAddress;
    return Effect.gen(function* () {
      // Supervised mode gates execution on human approval: without an applied
      // approved queued proposal an ENTER (the redeploy) is held — and the
      // redeploy has no HOLD execution path, so a held redeploy is a skip.
      if (
        !state.overlaySkip &&
        shouldHoldForSupervisedApproval(
          config.agentProposalMode,
          state.appliedProposalId !== undefined,
          state.decision.action,
        )
      ) {
        idleRedeployLogger.info("Supervised mode: holding idle-redeploy pending approval", {
          pool: overlayPoolAddress,
        });
        yield* recordRedeploySkip(
          candidate,
          ctx.cycleId,
          `[idle-redeploy] [supervised] awaiting approved proposal — redeploy held (${state.decision.action})`,
          "[idle-redeploy] supervised mode requires an approved proposal",
        );
        return { ...state, overlaySkip: true };
      }
      // A veto/proposal that forces HOLD means "don't enter"; a defensive
      // non-ENTER override (EXIT/REBALANCE) has no position to act on.
      if (!state.overlaySkip && state.decision.action !== "ENTER") {
        idleRedeployLogger.info("Idle-redeploy overlay forced non-ENTER — skipping", {
          pool: overlayPoolAddress,
          action: state.decision.action,
        });
        yield* recordRedeploySkip(
          candidate,
          ctx.cycleId,
          state.decision.action === "HOLD"
            ? "[idle-redeploy] vetoed to HOLD by agent overlay — redeploy skipped"
            : `[idle-redeploy] agent overlay adjusted to ${state.decision.action} — redeploy skipped`,
          state.decision.action === "HOLD"
            ? "[idle-redeploy] agent overlay forced HOLD"
            : `[idle-redeploy] agent overlay adjusted to ${state.decision.action}`,
        );
        return { ...state, overlaySkip: true };
      }
      return state;
    });
  }

  // Agent overlay entry: autonomous mode skips the whole block (zero
  // behavior change); otherwise fetch → validate/apply → supervised/non-ENTER.
  function applyRedeployOverlay(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): Effect.Effect<RedeployOverlayState, never> {
    if (config.agentProposalMode !== "supervised") {
      return Effect.succeed({
        decision,
        overlaySkip: false,
        appliedProposalId: undefined,
        preApplyDecision: undefined,
        appliedAgentProposal: false,
        proposalValidated: false,
      });
    }
    return Effect.gen(function* () {
      const fetched = yield* fetchRedeployAgentProposal(ctx, decision);
      const applied = yield* applyRedeployProposalValidation(
        ctx,
        fetched.decision,
        fetched.agentProposal,
      );
      return yield* finishRedeployOverlay(ctx, applied);
    });
  }

  // Follow-up 3655404912: the SAME bounded allowlisted copy-signal boost the
  // in-slot tail applies before risk evaluation.
  function applyRedeployCopyBoost(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): Effect.Effect<AgentDecision, never> {
    return Effect.gen(function* () {
      const redeployCopySignalResult =
        copySignalsOption._tag === "Some"
          ? yield* copySignalsOption.value.getBoost(ctx.candidate.poolAddress, Date.now())
          : { boost: 0, wallets: [], ignored: 0 };
      if (redeployCopySignalResult.boost > 0 && decision.action !== "EXIT") {
        const boosted = applyCopySignalBoost(
          decision,
          redeployCopySignalResult,
          config.copySignalsMaxBoost ?? 0.05,
        );
        idleRedeployLogger.info("Applied bounded copy-trading signal boost on idle-redeploy", {
          pool: ctx.candidate.poolAddress,
          boost: redeployCopySignalResult.boost,
          wallets: redeployCopySignalResult.wallets.length,
          ignored: redeployCopySignalResult.ignored,
        });
        return boosted;
      }
      return decision;
    });
  }

  // Risk evaluation for the redeploy ENTER (same gates as a normal ENTER).
  // A denial records the rejection and walks on; approval carries the
  // (possibly resized) decision forward.
  function evaluateRedeployRisk(
    ctx: RedeployCandidateContext,
    state: RedeployOverlayState,
  ): Effect.Effect<
    | RedeployCandidateVerdict
    | {
        readonly verdict: "go";
        readonly decision: AgentDecision;
        readonly riskResult: RiskResult;
      },
    never
  > {
    return Effect.gen(function* () {
      let decision = state.decision;
      const riskCtx = {
        openPositions: ctx.openPositions,
        portfolioValueUsd: ctx.portfolioValueUsd,
        recentPnlUsd: ctx.recentPnlUsd,
        poolAddress: ctx.candidate.poolAddress,
        activeBinId: ctx.candidate.pool.activeBinId,
        rollingRealizedPnlHalted: ctx.rollingRealizedPnlHalted,
        // Issue #201 review (P1): launch entries stay subject to the
        // portfolio-wide MAX_OPEN_POSITIONS — the launch lane adds its own
        // launchMaxOpenPositions sub-cap on top; it must not let the total
        // exceed the configured global cap.
        ...(decision.action === "ENTER" && decision.positionMode === "launch"
          ? { maxOpenPositions: config.maxOpenPositions }
          : undefined),
      };
      // Issue #148: the wallet safety pause is informational in shadow mode
      // (no-send by design) — it must never block a decision there.
      const pauseBlockReason = safetyPauseBlockReason(
        autonomousExecution?.mode,
        activeSafetyPause,
        decision.action,
      );
      const riskResult: RiskResult =
        pauseBlockReason === null
          ? risk.evaluate(decision, riskCtx)
          : {
              approved: false,
              reason: pauseBlockReason,
            };
      if (riskResult.adjustedSizeUsd) {
        decision = {
          ...decision,
          positionSizeUsd: riskResult.adjustedSizeUsd,
          reasoning: `${decision.reasoning} (size capped to $${riskResult.adjustedSizeUsd.toFixed(0)})`,
        };
      }
      if (!riskResult.approved) {
        idleRedeployLogger.info("Idle redeploy rejected by risk gate", {
          pool: ctx.candidate.poolAddress,
          reason: riskResult.reason,
        });
        yield* alertSvc.sendAlert({
          type: "risk_rejection",
          severity: "warning",
          message: `Risk gate rejected idle-redeploy ENTER on ${ctx.candidate.pool.tokenXSymbol}/${ctx.candidate.pool.tokenYSymbol}: ${riskResult.reason}`,
          poolAddress: ctx.candidate.poolAddress,
          data: { action: "ENTER", reason: riskResult.reason },
        });
        yield* audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: ctx.cycleId,
            poolAddress: ctx.candidate.poolAddress,
            action: "ENTER",
            confidence: decision.confidence,
            reasoning: decision.reasoning,
            metrics: ctx.candidate.metrics,
            riskResult,
            executed: false,
            paperTrading: config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        // Mirror the in-slot tail: a deterministic risk denial after an
        // applied proposal rejects the queued proposal.
        yield* recordAppliedProposalRiskDenial(db, state.appliedProposalId);
        return { verdict: "next" } as const;
      }
      return { verdict: "go", decision, riskResult } as const;
    });
  }

  // Widened-size guard (must strictly exceed the normal entry), fresh signal
  // snapshot, and the token-level execution-failure breaker.
  function checkRedeploySizeAndSnapshot(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): Effect.Effect<
    | RedeployCandidateVerdict
    | {
        readonly verdict: "go";
        readonly signalTimestamp: number;
        readonly signalSnapshotId: number | null;
      },
    never
  > {
    const { candidate } = ctx;
    return Effect.gen(function* () {
      // AX-X percentage ceiling is global for every ENTER lane; cap BEFORE the
      // widened-size/min-ticket checks so later gates see the finalized size.
      capEntrySizeToPercentageCeiling(decision, ctx.portfolioValueUsd, config.maxEntrySizePct);
      // P2 (3654054429, widened size): compare against the POST-CAP deposit the
      // redeploy would actually deploy, not the raw proposed figure. A
      // modeled/unknown size (undefined) fails closed to 0 → skip.
      const finalRedeploySizeUsd = decision.positionSizeUsd ?? 0;
      const minEntrySizeUsd = minEntrySizeUsdFor(ctx.portfolioValueUsd);
      if (isBelowMinTicket(finalRedeploySizeUsd, minEntrySizeUsd)) {
        const capDetail = minTicketCapDetail(config, ctx.portfolioValueUsd);
        yield* recordRedeploySkip(
          candidate,
          ctx.cycleId,
          `[min-ticket] [idle-redeploy] finalized size $${finalRedeploySizeUsd.toFixed(2)} below MIN_ENTRY_SIZE_USD $${minEntrySizeUsd} — skipped (size not raised)${capDetail}`,
          `[min-ticket] $${finalRedeploySizeUsd.toFixed(2)} < $${minEntrySizeUsd}`,
        );
        return { verdict: "next" } as const;
      }
      if (finalRedeploySizeUsd <= candidate.normalEntrySizeUsd) {
        idleRedeployLogger.info("Idle redeploy widened size does not exceed normal entry", {
          pool: candidate.poolAddress,
          finalSizeUsd: finalRedeploySizeUsd,
          normalEntrySizeUsd: candidate.normalEntrySizeUsd,
        });
        yield* recordRedeploySkip(
          candidate,
          ctx.cycleId,
          `[idle-redeploy] widened size $${finalRedeploySizeUsd.toFixed(2)} does not exceed normal entry $${candidate.normalEntrySizeUsd.toFixed(2)} — skipped`,
          "[idle-redeploy] widened size does not exceed normal entry size",
        );
        return { verdict: "next" } as const;
      }
      if (config.paperTrading && finalRedeploySizeUsd > Math.max(paperCashUsd, 0)) {
        const availableCashUsd = Math.max(paperCashUsd, 0);
        const reason = `[idle-redeploy] entry $${finalRedeploySizeUsd.toFixed(2)} exceeds available paper cash $${availableCashUsd.toFixed(2)} — skipped`;
        yield* recordRedeploySkip(
          candidate,
          ctx.cycleId,
          reason,
          "[idle-redeploy] paper cash reserve insufficient",
        );
        return { verdict: "next" } as const;
      }

      const signalTimestamp = Date.now();
      const signalSnapshotId = yield* db
        .saveSignalSnapshot({
          poolAddress: candidate.poolAddress,
          timestamp: signalTimestamp,
          feeIlRatio: candidate.metrics.feeIlRatio,
          volumeAuthenticity: candidate.metrics.volumeAuthenticity,
          binUtilization: candidate.metrics.binUtilization,
          tvlUsd: candidate.pool.tvlUsd,
          tvlVelocity: candidate.metrics.tvlVelocity,
          volatilityStddev: candidate.volatilityStddev,
          binStep: candidate.pool.binStep,
          action: decision.action,
          confidence: decision.confidence,
          positionMode: decision.positionMode ?? null,
          // Provenance known-flags (v34): evolution must not train on modeled
          // values — fee/IL known only when datapi-measured, volume when the
          // source is measured, bin util when stocked bins were observed.
          feeIlKnown: hasMeasuredFees(candidate.metrics),
          volumeAuthKnown: hasMeasuredVolume(candidate.metrics),
          binUtilKnown: candidate.metrics.binUtilizationKnown,
        })
        .pipe(Effect.catch(() => Effect.succeed(null)));
      // Token-level execution-failure breaker (Robinhood rule 12): a redeploy
      // is a live ENTER — the same per-leg block gate as the in-slot ENTER path.
      const blockedToken = yield* findBlockedToken(candidate.pool);
      if (blockedToken !== null) {
        const blockLabel =
          blockedToken.kind === "rug" ? "rug/drain block" : "execution-failure block";
        idleRedeployLogger.warn(`Idle redeploy blocked by token ${blockLabel}`, {
          pool: candidate.poolAddress,
          token: blockedToken.mint,
        });
        yield* recordRedeploySkip(
          candidate,
          ctx.cycleId,
          `[idle-redeploy] [token-block] token ${blockedToken.mint} under ${blockLabel} — redeploy ENTER rejected`,
          `[token-block] token ${blockedToken.mint} under ${blockLabel}`,
        );
        return { verdict: "next" } as const;
      }
      return { verdict: "go", signalTimestamp, signalSnapshotId } as const;
    });
  }

  /** Execution-plan shape for a redeploy ENTER (range + dip offset). */
  interface RedeployExecutionPlan {
    readonly entryStrategySpec: EntryStrategySpec;
    readonly entryDipOffsetBins: number;
    readonly entrySingleSidedSide: EntrySingleSidedSide | undefined;
    readonly effectiveEntryHalfWidth: number;
  }

  function resolveRedeployStrategySpec(candidate: IdleRedeployCandidate): EntryStrategySpec {
    if (config.entryStrategyType !== "auto") return config.entryStrategyType;
    return recommendStrategy({
      volatilityStddev: candidate.volatilityStddev,
      highVolThreshold: config.volatilityExitStddev,
      netDriftBins: candidate.netDriftBins,
      athProximity: candidate.taAthProximity ?? null,
      athBidaskThreshold: config.taAthBidaskThreshold,
      atSupport: candidate.taAtSupport ?? false,
    });
  }

  interface RedeployDipPlan {
    readonly entryDipOffsetBins: number;
    readonly entrySingleSidedSide: EntrySingleSidedSide | undefined;
    readonly isRunnerLaunchEntry: boolean;
  }

  function resolveRedeployDip(
    candidate: IdleRedeployCandidate,
    decision: AgentDecision,
  ): RedeployDipPlan {
    // Runner mode (Heart Attack): LAUNCH-lane entries anchor the range below
    // the active bin. Bear-lane TA dip (support shift / limit proxy) otherwise.
    const isRunnerLaunchEntry =
      config.launchRunnerModeEnabled === true &&
      decision.positionMode === "launch" &&
      launchScanPools.has(candidate.pool.address);
    if (!isRunnerLaunchEntry) {
      return {
        entryDipOffsetBins: candidate.taDip?.dipOffsetBins ?? 0,
        entrySingleSidedSide: candidate.taDip?.singleSided ?? undefined,
        isRunnerLaunchEntry: false,
      };
    }
    const dip = dipOffsetBinsForPct(candidate.pool.binStep, config.launchRunnerDipPct ?? 0.12);
    return {
      entryDipOffsetBins: dip,
      // A below-market dip band is funded single-sided in the quote leg (Y);
      // forcing X lands 0/0 on-chain.
      entrySingleSidedSide: dip !== 0 ? "y" : undefined,
      isRunnerLaunchEntry: true,
    };
  }

  /** Pure execution-plan resolution for a redeploy ENTER (shape + range + dip offset). */
  function resolveRedeployExecutionPlan(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): RedeployExecutionPlan {
    const { candidate } = ctx;
    // Same entry-shape / range-width resolution the in-slot tail uses.
    const entryStrategySpec = resolveRedeployStrategySpec(candidate);
    const entryRangeHalfWidth = resolveRangeHalfWidth({
      binStep: candidate.pool.binStep,
      configuredBaseHalfWidth: config.entryRangeHalfWidthBins,
      adaptiveEnabled: config.volatilityAdaptiveRanges,
      volatilityStddev: candidate.volatilityStddev,
      maxFullRangeBins: config.maxRebalanceRangeBins,
      minPriceCoveragePct: config.minRangeHalfWidthPct,
    });
    const dipPlan = resolveRedeployDip(candidate, decision);
    // Runner width stays within the operator's risk cap AND wholly below the
    // active bin (width clamped to |dip offset| - 1).
    const effectiveEntryHalfWidth = dipPlan.isRunnerLaunchEntry
      ? Math.max(
          1,
          Math.min(
            config.launchRunnerHalfWidthBins ?? 5,
            Math.abs(dipPlan.entryDipOffsetBins) - 1,
            Math.floor((config.maxRebalanceRangeBins ?? 100) / 2),
          ),
        )
      : entryRangeHalfWidth;
    return {
      entryStrategySpec,
      entryDipOffsetBins: dipPlan.entryDipOffsetBins,
      entrySingleSidedSide: dipPlan.entrySingleSidedSide,
      effectiveEntryHalfWidth,
    };
  }

  // Dispatch the redeploy ENTER down the paper / shadow / live paths (same
  // shape, range and budget gates as the in-slot tail).
  /** Uniform dispatch outcome: verdict gates the walk, fields valid on "go". */
  interface RedeployDispatchOutcome {
    readonly verdict: "next" | "done" | "go";
    readonly executed: boolean;
    readonly executionError: string | undefined;
    readonly positionIds: readonly string[] | undefined;
  }

  function redeployRangeWidthRejectReason(
    candidate: IdleRedeployCandidate,
    decision: AgentDecision,
    effectiveEntryHalfWidth: number,
  ): string | null {
    if (decision.positionMode === "launch" || decision.positionMode === "hot-window") return null;
    const gate = rangeWidthGateCheck({
      binStep: candidate.pool.binStep,
      halfWidthBins: effectiveEntryHalfWidth,
      minRangeHalfWidthPct: config.minRangeHalfWidthPct,
    });
    return gate.ok
      ? null
      : (gate.reason ??
          `[range-width] resolved half-width ${effectiveEntryHalfWidth} bins below MIN_RANGE_HALF_WIDTH_PCT ${config.minRangeHalfWidthPct}% — idle redeploy skipped`);
  }

  function dispatchRedeployExecution(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
    signalTimestamp: number,
    signalSnapshotId: number | null,
  ): Effect.Effect<RedeployDispatchOutcome, never, EntryPrepService> {
    const { candidate } = ctx;
    return Effect.gen(function* () {
      const plan = resolveRedeployExecutionPlan(ctx, decision);
      const widthReject = redeployRangeWidthRejectReason(
        candidate,
        decision,
        plan.effectiveEntryHalfWidth,
      );
      if (widthReject !== null) {
        yield* recordRedeploySkip(candidate, ctx.cycleId, widthReject, widthReject);
        return { verdict: "next", executed: false, executionError: undefined, positionIds: [] };
      }
      const snapshotId = signalSnapshotId ?? undefined;
      let executed = false;
      let executionError: string | undefined = undefined;
      let positionIds: readonly string[] | undefined;
      if (config.paperTrading) {
        const paperResult = yield* executePaper(
          {
            db,
            trackedPositions,
            strategy,
            entryStrategySpec: plan.entryStrategySpec,
            entryRangeHalfWidth: plan.effectiveEntryHalfWidth,
            entryDipOffsetBins: plan.entryDipOffsetBins,
            entrySingleSidedSide: plan.entrySingleSidedSide,
            ladderEnabled: config.ladderEnabled ?? false,
            ladderTightMult: config.ladderTightMult ?? 0.6,
            ladderWideMult: config.ladderWideMult ?? 1.6,
            maxOpenPositions: config.maxOpenPositions,
            maxPositionsPerPool: config.maxPositionsPerPool,
            ...runnerDispatchDeps(decision.poolAddress),
            ...paperCostDispatchDeps(),
            ...rugDispatchDeps(),
          },
          decision,
          candidate.pool,
          signalTimestamp,
          snapshotId,
        );
        executed = paperResult.executed;
        executionError = paperResult.error;
        positionIds = paperResult.positionIds;
      } else if (config.autonomousTokenMode === "shadow") {
        // Shadow mode is no-send for live execution — the redeploy has no HOLD
        // execution path, so the shadow-skipped redeploy is a recorded skip.
        idleRedeployLogger.info("Shadow mode: idle redeploy skipped (no-send)", {
          pool: candidate.poolAddress,
        });
        yield* recordRedeploySkip(
          candidate,
          ctx.cycleId,
          "[idle-redeploy] skipped — AUTONOMOUS_TOKEN_MODE=shadow blocks live execution (no-send)",
          "[idle-redeploy] shadow mode is no-send for live entries",
        );
        return { verdict: "next", executed: false, executionError: undefined, positionIds: [] };
      } else {
        // The live path runs the unchanged paper-validation gate first, then
        // the batch SOL reserve gate, execution, and post-tx refresh.
        function dispatchRedeployLive(): Effect.Effect<
          RedeployDispatchOutcome,
          never,
          EntryPrepService
        > {
          return Effect.gen(function* () {
            let executed = false;
            let executionError: string | undefined = undefined;
            let positionIds: readonly string[] | undefined;
            // The live path runs the unchanged paper-validation gate first.
            const paperDays = yield* readPaperDays;
            const validation = evaluatePaperValidation({
              paperTrading: false,
              paperDaysAccumulated: paperDays,
              minDays: config.paperValidationMinDays,
              enforce: config.paperValidationEnforce,
            });
            if (!validation.approved) {
              idleRedeployLogger.warn("Idle redeploy blocked by paper-validation gate", {
                pool: candidate.poolAddress,
                reason: validation.reason,
              });
              yield* recordRedeploySkip(
                candidate,
                ctx.cycleId,
                `[idle-redeploy] [paper-validation] ${validation.reason}`,
                validation.reason,
              );
              return {
                verdict: "done",
                executed: false,
                executionError: undefined,
                positionIds: [],
              };
            }
            // Issue #170: the same batch wallet-reserve gate as the in-slot ENTER
            // path — shrink to the free SOL when the widened size does not fit,
            // else skip capacity-limited; the next cycle re-evaluates.
            if (solFundedEntryMode && decision.positionSizeUsd !== undefined) {
              const gate = planRedeploySolGate({
                requestedSizeUsd: decision.positionSizeUsd,
                normalEntrySizeUsd: candidate.normalEntrySizeUsd,
                budgetKnown: entrySolBudgetKnown,
                freeSolLamports: entrySolBudgetLamports,
                solPriceUsd: entrySolPriceUsd,
                poolHasSolLeg: hasNativeSolLeg(candidate.pool),
                minSizeUsd: minEntrySizeUsdFor(ctx.portfolioValueUsd),
                minEntryLamports: solMinEntryLamports,
                wrapBufferLamports: solWrapBufferLamports,
              });
              if (gate.kind === "skip") {
                idleRedeployLogger.info("Idle redeploy blocked by the wallet SOL reserve", {
                  pool: candidate.poolAddress,
                  freeSol: entrySolBudgetKnown
                    ? (Number(entrySolBudgetLamports) / 1e9).toFixed(4)
                    : "unknown",
                });
                yield* recordRedeploySkip(
                  candidate,
                  ctx.cycleId,
                  gate.reason,
                  "[idle-redeploy] wallet SOL reserve insufficient",
                );
                yield* finalizeAppliedProposal(db, undefined, false, decision.action);
                return {
                  verdict: "next",
                  executed: false,
                  executionError: undefined,
                  positionIds: [],
                };
              }
              if (gate.kind === "resized") {
                idleRedeployLogger.info("Idle redeploy resized to fit free SOL (wallet reserve)", {
                  pool: candidate.poolAddress,
                  resizedSizeUsd: gate.sizeUsd,
                });
                decision.positionSizeUsd = gate.sizeUsd;
              }
              entrySolBudgetLamports -= gate.lamports;
            }
            const entryPrep = yield* EntryPrepService;
            const liveResult = yield* executeLive(
              {
                adapter,
                strategy,
                db,
                revenueConfigSvc,
                trackedPositions,
                entryPrep,
                solPriceUsd: config.solPriceUsd,
                entryStrategySpec: plan.entryStrategySpec,
                entryRangeHalfWidth: plan.effectiveEntryHalfWidth,
                entryDipOffsetBins: plan.entryDipOffsetBins,
                entrySingleSidedSide: plan.entrySingleSidedSide,
                reconcileRequestedPools,
                memory,
                unpricedExitWarnedPools,
                ...runnerDispatchDeps(decision.poolAddress),
                ...harvestDispatchDeps(),
                ...liveCostDispatchDeps(),
                ...rugDispatchDeps(),
                ...(autonomousExecution ? { autonomous: autonomousExecution } : undefined),
              },
              decision,
              candidate.pool,
              signalTimestamp,
              snapshotId,
            );
            executed = liveResult.executed;
            executionError = liveResult.error;
            positionIds = liveResult.positionIds;
            // A live redeploy moved funds out of the wallet: re-read so the rest
            // of the engine sees the post-transaction balance (mirrors the in-slot
            // tail). A failed re-read blocks further entries this cycle.
            if (executed) {
              yield* refreshWalletAfterIdleRedeployEntry(candidate.poolAddress);
            }
            // Issue #170: refresh the batch SOL budget after the live redeploy
            // attempt (executed or failed — a partial prep swap may have spent
            // SOL). Fail closed on read failure.
            if (solFundedEntryMode) {
              entrySolBudgetLamports = yield* adapter.getNativeSolBalance().pipe(
                Effect.map((lamports) => freeEntrySolLamports(lamports, solGasReserveLamports)),
                Effect.catch(() => Effect.succeed(0n)),
              );
              entrySolBudgetKnown = true;
            }
            return { verdict: "go", executed, executionError, positionIds };
          });
        }

        return yield* dispatchRedeployLive();
      }
      return { verdict: "go", executed, executionError, positionIds } as const;
    });
  }

  // Post-execution bookkeeping: entry-failure backoff, proposal finalization,
  // execution counters, and the dispatch audit record.
  function finalizeRedeployOutcome(
    ctx: RedeployCandidateContext,
    cycle: AgentCycle,
    decision: AgentDecision,
    riskResult: RiskResult,
    appliedProposalId: string | undefined,
    executed: boolean,
    executionError: string | undefined,
    positionIds: readonly string[] | undefined,
  ): Effect.Effect<void, never> {
    const { candidate } = ctx;
    return Effect.gen(function* () {
      if (isEntryFundingConditionError(executionError)) {
        const backoff = nextEntryFailureBackoff(entryFailureBackoff.get(candidate.poolAddress));
        setBoundedMap(
          entryFailureBackoff,
          candidate.poolAddress,
          backoff,
          MAX_ENTRY_BACKOFF_ENTRIES,
        );
      } else if (executed) {
        entryFailureBackoff.delete(candidate.poolAddress);
        if (autonomousExecution) {
          const autonomousCandidate = [...autonomousCandidates.values()].find(
            (item) => item.poolAddress === candidate.poolAddress && item.state === "eligible",
          );
          if (autonomousCandidate) {
            const enteredCandidate = transitionCandidate(
              autonomousCandidate,
              { kind: "entry_confirmed", occurredAt: Date.now() },
              {
                minHealthyScans: config.candidateMinHealthyScans,
                minObservationMs: config.candidateMinObservationMs,
              },
            );
            setBoundedMap(
              autonomousCandidates,
              enteredCandidate.id,
              enteredCandidate,
              MAX_CANDIDATE_CACHE_ENTRIES,
            );
            yield* db.saveTokenCandidate(enteredCandidate).pipe(Effect.catch(() => Effect.void));
          }
        }
      }
      // Consume an approved queued proposal (supervised) once the redeploy
      // outcome is final — same helper the in-slot tail uses. A failed
      // execution retains it for retry next cycle.
      yield* finalizeAppliedProposal(db, appliedProposalId, executed, decision.action);
      if (executed) {
        cycle.poolsExecuted++;
        recordExecutionOutcome(true);
        sessionEntriesExecuted++;
        idleRedeployLogger.info("Idle capital redeployed", {
          pool: candidate.poolAddress,
          sizeUsd: decision.positionSizeUsd,
          idleCapitalUsd: ctx.idleCapitalUsd,
          paperTrading: config.paperTrading,
        });
      } else if (!(solFundedEntryMode && isEntryFundingConditionError(executionError))) {
        // Issue #170: in SOL-funded mode a redeploy failing on a funding
        // condition is a wallet-capacity outcome — never arms the
        // execution_failures pause (plain live keeps its pause-breaker teeth).
        cycle.poolsFailed++;
        recordExecutionOutcome(false);
      }
      for (const positionId of finalAuditPositionIds(decision, undefined, positionIds ?? [])) {
        yield* audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: ctx.cycleId,
            poolAddress: candidate.poolAddress,
            action: "ENTER",
            confidence: decision.confidence,
            reasoning: decision.reasoning,
            metrics: candidate.metrics,
            riskResult,
            executed,
            error: executionError,
            paperTrading: config.paperTrading,
            positionId,
          })
          .pipe(Effect.catch(() => Effect.void));
      }
      cycle.decisions.push(decision);
    });
  }

  const runIdleRedeployPass = (
    candidates: ReadonlyArray<IdleRedeployCandidate>,
    cycle: AgentCycle,
    executedExitPools: ReadonlySet<string>,
  ): Effect.Effect<void, never, EntryPrepService> =>
    Effect.gen(function* () {
      const cycleId = cycle.cycleId;

      // Idle capital: live = USDC wallet holdings at par (the adapter read
      // shares the balance cache — no extra RPC); paper = the cash ledger
      // after entry debits and exit credits. A failed live holdings read
      // degrades to "no idle detected" (fail-open — the cycle never fails and
      // never deploys on stale data).
      function readIdleCapitalUsd(): Effect.Effect<number, never> {
        return Effect.gen(function* () {
          if (config.paperTrading || !adapter.hasWallet()) {
            return Math.max(paperCashUsd, 0);
          }
          const holdings = yield* adapter.getWalletHoldings().pipe(
            Effect.catch((err) => {
              idleRedeployLogger.warn(
                "Wallet holdings read failed — idle redeploy skipped this cycle",
                { error: String(err) },
              );
              return Effect.succeed(
                new Map<string, { readonly amountAtomic: bigint; readonly decimals: number }>(),
              );
            }),
          );
          const usdcHolding = holdings.get(USDC_MINT);
          return usdcHolding === undefined
            ? 0
            : Number(usdcHolding.amountAtomic) / 10 ** usdcHolding.decimals;
        });
      }

      const idleCapitalUsd = yield* readIdleCapitalUsd();

      if (idleCapitalUsd <= config.idleRedeployThresholdUsd) {
        idleRedeployLogger.debug("Idle capital below redeploy threshold", {
          idleCapitalUsd,
          thresholdUsd: config.idleRedeployThresholdUsd,
          candidates: candidates.length,
        });
        return;
      }

      // Fresh portfolio context — positions moved during the pools loop, so
      // the gates measure current state, not the cycle-top capture. Paper
      // equity is liquid cash plus open marks; live equity is the reconciled
      // wallet plus open marks. The cash ledger prevents deployed paper
      // capital from being counted twice.
      const openPositions = Array.from(trackedPositions.values()).map(toRiskPosition);
      const portfolioValueUsd = resolveRedeployPortfolioValueUsd(
        config.paperTrading,
        adapter.hasWallet(),
        paperCashUsd,
        lastWalletBalanceUsd,
        openPositions,
      );
      const recentPnlUsd = openPositions.reduce((sum, pos) => sum + pos.unrealizedPnlUsd, 0);

      // Follow-up 3655288395: walk candidates in score order and dispatch the
      // FIRST one that survives every fresh gate. A per-candidate rejection
      // (backoff, allocation headroom, widened-size, overlay, risk) `continue`s
      // to the next candidate with its own audit record; a cycle-global abort
      // (max open positions, size floor, live paper-validation) or a dispatched
      // execution `return`s. At most one redeploy ENTER per cycle.
      const sortedCandidates = [...candidates].sort((a, b) => b.entryScore - a.entryScore);
      function walkRedeployCandidates(): Effect.Effect<void, never, EntryPrepService> {
        return Effect.gen(function* () {
          for (const candidate of sortedCandidates) {
            const cctx: RedeployCandidateContext = {
              candidate,
              cycleId,
              executedExitPools,
              idleCapitalUsd,
              portfolioValueUsd,
              openPositions,
              recentPnlUsd,
              rollingRealizedPnlHalted: cycle.rollingRealizedPnlHalted,
            };
            const eligibility = yield* checkRedeployEligibility(cctx);
            if (eligibility.verdict !== "go") {
              if (eligibility.verdict === "done") return;
              continue;
            }
            const overlay = yield* applyRedeployOverlay(
              cctx,
              buildRedeployDecision(cctx, eligibility.allocation),
            );
            if (overlay.overlaySkip) continue;
            const boosted = yield* applyRedeployCopyBoost(cctx, overlay.decision);
            const gated = yield* evaluateRedeployRisk(cctx, { ...overlay, decision: boosted });
            if (gated.verdict !== "go") continue;
            const sized = yield* checkRedeploySizeAndSnapshot(cctx, gated.decision);
            if (sized.verdict !== "go") continue;
            const outcome = yield* dispatchRedeployExecution(
              cctx,
              gated.decision,
              sized.signalTimestamp,
              sized.signalSnapshotId,
            );
            if (outcome.verdict !== "go") continue;
            yield* finalizeRedeployOutcome(
              cctx,
              cycle,
              gated.decision,
              gated.riskResult,
              overlay.appliedProposalId,
              outcome.executed,
              outcome.executionError,
              outcome.positionIds,
            );
            // This candidate survived every fresh gate and was dispatched (whether or
            // not the tx landed) — the walk stops here. At most one redeploy ENTER per
            // cycle; a failed execution retries next cycle, not against a sibling.
            return;
          }
        });
      }

      yield* walkRedeployCandidates();
    });

  // ─── Market-scan universe refresh ─────────────────────────────────────────
  // Re-runs the market gate on MARKET_SCAN_REFRESH_INTERVAL_MS: fetch the
  // top-N pages of the TVL-ranked Meteora universe, gate by TVL / fee APR /
  // volume turnover / token safety / bin step, and rebuild the active
  // top-K set. Pools that stop qualifying drop out of the active set next
  // cycle (held positions stay scanned via rebuildPoolsToScan). Every
  // failure path fails open: the last ranked set keeps serving.
  /**
   * Truncated-fetch keep-last with escape hatch: a fetch merging <50% of the
   * previous fetch is a partial-page-failure incident (keep last ranked
   * set) — but a PERSISTENT shrink (API semantics change, broken axis,
   * genuine contraction) must re-baseline after 3 consecutive truncated
   * fetches instead of freezing until restart. Returns true = keep last set.
   */
  function shouldKeepLastUniverse(fetchedCount: number): boolean {
    if (lastUniverseFetchCount === 0 || fetchedCount >= lastUniverseFetchCount * 0.5) {
      truncatedUniverseFetches = 0;
      return false;
    }
    truncatedUniverseFetches++;
    if (truncatedUniverseFetches < 3) {
      logger.warn(
        "Market scan: universe fetch truncated (partial page failure?) — keeping last ranked set",
        {
          fetched: fetchedCount,
          previous: lastUniverseFetchCount,
          consecutive: truncatedUniverseFetches,
        },
      );
      return true;
    }
    logger.warn(
      "Market scan: universe fetch persistently truncated — accepting smaller universe as new baseline",
      { fetched: fetchedCount, previous: lastUniverseFetchCount },
    );
    truncatedUniverseFetches = 0;
    return false;
  }

  const refreshMarketUniverse = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (config.marketScanEnabled !== true) return;
      if (adapter.discoverPoolsTopPages === undefined) {
        logger.warn("Market scan: adapter does not expose discoverPoolsTopPages — disabled");
        return;
      }
      if (now - lastMarketRefreshAt < (config.marketScanRefreshIntervalMs ?? 1_800_000)) return;
      lastMarketRefreshAt = now;
      const universePages = config.marketScanUniversePages ?? 3;
      // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
      const discovered = yield* (
        adapter
          .discoverPoolsTopPages(
            universePages,
            resolveUniversePageSize(
              resolveMarketActiveCount(config),
              config.marketScanUniversePageSize,
              resolveUniversePageRequestCount(config),
            ),
            config.marketScanMinTvlUsd,
          )
          // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<DiscoveredPool>)))
      );
      if (discovered.length === 0) {
        logger.warn("Market scan: universe fetch returned nothing — keeping last ranked set");
        return;
      }
      if (shouldKeepLastUniverse(discovered.length)) return;
      lastUniverseFetchCount = discovered.length;
      // BR7: snapshot this print's rows for per-pool detail reuse.
      discoveredStatsCache.replaceSource(
        "market",
        discovered,
        now,
        config.marketScanRefreshIntervalMs ?? 1_800_000,
      );
      const { ranked, rejected } = gateAndRankMarketPools(
        discovered,
        resolveMarketScanConfig(config),
      );
      marketRankedPools = ranked;
      marketRankedByAddress = new Map(ranked.map((r) => [r.pool.address, r]));
      const activeCount = resolveMarketActiveCount(config);
      marketScanPools.clear();
      for (const rank of ranked.slice(0, activeCount)) {
        marketScanPools.add(rank.pool.address);
      }
      logger.info("Market scan: universe gate refreshed", {
        universe: discovered.length,
        passed: ranked.length,
        // WHY nothing passed: the gate is the door to every lane, so a 0/N
        // refresh must say WHICH filter closed it (parity with the launch
        // radar, which has always logged its rejection buckets).
        rejections: summarizeRejections(rejected)
          .slice(0, 8)
          .map((r) => `${r.category}: ${r.count} — ${r.example.slice(0, 70)}`),
        active: marketScanPools.size,
        top: ranked
          .slice(0, 5)
          .map(
            (r) =>
              `${r.pool.tokenXSymbol ?? "?"}/${r.pool.tokenYSymbol ?? "?"} ${r.feeAprPct.toFixed(1)}%APR`,
          )
          .join(", "),
      });
    });

  // ─── Launch-mode radar refresh ─────────────────────────────────────────
  // When LAUNCH_SCAN_ENABLED, re-runs the launch gate on
  // LAUNCH_SCAN_REFRESH_INTERVAL_MS (clamped to >= 10s): fetch the hot-pool
  // shortlist (sorted by 24h fee/TVL ratio desc), gate it by age / TVL band /
  // 1h volume / base fee / bin step / token safety, and log the top-K radar
  // (fee yield, 1h volume, age). Discovery + screening ONLY — v1 wires no
  // execution lane. Every failure path fails open and the default
  // (launchScanEnabled=false) path is behavior-identical.
  let lastLaunchScanAt = 0;
  const refreshLaunchScan = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (config.launchScanEnabled !== true) return;
      if (adapter.discoverHotPools === undefined) {
        logger.warn("Launch radar: adapter does not expose discoverHotPools — disabled");
        return;
      }
      const intervalMs = Math.max(config.launchScanRefreshIntervalMs ?? 120_000, 10_000);
      if (now - lastLaunchScanAt < intervalMs) return;
      lastLaunchScanAt = now;
      const discovered = yield* adapter.discoverHotPools(
        resolveLaunchUniverseFetchSize(config.launchScanUniverseSize, config.launchScanTopK),
      );
      function handleEmptyLaunchUniverse(): void {
        logger.warn("Launch radar: hot-pool fetch returned nothing");
        // Fail closed for new launch entries (issue #201 review P2): the
        // executable snapshot could not be refreshed — a stale set must not
        // keep pools executable past their launch age or after they lose the
        // launch gate's base-fee/volume/token-safety qualifications (those
        // predicates are not rechecked by the per-pool decision chain).
        launchRankedByAddress = new Map();
        if (config.launchExecutionEnabled === true) {
          launchScanPools.clear();
        }
      }

      if (discovered.length === 0) {
        handleEmptyLaunchUniverse();
        return;
      }
      // BR22: launch-radar rows are also Data API pool objects — cache them
      // with the tight launch-refresh staleness bound so positionless launch
      // pools reuse the row instead of issuing per-pool detail GETs every
      // scan cycle. Held positions still bypass the cache and fetch fresh.
      discoveredStatsCache.replaceSource("launch", discovered, now, intervalMs);
      const gateResult = gateAndRankLaunchPools(discovered, launchGateConfig(config, now));
      launchRankedByAddress = new Map(gateResult.ranked.map((r) => [r.pool.address, r]));
      // The radar's observable answer to "why nothing admitted": top
      // rejection reasons with counts. A 100%-rejection universe is
      // diagnosable (age cap vs TVL cap vs token-safety floor) instead of a
      // black box.
      const rejections = summarizeLaunchRejections(gateResult.rejected);
      if (gateResult.ranked.length === 0) {
        logger.info("Launch radar: nothing admitted", {
          universe: discovered.length,
          rejections,
        });
      }
      // v2 execution lane: the admitted radar set becomes the executable
      // launch pool set, bounded to the top-K by fee yield so the per-cycle
      // RPC/decision cost stays proportional to LAUNCH_SCAN_TOP_K, not the
      // full admitted universe. Only when BOTH flags are on — the v1
      // radar-only path leaves launchScanPools empty and behavior-identical.
      function admitLaunchExecutionPools(
        ranked: ReadonlyArray<{ readonly pool: { readonly address: string } }>,
      ): void {
        if (config.launchExecutionEnabled !== true) return;
        launchScanPools.clear();
        for (const r of ranked.slice(0, config.launchScanTopK ?? 30)) {
          launchScanPools.add(r.pool.address);
        }
      }

      admitLaunchExecutionPools(gateResult.ranked);
      yield* refreshWashEvidence(config, adapter, gateResult.ranked, washEvidenceByPool);
      logger.info("Launch radar", {
        universe: discovered.length,
        admitted: gateResult.ranked.length,
        rejected: discovered.length - gateResult.ranked.length,
        rejections,
        top: gateResult.ranked.slice(0, config.launchScanTopK ?? 30).map((r) => {
          const evidence = washEvidenceByPool.get(r.pool.address);
          return {
            address: r.pool.address,
            pool: `${r.pool.tokenXSymbol ?? "?"}/${r.pool.tokenYSymbol ?? "?"}`,
            feeYield1hPct: r.feeYield1hPct,
            feeYieldWindows: r.pool.feeYieldWindows,
            volumeWindows: r.pool.volumeWindows,
            volume1hUsd: r.volume1hUsd,
            ageHours:
              r.pool.createdAtMs === undefined
                ? null
                : Math.max(0, (now - r.pool.createdAtMs) / 3_600_000),
            ...(evidence !== undefined
              ? {
                  wash: {
                    suspicious: evidence.suspicious,
                    reason: evidence.reason,
                    distinctPayers: evidence.distinctPayers,
                    tradeCount: evidence.tradeCount,
                    uniquePayerRate: evidence.uniquePayerRate,
                    txsPerSecond: evidence.txsPerSecond,
                    feeCv: evidence.feeCv,
                  },
                }
              : undefined),
          };
        }),
      });
    });

  // ─── Raydium read-only observability radar ─────────────────────────────
  // When RAYDIUM_RADAR_ENABLED=true, periodically fetch top Raydium pools and
  // persist normalized observations in the isolated `raydium_pool_snapshots`
  // table. This is OBSERVABILITY ONLY: it never touches marketScanPools,
  // launchScanPools, poolsToScan, trackedPositions, risk, or execution.
  let lastRaydiumRadarAt = 0;
  const refreshRaydiumRadar = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (config.raydiumRadarEnabled !== true) return;
      if (raydiumMarketOption._tag !== "Some") {
        logger.warn("Raydium radar: service not provided — skipping read-only refresh");
        return;
      }
      const intervalMs = Math.max(config.raydiumRadarRefreshIntervalMs ?? 300_000, 10_000);
      if (now - lastRaydiumRadarAt < intervalMs) return;
      lastRaydiumRadarAt = now;
      const topK = Math.trunc(config.raydiumRadarTopK ?? 20);
      const pools = yield* raydiumMarketOption.value.getTopPools(topK, "all");
      if (pools.length === 0) {
        logger.warn("Raydium radar: no pools returned — keeping existing snapshots");
        return;
      }
      for (const pool of pools) {
        yield* db
          .saveRaydiumSnapshot(toRaydiumPoolSnapshot(pool))
          .pipe(Effect.catch(() => Effect.void));
      }
      logger.info("Raydium radar", {
        universe: pools.length,
        persisted: pools.length,
        venue: "raydium",
        top: pools.slice(0, 5).map((pool) => ({
          pool: pool.poolAddress,
          pair: pool.pairName,
          venue: pool.venue,
          tvlUsd: Math.round(pool.tvlUsd),
          volume24hUsd: Math.round(pool.volume24hUsd),
          fees24hUsd: Math.round(pool.fees24hUsd),
          feeAprPct: pool.feeAprPct,
          ageHours: pool.poolAgeHours,
        })),
      });
    });

  // ─── Raydium paper-only CLMM lane (simulation; NO live execution) ──────
  // Opt-in prototype guarded by BOTH RAYDIUM_PAPER_ENABLED=true and
  // PAPER_TRADING=true. Reads Raydium observations via the read-only service,
  // advances simulated positions in the isolated `raydium_paper_positions`
  // ledger, and never touches wallet, live adapter, Meteora positions, paper
  // cash, risk gates, or Meteora audit decisions.
  function resolveRaydiumPaperObservations(
    raydiumMarket: RaydiumMarketApi,
    existingPositions: ReadonlyArray<RaydiumPaperPositionRecord>,
    topK: number,
  ): Effect.Effect<ReadonlyArray<RaydiumPoolObservation>, never> {
    return Effect.gen(function* () {
      const topPools = yield* raydiumMarket.getTopPools(topK, "all");
      const observationsByPool = new Map(topPools.map((pool) => [pool.poolAddress, pool]));
      for (const position of existingPositions) {
        if (position.closedAt !== null || observationsByPool.has(position.poolAddress)) continue;
        const fresh = yield* raydiumMarket.getPool(position.poolAddress);
        if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
      }
      return [...observationsByPool.values()];
    });
  }

  function persistRaydiumPaperRows(
    rows: ReadonlyArray<RaydiumPaperPositionRecord>,
  ): Effect.Effect<
    { readonly saved: ReadonlyArray<RaydiumPaperPositionRecord>; readonly failed: number },
    never
  > {
    return Effect.gen(function* () {
      const saved: RaydiumPaperPositionRecord[] = [];
      let failed = 0;
      for (const row of rows) {
        const result = yield* Effect.result(db.saveRaydiumPaperPosition(row));
        if (result._tag === "Success") saved.push(row);
        else failed += 1;
      }
      if (failed > 0) {
        logger.warn("Raydium paper lane: failed to persist paper rows", {
          failed,
          total: rows.length,
        });
      }
      return { saved, failed };
    });
  }

  function logRaydiumPaperChanges(
    changes: ReturnType<typeof evaluateRaydiumPaperLane>,
    savedRows: ReadonlyArray<RaydiumPaperPositionRecord>,
    existingPositions: ReadonlyArray<RaydiumPaperPositionRecord>,
  ): void {
    const savedIds = new Set(savedRows.map((row) => row.positionId));
    const book = [
      ...existingPositions.filter((position) => !savedIds.has(position.positionId)),
      ...savedRows,
    ];
    const summary = summarizeRaydiumPaperBook(book);
    logger.info("Raydium paper", {
      opened: changes.openedPositions
        .filter((position) => savedIds.has(position.positionId))
        .map((position) => ({
          positionId: position.positionId,
          pool: position.poolAddress,
          pair: position.pairName,
          depositedUsd: position.depositedUsd,
          entryPriceNative: position.entryPriceNative,
          lowerPrice: position.lowerPrice,
          upperPrice: position.upperPrice,
        })),
      closed: changes.closed
        .filter((closed) => savedIds.has(closed.positionId))
        .map((closed) => ({
          positionId: closed.positionId,
          pool: closed.poolAddress,
          reason: closed.reason,
          realizedPnlUsd: closed.realizedPnlUsd,
          closeCostsUsd: closed.closeCostsUsd,
        })),
      summary: {
        openPositions: summary.openPositions,
        openUnrealizedPnlUsd: summary.openUnrealizedPnlUsd,
        realizedPnlUsd: summary.realizedPnlUsd,
      },
    });
  }

  let lastRaydiumPaperRefreshAt = 0;
  let raydiumPaperRefreshInFlight = false;
  const refreshRaydiumPaperLane = (now: number, intervalMs: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (raydiumMarketOption._tag !== "Some") return;
      const readResult = yield* Effect.result(db.getRaydiumPaperPositions());
      if (readResult._tag === "Failure") {
        // Never reset the book to empty on a read failure: that would restore
        // full virtual cash and free slots while real rows still exist.
        logger.warn("Raydium paper lane skipped: could not read paper book", {
          error: String(readResult.failure),
        });
        return;
      }
      const existingPositions = readResult.success;
      const topK = Math.trunc(config.raydiumPaperTopK ?? 20);
      const observations = yield* resolveRaydiumPaperObservations(
        raydiumMarketOption.value,
        existingPositions,
        topK,
      );
      if (observations.length === 0) {
        logger.warn(
          "Raydium paper lane: no observations returned — evaluating stored marks for exits only",
        );
      }
      const changes = evaluateRaydiumPaperLane({
        now,
        config: raydiumPaperConfigFrom(config, intervalMs),
        positions: existingPositions,
        observations,
      });
      // Persist closes before spending their released capacity on entries.
      // If any close write fails, the old open row still occupies a slot and
      // cash in the DB, so do not persist entries admitted on that capacity.
      const activeSaved = yield* persistRaydiumPaperRows(changes.activeUpdates);
      const closedSaved = yield* persistRaydiumPaperRows(changes.closedPositions);
      let openedSaved: ReadonlyArray<RaydiumPaperPositionRecord> = [];
      if (closedSaved.failed > 0) {
        if (changes.openedPositions.length > 0) {
          logger.warn("Raydium paper lane: skipping new entries because close persistence failed", {
            failedCloses: closedSaved.failed,
            skippedEntries: changes.openedPositions.length,
          });
        }
      } else {
        const result = yield* persistRaydiumPaperRows(changes.openedPositions);
        openedSaved = result.saved;
      }
      const savedRows = [...activeSaved.saved, ...closedSaved.saved, ...openedSaved];
      if (savedRows.length > 0) {
        logRaydiumPaperChanges(changes, savedRows, existingPositions);
      }
    });
  const scheduleRaydiumPaperRefresh = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (config.raydiumPaperEnabled !== true) return;
      if (raydiumPaperRefreshInFlight) return;
      const intervalMs = Math.max(config.raydiumPaperRefreshIntervalMs ?? 60_000, 10_000);
      if (now - lastRaydiumPaperRefreshAt < intervalMs) return;
      lastRaydiumPaperRefreshAt = now;
      if (config.paperTrading !== true) {
        logger.warn("Raydium paper lane skipped: PAPER_TRADING=false (paper-only prototype)");
        return;
      }
      // Registry guard: Raydium CLMM is paper-only by construction.
      assertVenueExecutionMode("raydium-clmm", true);
      if (raydiumMarketOption._tag !== "Some") {
        logger.warn("Raydium paper lane: service not provided — skipping");
        return;
      }
      raydiumPaperRefreshInFlight = true;
      const refresh = refreshRaydiumPaperLane(now, intervalMs).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            raydiumPaperRefreshInFlight = false;
          }),
        ),
      );
      yield* Effect.forkChild(refresh, { startImmediately: true });
    });

  // ─── Orca paper-only Whirlpool lane (simulation; NO live execution) ─────
  // Opt-in prototype guarded by BOTH ORCA_PAPER_ENABLED=true and
  // PAPER_TRADING=true. Reads Orca observations via the read-only service,
  // advances simulated positions in the isolated `orca_paper_positions`
  // ledger, and never touches wallet, live adapter, Meteora positions,
  // paper cash, risk gates, Meteora audit decisions, or the Raydium book.
  function resolveOrcaPaperObservations(
    orcaMarket: OrcaMarketApi,
    existingPositions: ReadonlyArray<OrcaPaperPositionRecord>,
    topK: number,
  ): Effect.Effect<ReadonlyArray<OrcaPoolObservation>, never> {
    return Effect.gen(function* () {
      const observationsByPool = new Map<string, OrcaPoolObservation>();
      const configuredPools = config.orcaPaperPools ?? [];
      if (configuredPools.length > 0) {
        for (const poolAddress of configuredPools) {
          const fresh = yield* orcaMarket.getPool(poolAddress);
          if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
        }
      } else {
        const topPools = yield* orcaMarket.getTopPools(topK);
        for (const pool of topPools) observationsByPool.set(pool.poolAddress, pool);
      }
      for (const position of existingPositions) {
        if (position.closedAt !== null || observationsByPool.has(position.poolAddress)) continue;
        const fresh = yield* orcaMarket.getPool(position.poolAddress);
        if (fresh !== null) observationsByPool.set(fresh.poolAddress, fresh);
      }
      return [...observationsByPool.values()];
    });
  }

  function persistOrcaPaperRows(
    rows: ReadonlyArray<OrcaPaperPositionRecord>,
  ): Effect.Effect<
    { readonly saved: ReadonlyArray<OrcaPaperPositionRecord>; readonly failed: number },
    never
  > {
    return Effect.gen(function* () {
      const saved: OrcaPaperPositionRecord[] = [];
      let failed = 0;
      for (const row of rows) {
        const result = yield* Effect.result(db.saveOrcaPaperPosition(row));
        if (result._tag === "Success") saved.push(row);
        else failed += 1;
      }
      if (failed > 0) {
        logger.warn("Orca paper lane: failed to persist paper rows", {
          failed,
          total: rows.length,
        });
      }
      return { saved, failed };
    });
  }

  function logOrcaPaperChanges(
    changes: ReturnType<typeof evaluateOrcaPaperLane>,
    savedRows: ReadonlyArray<OrcaPaperPositionRecord>,
    existingPositions: ReadonlyArray<OrcaPaperPositionRecord>,
  ): void {
    const savedIds = new Set(savedRows.map((row) => row.positionId));
    const book = [
      ...existingPositions.filter((position) => !savedIds.has(position.positionId)),
      ...savedRows,
    ];
    const summary = summarizeOrcaPaperBook(book);
    logger.info("Orca paper", {
      opened: changes.openedPositions
        .filter((position) => savedIds.has(position.positionId))
        .map((position) => ({
          positionId: position.positionId,
          pool: position.poolAddress,
          pair: position.pairName,
          depositedUsd: position.depositedUsd,
          entryPriceNative: position.entryPriceNative,
        })),
      closed: changes.closed
        .filter((closed) => savedIds.has(closed.positionId))
        .map((closed) => ({
          positionId: closed.positionId,
          pool: closed.poolAddress,
          reason: closed.reason,
          realizedPnlUsd: closed.realizedPnlUsd,
          closeCostsUsd: closed.closeCostsUsd,
        })),
      summary: {
        openPositions: summary.openPositions,
        openUnrealizedPnlUsd: summary.openUnrealizedPnlUsd,
        realizedPnlUsd: summary.realizedPnlUsd,
      },
    });
  }

  let lastOrcaPaperRefreshAt = 0;
  let orcaPaperRefreshInFlight = false;
  const refreshOrcaPaperLane = (now: number, intervalMs: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (orcaMarketOption._tag !== "Some") return;
      const readResult = yield* Effect.result(db.getOrcaPaperPositions());
      if (readResult._tag === "Failure") {
        // Never reset the book to empty on a read failure: that would restore
        // full virtual cash and free slots while real rows still exist.
        logger.warn("Orca paper lane skipped: could not read paper book", {
          error: String(readResult.failure),
        });
        return;
      }
      const existingPositions = readResult.success;
      const topK = Math.trunc(config.orcaPaperTopK ?? 20);
      const observations = yield* resolveOrcaPaperObservations(
        orcaMarketOption.value,
        existingPositions,
        topK,
      );
      if (observations.length === 0) {
        logger.warn(
          "Orca paper lane: no observations returned — evaluating stored marks for exits only",
        );
      }
      const changes = evaluateOrcaPaperLane({
        now,
        config: orcaPaperConfigFrom(config, intervalMs),
        positions: existingPositions,
        observations,
      });
      // Persist closes before spending their released capacity on entries.
      // If any close write fails, the old open row still occupies a slot and
      // cash in the DB, so do not persist entries admitted on that capacity.
      const activeSaved = yield* persistOrcaPaperRows(changes.activeUpdates);
      const closedSaved = yield* persistOrcaPaperRows(changes.closedPositions);
      let openedSaved: ReadonlyArray<OrcaPaperPositionRecord> = [];
      if (closedSaved.failed > 0) {
        if (changes.openedPositions.length > 0) {
          logger.warn("Orca paper lane: skipping new entries because close persistence failed", {
            failedCloses: closedSaved.failed,
            skippedEntries: changes.openedPositions.length,
          });
        }
      } else {
        const result = yield* persistOrcaPaperRows(changes.openedPositions);
        openedSaved = result.saved;
      }
      const savedRows = [...activeSaved.saved, ...closedSaved.saved, ...openedSaved];
      if (savedRows.length > 0) {
        logOrcaPaperChanges(changes, savedRows, existingPositions);
      }
    });
  const scheduleOrcaPaperRefresh = (now: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (config.orcaPaperEnabled !== true) return;
      if (orcaPaperRefreshInFlight) return;
      const intervalMs = Math.max(config.orcaPaperRefreshIntervalMs ?? 60_000, 10_000);
      if (now - lastOrcaPaperRefreshAt < intervalMs) return;
      lastOrcaPaperRefreshAt = now;
      if (config.paperTrading !== true) {
        logger.warn("Orca paper lane skipped: PAPER_TRADING=false (paper-only prototype)");
        return;
      }
      // Registry guard: Orca Whirlpool is paper-only by construction.
      assertVenueExecutionMode("orca-whirlpool", true);
      if (orcaMarketOption._tag !== "Some") {
        logger.warn("Orca paper lane: service not provided — skipping");
        return;
      }
      orcaPaperRefreshInFlight = true;
      const refresh = refreshOrcaPaperLane(now, intervalMs).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            orcaPaperRefreshInFlight = false;
          }),
        ),
      );
      yield* Effect.forkChild(refresh, { startImmediately: true });
    });

  // Daily retention block shared by finalizing cycles and the empty-scan
  // early return. Prunes expired memories, both snapshot tables (Meteora +
  // isolated Raydium), and old audit rows at most once per day.
  const runDueSnapshotRetention = (nowForPrune: number): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (nowForPrune - lastSnapshotPruneAt <= SNAPSHOT_PRUNE_INTERVAL_MS) return;
      lastSnapshotPruneAt = nowForPrune;
      yield* memory.pruneExpired().pipe(Effect.catch(() => Effect.void));
      const cutoff = nowForPrune - config.snapshotRetentionDays * 86_400_000;
      const pruned = yield* db.pruneSnapshots(cutoff).pipe(Effect.catch(() => Effect.succeed(0)));
      if (pruned > 0) {
        console.info("[snapshot-retention] Pruned old pool snapshots", {
          pruned,
          retentionDays: config.snapshotRetentionDays,
        });
      }
      const auditRetentionDays = config.auditRetentionDays ?? 30;
      const auditCutoff = nowForPrune - auditRetentionDays * 86_400_000;
      const auditPruned = yield* db
        .pruneAudit(auditCutoff)
        .pipe(Effect.catch(() => Effect.succeed(0)));
      if (auditPruned > 0) {
        console.info("[audit-retention] Pruned old audit decisions", {
          pruned: auditPruned,
          retentionDays: auditRetentionDays,
        });
      }
      const signalRetentionDays = config.signalSnapshotRetentionDays ?? 30;
      const signalCutoff = nowForPrune - signalRetentionDays * 86_400_000;
      const signalPruned = yield* db
        .pruneSignalSnapshots(signalCutoff)
        .pipe(Effect.catch(() => Effect.succeed(0)));
      if (signalPruned > 0) {
        console.info("[signal-retention] Pruned old signal snapshots", {
          pruned: signalPruned,
          retentionDays: signalRetentionDays,
        });
      }
      yield* db.runLifecycleMaintenance().pipe(Effect.catch(() => Effect.void));
    });

  // ─── Rotation metrics (session-scoped) ─────────────────────────────────
  // Counters since process start for the high-frequency-rotation profile:
  // ENTER/EXIT executions and the average age of tracked positions. Logged
  // at the end of every cycle so throughput is measurable, not guessed.
  let sessionEntriesExecuted = 0;
  let sessionExitsExecuted = 0;

  // ─── Scan cycle ────────────────────────────────────────────────────────

  /** Once-per-cycle closed-ledger snapshot for the PnL guards (fail-open read). */
  function readClosedLedgerForCycle(): Effect.Effect<
    Effect.Success<ReturnType<typeof db.getClosedPositions>>,
    never
  > {
    // AX-PERF: the full closed ledger (unbounded history, ~40 cols/row) is
    // fetched only for the pool-local PnL kill switches, which genuinely
    // need per-pool history. The rolling halt reads its newest-window
    // realizations directly in SQL (getRecentClosedRealizations). A read
    // failure fails open here; it must not prevent existing positions from
    // reaching EXIT evaluation.
    const needsClosedLedger =
      (config.poolPnlKillSwitchEnabled ?? false) ||
      (config.poolPnlKillSwitchMaxConsecLosses ?? 0) > 0;
    if (!needsClosedLedger) return Effect.succeed([]);
    return db.getClosedPositions().pipe(Effect.catch(() => Effect.succeed([])));
  }

  // ── Regime gate: once-per-cycle herding assessment ──────────────────
  // ORCA (arXiv:2604.17251): systemic stress shows up as cross-asset
  // correlation collapse into lockstep BEFORE price indicators react.
  // Computed from the in-memory per-pool bin history (bin ids map
  // monotonically to price, so deltaBins × ln(1+binStep/1e4) is the
  // per-cycle return — no oracle needed). Advisory-only: an unknown or
  // sub-threshold regime changes nothing; a herding regime blocks NEW
  // ENTERs for THIS cycle only (exits are never touched). Fail-open by
  // construction: too few comparable pools → known:false → no block.
  function assessCycleHerding(): void {
    cycleHerdingBlock = false;
    if (config.regimeHerdingGateEnabled === true) {
      const seriesByPool = new Map<string, ReturnSeries>();
      for (const [addr, bins] of binHistory) {
        const bs = binStepByAddress.get(addr) ?? 0;
        if (!Number.isFinite(bs) || bs <= 0 || bins.length < 2) continue;
        const factor = Math.log(1 + bs / 10_000);
        seriesByPool.set(
          addr,
          bins.slice(1).map((b, i) => (b - bins[i]!) * factor),
        );
      }
      // The bin-history ring caps at max(VOLATILITY_LOOKBACK_SNAPSHOTS,
      // OOR_RECOVERY_LOOKBACK_CYCLES, 2) entries = cap−1 return points per
      // pool. Derive the minimum from the REAL cap — demanding more points
      // than the ring can ever hold would keep the assessment permanently
      // unknown (silent fail-open dead code). Floor 6: fewer points make
      // pairwise correlation noise; below that stay unknown instead.
      const herdingMinPoints = Math.min(12, Math.max(6, binHistoryCap - 1));
      const herding = assessHerding(seriesByPool, { minPoints: herdingMinPoints });
      cycleHerdingBlock =
        herding.known &&
        herdingBlocksEntry(herding, {
          edgeDensityThreshold: config.regimeHerdingEdgeThreshold,
          meanCorrThreshold: config.regimeHerdingCorrThreshold,
        });
      if (herding.known) {
        console.info(
          `[regime-gate] herding known: pairs=${herding.pairCount} meanCorr=${herding.meanCorrelation.toFixed(3)} edgeDensity=${herding.edgeDensity.toFixed(2)} block=${cycleHerdingBlock}`,
        );
      }
    }
  }

  // Rolling realized-PnL loss halt (REALIZED_PNL_HALT_*): computed ONCE per
  // cycle from the closed-position ledger so a single cycle shares one
  // consistent verdict across every ENTER lane (the risk gate consumes it
  // for normal/market/runner/launch/idle-redeploy/fallen-angel/proposals).
  // The anti-bleed breaker for churn lanes that burn swap/spread cost + IL
  // faster than fee capture. Recomputed next cycle → auto-lifts when the
  // strategy nets back above the threshold. Fail-open on a DB read failure
  // (leaves the flag false — no unexpected freeze) with a warning.
  //
  // Operator override (`prism resume --pnl-halt`): a persisted baseline
  // timestamp excludes closes at/before it from the window, so a halt that
  // deadlocked at 0 open positions (no new closes can net it back up) lifts
  // immediately and only fresh post-override losses can re-arm it. A missing
  // or unreadable baseline fails open to the legacy whole-ledger window.
  function evaluateCycleRealizedPnlHalt(): Effect.Effect<boolean, never> {
    if (!(config.realizedPnLHaltEnabled ?? false)) return Effect.succeed(false);
    return Effect.gen(function* () {
      const rawOverride = yield* db
        .getMetadata(REALIZED_PNL_HALT_OVERRIDE_METADATA_KEY)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const sinceClosedAtMs = parseRealizedPnlHaltOverrideBaseline(rawOverride);
      // AX-R denomination switch: a negative SOL threshold sums SOL-denominated
      // closes instead of USD (SOL beta never trips/clears the halt); 0 keeps
      // the USD path byte-identical.
      const solThreshold = config.realizedPnLHaltThresholdSol ?? 0;
      const useSol = solThreshold < 0;
      const haltWindow = config.realizedPnLHaltWindow ?? 100;
      // AX-PERF: newest-window known realizations from SQL (baseline +
      // null/finite filtering SQL-side, identical ordering semantics);
      // the JS rolling functions re-apply the same filters idempotently.
      const closesForHalt = yield* db
        .getRecentClosedRealizations({ limit: haltWindow, useSol, sinceClosedAtMs })
        .pipe(Effect.catch(() => Effect.succeed([])));
      const halted = useSol
        ? rollingRealizedPnlHaltSignalSol(closesForHalt, haltWindow, solThreshold, {
            sinceClosedAtMs,
          })
        : rollingRealizedPnlHaltSignal(
            closesForHalt,
            haltWindow,
            config.realizedPnLHaltThresholdUsd ?? -20,
            { sinceClosedAtMs },
          );
      if (halted) {
        const thresholdText = useSol
          ? `${solThreshold.toFixed(4)} SOL`
          : `$${(config.realizedPnLHaltThresholdUsd ?? -20).toFixed(0)}`;
        console.warn(
          `[rolling-pnl-halt] trailing realized PnL across last ${haltWindow} closes < ${thresholdText} — pausing new ENTERs; EXIT/REBALANCE remain free${sinceClosedAtMs !== undefined ? ` (post-override window since ${new Date(sinceClosedAtMs).toISOString()})` : ""}`,
        );
      }
      return halted;
    });
  }

  // Pool-local realized-PnL kill switch. This only arms a persisted
  // ENTER cooldown; open positions remain in the active scan set and
  // continue through the normal EXIT/REBALANCE path. The latest position
  // id is included in the reason so an expired cooldown is not repeatedly
  // re-armed from the exact same stale ledger observation.
  function runPoolPnlKillSwitch(
    closedPositionsForCycle: Effect.Success<ReturnType<typeof db.getClosedPositions>>,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      if (config.poolPnlKillSwitchEnabled ?? false) {
        yield* armTrailingPnlCooldowns({
          db,
          closedPositions: closedPositionsForCycle,
          minClosedPositions: config.poolPnlKillSwitchMinClosedPositions ?? 10,
          thresholdUsd: config.poolPnlKillSwitchThresholdUsd ?? -15,
          cooldownMs: config.poolPnlKillSwitchCooldownMs ?? 48 * 60 * 60 * 1000,
        });
      }
      const maxConsecLosses = config.poolPnlKillSwitchMaxConsecLosses ?? 0;
      if (maxConsecLosses > 0) {
        yield* armConsecutiveLossCooldowns({
          db,
          closedPositions: closedPositionsForCycle,
          maxConsecLosses,
          cooldownMs:
            config.poolPnlKillSwitchConsecCooldownMs ??
            config.poolPnlKillSwitchCooldownMs ??
            48 * 60 * 60 * 1000,
        });
      }
    });
  }

  /** Autonomous settlement phase: orphan sweep, job processing, overdue pause.
   * Returns the oldest stuck-settlement age for the cycle safety evaluation. */
  function runCycleSettlementPhase(): Effect.Effect<number, never> {
    if (!autonomousExecution) return Effect.succeed(0);
    // Live close costs the settlement finalize debits (gas + claim txs). Built
    // once here so the generator keeps its complexity budget.
    const settlementCloseCosts = {
      ...(config.harvestTxCostUsdEst !== undefined
        ? { liveCloseTxCostUsd: config.harvestTxCostUsdEst }
        : undefined),
      ...(config.feeCaptureHarvestCostUsd !== undefined
        ? { liveClaimTxCostUsd: config.feeCaptureHarvestCostUsd }
        : undefined),
    };
    return Effect.gen(function* () {
      const settlementNow = Date.now();
      const settlementJobs: SettlementJobRecord[] = [
        ...(yield* db
          .listSettlementJobs(
            autonomousExecution.walletAddress,
            autonomousExecution.agentInstanceId,
          )
          .pipe(Effect.catch(() => Effect.succeed([])))),
      ];
      // Issue #166: sweep wallet tokens with no backing position or active
      // settlement job into fresh sell jobs, so a stranded token gets
      // re-queued automatically. New jobs process this cycle.
      if (autonomousExecution.mode !== "shadow") {
        const orphanJobs = yield* sweepOrphanSettlements({
          adapter,
          db,
          walletAddress: autonomousExecution.walletAddress,
          agentInstanceId: autonomousExecution.agentInstanceId,
          settlementMaxPendingMs: autonomousExecution.settlementMaxPendingMs,
          settlementDustUsd: autonomousExecution.settlementDustUsd,
          now: settlementNow,
          stablecoinMints: config.stablecoinMints,
        });
        const persistedOrphanJobs = yield* persistSweptSettlementJobs(db, orphanJobs);
        settlementJobs.push(...persistedOrphanJobs);
      }
      const processedJobs = yield* processSettlementJobs({
        adapter,
        db,
        jobs: settlementJobs,
        mode: autonomousExecution.mode,
        now: settlementNow,
        maxSwapSlippageBps: config.maxSwapSlippageBps,
        settlementMaxImpactPct: config.settlementMaxImpactPct,
        settlementDustUsd: autonomousExecution.settlementDustUsd,
        // AX-R: exit SOL price for the settlement-fill realized twin.
        solPriceUsd: entrySolPriceUsd > 0 ? entrySolPriceUsd : config.solPriceUsd,
        ...settlementCloseCosts,
      });
      // Issue #196 (clock skew): evaluate the overdue age against the SAME
      // clock the retry scheduling used (settlementNow) — a retry stamped
      // this cycle must never read as already-past against a fresher clock.
      const oldestSettlementAgeMs = oldestActiveSettlementAgeMs(
        processedJobs,
        settlementNow,
        config.settlementMaxPendingMs,
      );
      const pauseAction = settlementOverduePauseAction({
        oldestStuckAgeMs: oldestSettlementAgeMs,
        settlementMaxPendingMs: config.settlementMaxPendingMs,
        activePauseReason: activeSafetyPause?.reason ?? null,
        activePauseResolved: activeSafetyPause === null || activeSafetyPause.resolvedAt !== null,
      });
      if (pauseAction.kind === "arm") {
        activeSafetyPause = {
          walletAddress: autonomousExecution.walletAddress,
          agentInstanceId: autonomousExecution.agentInstanceId,
          reason: "settlement_overdue",
          triggeredAt: settlementNow,
          resolvedAt: null,
        };
        yield* db.saveSafetyPause(activeSafetyPause).pipe(Effect.catch(() => Effect.void));
      } else if (pauseAction.kind === "resolve" && activeSafetyPause !== null) {
        // Issue #166/#196: a settlement_overdue pause must not outlive the
        // settlements that raised it — auto-resolve once nothing is in
        // flight or every job is still progressing per policy.
        activeSafetyPause = { ...activeSafetyPause, resolvedAt: settlementNow };
        yield* db.saveSafetyPause(activeSafetyPause).pipe(Effect.catch(() => Effect.void));
      }
      activeSafetyPause = yield* db
        .getSafetyPause(autonomousExecution.walletAddress, autonomousExecution.agentInstanceId)
        .pipe(Effect.catch(() => Effect.succeed(activeSafetyPause)));
      return oldestSettlementAgeMs;
    });
  }

  /**
   * Periodic + post-settlement empty-ATA rent reclaim sweep. Live-only
   * (paper mode no-op), fail-open, never touches trading PnL/loss halts.
   * Runs once per scan cycle after the settlement phase.
   */
  function maybeReclaimEmptyAtaRent(): Effect.Effect<void, never> {
    const reclaim = adapter.reclaimAtaRent;
    if (reclaim === undefined) return Effect.void;
    if (config.paperTrading === true) return Effect.void;
    if (config.ataRentReclaimEnabled === false) return Effect.void;
    return reclaim().pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (!result.skipped && result.reclaimedAccounts.length > 0) {
            logger.info("empty-ATA rent reclaim sweep complete", {
              accounts: result.reclaimedAccounts.length,
              batches: result.batchCount,
              lamportsReclaimed: result.reclaimedLamports,
              txSignatures: result.txSignatures,
            });
          }
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          logger.warn("empty-ATA rent reclaim sweep failed (fail-open)", {
            error: String(cause),
          });
        }),
      ),
      Effect.asVoid,
    );
  }

  // Issue #182: an armed execution_failures pause must not outlive the
  // failure spike that raised it. Runs at the TOP of the cycle, before
  // any pool is decided — a resolved latch must not block the very cycle
  // that clears it. `prism resume` remains an operator override.
  function resolveCycleExecutionFailuresPause(): Effect.Effect<void, never> {
    const pause = activeSafetyPause;
    if (
      autonomousExecution &&
      pause !== null &&
      pause.resolvedAt === null &&
      pause.reason === "execution_failures" &&
      shouldAutoResolveExecutionFailuresPause({
        mode: autonomousExecution.mode,
        consecutiveExecutionFailures,
        maxConsecutiveExecutionFailures: config.maxConsecutiveExecutionFailures,
      })
    ) {
      return Effect.gen(function* () {
        activeSafetyPause = { ...pause, resolvedAt: Date.now() };
        yield* db.saveSafetyPause(activeSafetyPause).pipe(Effect.catch(() => Effect.void));
      });
    }
    return Effect.void;
  }

  // A latched `core_data_unavailable` pause must not outlive the outage that
  // raised it: it has no other resolver, so a single all-pools-failed cycle
  // (RPC outage, rate-limit ban) used to block ENTER/REBALANCE until an
  // operator ran `prism resume`. Mode-aware, like the execution-failures
  // resolver — but evaluated at the cycle TAIL, right after the failure
  // counter is recomputed, because the resolver needs two facts only the
  // finished cycle has: the fresh counter and whether the cycle actually
  // scanned anything. Clearing on an empty scan set would un-pause the agent
  // during an ongoing outage that produced no pools to fail.
  function resolveCycleCoreDataPause(poolsScannedThisCycle: number): Effect.Effect<void, never> {
    const pause = activeSafetyPause;
    if (
      autonomousExecution &&
      pause !== null &&
      pause.resolvedAt === null &&
      pause.reason === "core_data_unavailable" &&
      shouldAutoResolveCoreDataPause({
        mode: autonomousExecution.mode,
        consecutiveCoreDataFailures,
        poolsScannedThisCycle,
      })
    ) {
      return Effect.gen(function* () {
        activeSafetyPause = { ...pause, resolvedAt: Date.now() };
        yield* db.saveSafetyPause(activeSafetyPause).pipe(Effect.catch(() => Effect.void));
      });
    }
    return Effect.void;
  }

  /** True when the engine is configured to source pools from somewhere. */
  function expectsPoolsToScan(): boolean {
    return (
      config.watchlistPools.length > 0 ||
      config.marketScanEnabled === true ||
      config.enablePoolDiscovery === true ||
      config.autonomousTokenMode !== "off"
    );
  }

  /**
   * Core-data accounting for one cycle: advance the consecutive-failure
   * counter, then resolve or arm the `core_data_unavailable` pause.
   *
   * Called from BOTH cycle paths. A cycle that scans nothing returns before
   * `finalizeScanCycle`, so the counter was never advanced for the one outage
   * shape it exists to catch — discovery returning no pools at all. The pause
   * it arms blocks only ENTER/REBALANCE; EXIT stays free.
   */
  function accountCoreDataAvailability(
    poolsScanned: number,
    expectedPools: number,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      consecutiveCoreDataFailures = updateCoreDataFailureCounter(
        consecutiveCoreDataFailures,
        poolsScanned,
        coreDataFailuresThisCycle,
        expectedPools,
      );
      yield* resolveCycleCoreDataPause(poolsScanned);
      if (
        autonomousExecution &&
        !isSafetyPauseArmed(activeSafetyPause) &&
        consecutiveCoreDataFailures >= CORE_DATA_PAUSE_FAILURE_THRESHOLD
      ) {
        activeSafetyPause = {
          walletAddress: autonomousExecution.walletAddress,
          agentInstanceId: autonomousExecution.agentInstanceId,
          reason: "core_data_unavailable",
          triggeredAt: Date.now(),
          resolvedAt: null,
        };
        yield* db.saveSafetyPause(activeSafetyPause).pipe(Effect.catch(() => Effect.void));
      }
    });
  }

  function solEquityTracksEnabled(): boolean {
    return (
      config.solDailyDrawdownTelemetryEnabled === true || config.solDailyDrawdownEnabled === true
    );
  }

  function effectiveSolPriceForEquity(): number | null {
    return cycleWalletValuationMeasured ? cycleSolPriceUsdForEquity : null;
  }

  function readLiveSolPriceForEquity(): Effect.Effect<number | null, never> {
    return adapter.getTokenPrices([SOL_MINT], { useFallback: false }).pipe(
      Effect.map((prices) => solPriceOrNull(prices[SOL_MINT])),
      Effect.catch(() => Effect.succeed(null)),
    );
  }

  /**
   * One coherent wallet valuation for SOL conversion: USD wallet balance and
   * live SOL price from the same cached wallet snapshot observation. The live
   * adapter provides getWalletValuation; legacy test doubles fall back to the
   * two reads (never production).
   */
  function readCoherentLiveWalletValuation(): Effect.Effect<
    { readonly walletBalanceUsd: number; readonly solPriceUsd: number | null },
    Error
  > {
    if (adapter.getWalletValuation !== undefined) return adapter.getWalletValuation();
    return Effect.gen(function* () {
      const walletBalanceUsd = yield* adapter.getWalletBalanceUsd();
      const solPriceUsd = solEquityTracksEnabled() ? yield* readLiveSolPriceForEquity() : null;
      return { walletBalanceUsd, solPriceUsd };
    });
  }

  function markWalletValuationMeasured(walletBalanceUsd: number, solPriceUsd: number | null): void {
    lastWalletBalanceUsd = walletBalanceUsd;
    cycleWalletValuationMeasured = true;
    cycleSolPriceUsdForEquity = solEquityTracksEnabled() ? solPriceUsd : null;
  }

  function markWalletValuationUnmeasured(): void {
    cycleWalletValuationMeasured = false;
    cycleSolPriceUsdForEquity = null;
  }

  function readLiveCycleWalletValuation(): Effect.Effect<
    {
      readonly walletBalanceUsd: number;
      readonly solPriceUsd: number | null;
      readonly measured: boolean;
    },
    never
  > {
    let walletDegradationWarned = false;
    return readCoherentLiveWalletValuation().pipe(
      Effect.map((value) => ({ ...value, measured: true as const })),
      Effect.catch((err) => {
        // Live degradation only: a transient wallet read must never fail a pool
        // or blank a cycle's screening. Reuse the last known value (stale) and
        // warn once for this cycle; the SOL side stays unknown because an
        // unmeasured/stale balance must never seed or move the SOL baseline.
        if (!walletDegradationWarned) {
          walletDegradationWarned = true;
          console.error("Live wallet balance unavailable; reusing last known value", {
            error: String(err),
          });
        }
        return Effect.succeed({
          walletBalanceUsd: lastWalletBalanceUsd,
          solPriceUsd: null,
          measured: false as const,
        });
      }),
    );
  }

  function reconcileCycleWalletBalance(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      markWalletValuationUnmeasured();
      if (adapter.hasWallet() && !config.paperTrading) {
        const valuation = yield* readLiveCycleWalletValuation();
        if (valuation.measured) {
          walletEverReadSuccessfully = true;
          markWalletValuationMeasured(valuation.walletBalanceUsd, valuation.solPriceUsd);
        }
        return;
      }
      lastWalletBalanceUsd = config.paperTrading
        ? Math.max(paperCashUsd, 0)
        : config.paperPortfolioUsd;
      if (!config.paperTrading) return;
      cycleWalletValuationMeasured = true;
      cycleSolPriceUsdForEquity = solEquityTracksEnabled()
        ? yield* readLiveSolPriceForEquity()
        : null;
    });
  }

  function applyRefreshedWalletValuation(refreshed: {
    readonly walletBalanceUsd: number;
    readonly solPriceUsd: number | null;
    readonly measured: boolean;
  }): void {
    if (refreshed.measured) {
      markWalletValuationMeasured(refreshed.walletBalanceUsd, refreshed.solPriceUsd);
    } else {
      markWalletValuationUnmeasured();
    }
  }

  function refreshWalletAfterIdleRedeployEntry(poolAddress: string): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const refreshed = yield* readCoherentLiveWalletValuation().pipe(
        Effect.map((value) => ({ ...value, measured: true as const })),
        Effect.catch(() => {
          liveEntriesBlockedRestOfCycle = true;
          idleRedeployLogger.warn(
            "Wallet balance refresh failed after live idle-redeploy entry — blocking further entries this cycle",
            { pool: poolAddress },
          );
          return Effect.succeed({
            walletBalanceUsd: lastWalletBalanceUsd,
            solPriceUsd: null,
            measured: false as const,
          });
        }),
      );
      applyRefreshedWalletValuation(refreshed);
    });
  }

  // Single chain reconciliation of the wallet value for this cycle. Read
  // ONCE here and reuse for every pool's risk/sizing context — a per-pool
  // read both wasted RPC and let a transient failure blank individual
  // pools. Paper mode (and walletless live) uses the configured paper
  // portfolio as the single source of truth.
  function reconcileCycleWallet(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      // Fresh cycle: a previous cycle's blocked-entry state must not leak in.
      liveEntriesBlockedRestOfCycle = false;
      yield* reconcileCycleWalletBalance();
      // Entry-cap diagnostic (config × live/paper equity): warn once per
      // distinct conflict state when MIN_ENTRY_SIZE_USD is unreachable under
      // the configured ceiling or per-pool allocation cap.
      const openValueUsd = Array.from(trackedPositions.values()).reduce(
        (sum, pos) => sum + pos.currentValueUsd,
        0,
      );
      const cycleEquityUsd = Math.max(lastWalletBalanceUsd, 0) + openValueUsd;
      const entryCapConflicts = diagnoseEntryCapConflicts({
        entrySizeFloorUsd: config.entrySizeFloorUsd,
        minEntrySizeUsd: config.minEntrySizeUsd,
        minEntrySizePct: config.minEntrySizePct,
        maxOpenPositions: config.maxOpenPositions,
        maxEntrySizeUsd: config.maxEntrySizeUsd,
        maxEntrySizePct: config.maxEntrySizePct,
        maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
        equityUsd: cycleEquityUsd,
        hotWindowEnabled: config.hotWindowEnabled,
        hotWindowEntrySizeUsd: config.hotWindowEntrySizeUsd,
        hotWindowMinSharePct: config.hotWindowMinSharePct,
        hotWindowMaxSharePct: config.hotWindowMaxSharePct,
        hotWindowMinPoolTvlUsd: config.hotWindowMinPoolTvlUsd,
        hotWindowMaxPoolTvlUsd: config.hotWindowMaxPoolTvlUsd,
        launchScanEnabled: config.launchScanEnabled,
        launchExecutionEnabled: config.launchExecutionEnabled,
        launchPositionMaxSizeUsd: config.launchPositionMaxSizeUsd,
        mintAuthorityRunnerEnabled: config.marketScanAllowMintAuthorityRunner,
        mintAuthorityRunnerMaxSizeUsd: config.marketScanMintAuthorityRunnerMaxSizeUsd,
      });
      const entryCapWarningKey = entryCapConflicts.map((conflict) => conflict.code).join(",");
      if (entryCapConflicts.length > 0 && entryCapWarningKey !== lastEntryCapWarningKey) {
        lastEntryCapWarningKey = entryCapWarningKey;
        for (const conflict of entryCapConflicts) {
          logger.warn(`[entry-cap] ${conflict.message}`, {
            code: conflict.code,
            recommendations: conflict.recommendations.join("; "),
          });
        }
      }
      // Throughput-throttle surface: unpriced wallet tokens silently shrink
      // portfolioValueUsd (fail-closed), so every ENTER is sized smaller and
      // new entries appear to "pause" with no log. Surface it once per cycle
      // when the adapter has accumulated unpriced mints (live only).
      if (!config.paperTrading) {
        const unpricedCount = getUnpricedWalletMintCount();
        if (unpricedCount > 0) {
          logger.warn("Wallet balance excludes unpriced tokens — throughput may be throttled", {
            unpricedMintCount: unpricedCount,
            walletBalanceUsd: lastWalletBalanceUsd.toFixed(2),
            paperPortfolioUsd: config.paperPortfolioUsd.toFixed(2),
          });
        }
      }
    });
  }

  // Issue #170: batch wallet-reserve gate — refresh the per-cycle native
  // SOL budget for SOL-funded entries. One read, reused by every ENTER
  // gate this cycle; a failed read leaves the budget UNKNOWN and the gate
  // skips entries fail-closed (never commit SOL the engine cannot confirm).
  function refreshCycleSolBudget(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      // The USD→lamports estimate keys off the LIVE SOL price (conservatively
      // floored at config.solPriceUsd): entry-prep sizes swaps at live prices,
      // so a stale-high SOL_PRICE_USD would under-reserve and let entries past
      // the gate fail in prep instead of being skipped. A failed live price
      // read fails closed with the balance read (price-cache hit when the
      // cycle-top wallet snapshot already priced SOL).
      entrySolBudgetLamports = 0n;
      entrySolPriceUsd = 0;
      if (adapter.hasWallet() && !config.paperTrading && solFundedEntryMode) {
        const nativeSol = yield* adapter.getNativeSolBalance().pipe(
          Effect.map((lamports) => ({ ok: true as const, lamports })),
          Effect.catch(() => Effect.succeed({ ok: false as const, lamports: 0n })),
        );
        const liveSolPrice = yield* adapter.getTokenPrices([SOL_MINT], { useFallback: false }).pipe(
          Effect.map((prices) => prices[SOL_MINT]),
          Effect.catch(() => Effect.succeed(undefined)),
        );
        const priceOk =
          liveSolPrice != null &&
          Number.isFinite(liveSolPrice) &&
          liveSolPrice > 0 &&
          // config.solPriceUsd is validated with min 0 (0 = unset); a zero
          // config price would zero the USD→lamports reservation below and
          // let entries past the gate that consume the full position size.
          config.solPriceUsd > 0;
        if (nativeSol.ok && priceOk) {
          entrySolBudgetLamports = freeEntrySolLamports(nativeSol.lamports, solGasReserveLamports);
          // min(config, live) is the conservative direction: a lower price
          // prices the same USD entry at MORE lamports (over-estimate is safe).
          entrySolPriceUsd = Math.min(config.solPriceUsd, liveSolPrice);
          entrySolBudgetKnown = true;
        } else {
          entrySolBudgetKnown = false;
          logger.warn(
            !nativeSol.ok
              ? "Native SOL balance unavailable — SOL-funded entries skipped this cycle (fail closed)"
              : "SOL price unavailable or unset — SOL-funded entries skipped this cycle (fail closed)",
          );
        }
      } else {
        entrySolBudgetKnown = false;
      }
    });
  }

  // Periodic wallet composition log for drift auditability (every 10 cycles).
  function logWalletComposition(): Effect.Effect<void, never> {
    if (!(adapter.hasWallet() && !config.paperTrading && scanCount % 10 === 0)) {
      return Effect.void;
    }
    return Effect.forkChild(
      Effect.gen(function* () {
        const raw = yield* Effect.all([
          adapter.getWalletHoldings().pipe(Effect.catch(() => Effect.succeed(null))),
          adapter.getNativeSolBalance().pipe(Effect.catch(() => Effect.succeed(null))),
        ]);
        const [holdings, nativeSolLamports] = raw;
        if (holdings === null || nativeSolLamports === null) {
          return;
        }
        const breakdown: Array<{ mint: string; amount: string }> = [];
        if (nativeSolLamports > 0n) {
          breakdown.push({
            mint: "(native SOL)",
            amount: (Number(nativeSolLamports) / 1e9).toFixed(6),
          });
        }
        for (const [mint, bal] of holdings.entries()) {
          breakdown.push({
            mint: `${mint.slice(0, 8)}...`,
            amount: (Number(bal.amountAtomic) / 10 ** bal.decimals).toFixed(
              Math.min(bal.decimals, 6),
            ),
          });
        }
        if (breakdown.length > 0) {
          logger.info("Wallet composition snapshot (every 10 cycles)", {
            totalUsd: lastWalletBalanceUsd.toFixed(2),
            tokens: breakdown,
            scanCount,
          });
        }
      }).pipe(Effect.catch(() => Effect.void)),
    ).pipe(Effect.asVoid);
  }

  // Per-pool decision loop: one decision per held position plus at most one
  // ENTER per pool. A processing failure fails the pool, never the cycle.
  function decidePoolsInCycle(
    cycle: AgentCycle,
    idleRedeployCandidates: IdleRedeployCandidate[],
    executedExitPools: Set<string>,
  ): Effect.Effect<void, never, EntryPrepService> {
    // AX-X cycle budget: poolsToScan is held-first (buildActiveScanSet), so
    // EXIT-relevant work on open positions runs before the new-candidate
    // tail. Once SCAN_CYCLE_BUDGET_MS (0 = disabled) is exhausted, remaining
    // NEW pools are skipped this cycle — held pools never are. Pools stay
    // sequential: evaluatePool mutates trackedPositions / paper cash / fee
    // APR rings / cycle counters and writes DB rows, so a read-only
    // prefetch split is not a safe concurrency win without restructuring it.
    const heldPoolAddresses = new Set<string>();
    for (const pos of trackedPositions.values()) heldPoolAddresses.add(pos.poolAddress);
    const recordBudgetSkips = (count: number): void => {
      if (count <= 0) return;
      cycle.poolsBudgetSkipped = count;
      logger.info("[cycle-budget] Skipped new-pool evaluations past SCAN_CYCLE_BUDGET_MS", {
        cycleId: cycle.cycleId,
        skipped: count,
        budgetMs: config.scanCycleBudgetMs ?? 0,
        elapsedMs: Date.now() - cycle.startedAt,
        heldPools: heldPoolAddresses.size,
      });
    };
    return Effect.gen(function* () {
      let budgetSkipped = 0;
      const candidatePoolAddresses = poolsToScan.filter(
        (poolAddress) => !heldPoolAddresses.has(poolAddress),
      );
      // Speculative DLMM prefetch for new candidates runs only after the
      // held-position pass, never on held-position EXIT decisions.
      let candidateDlmmPrefetchStarted = false;
      const prefetchCandidateDlmms = (): Effect.Effect<void, never> => {
        if (candidateDlmmPrefetchStarted) return Effect.void;
        candidateDlmmPrefetchStarted = true;
        const prefetchDlmms = adapter.prefetchDlmms;
        if (prefetchDlmms === undefined || candidatePoolAddresses.length === 0) return Effect.void;
        return prefetchDlmms(candidatePoolAddresses).pipe(Effect.catchCause(() => Effect.void));
      };
      let evaluatedPositionlessCandidates = 0;
      for (const poolAddress of poolsToScan) {
        if (
          shouldSkipNewPoolForCycleBudget({
            budgetMs: config.scanCycleBudgetMs ?? 0,
            cycleStartedAtMs: cycle.startedAt,
            nowMs: Date.now(),
            isHeldPool: heldPoolAddresses.has(poolAddress),
          })
        ) {
          budgetSkipped++;
          continue;
        }
        if (!heldPoolAddresses.has(poolAddress)) {
          yield* prefetchCandidateDlmms();
          evaluatedPositionlessCandidates++;
        }
        // A pool yields one decision per held position plus at most one ENTER.
        const decisions = yield* evaluatePool(
          poolAddress,
          cycle,
          idleRedeployCandidates,
          executedExitPools,
        ).pipe(
          Effect.catch((err) => {
            cycle.poolsFailed++;
            coreDataFailuresThisCycle++;
            console.error("Error processing pool", { poolAddress, err: String(err) });
            try {
              errorReporter.report(err instanceof Error ? err : new Error(String(err)), {
                severity: "medium",
                cycleId: cycle.cycleId,
                poolAddress,
              });
            } catch (telemetryError) {
              console.warn("Error reporter failed while recording pool failure", {
                poolAddress,
                error: String(telemetryError),
              });
            }
            return Effect.succeed(null);
          }),
        );
        if (decisions && decisions.length > 0) {
          cycle.decisions.push(...decisions);
          cycle.poolsDecided++;
        }
        cycle.poolsScanned++;
      }
      // Advance the round-robin cursor past what this cycle actually
      // evaluated; pools skipped past the budget start the next cycle.
      if (candidatePoolAddresses.length > 0 && evaluatedPositionlessCandidates > 0) {
        positionlessCandidateCursor =
          (positionlessCandidateCursor + evaluatedPositionlessCandidates) %
          candidatePoolAddresses.length;
      }
      recordBudgetSkips(budgetSkipped);
    });
  }

  // Cycle tail: redeploy pass, failure counters, safety-pause arm, pruning,
  // status report, and check-in/refresh for the next cycle.
  function finalizeScanCycle(
    cycle: AgentCycle,
    idleRedeployCandidates: IdleRedeployCandidate[],
    executedExitPools: Set<string>,
    oldestSettlementAgeMs: number,
  ): Effect.Effect<void, never, EntryPrepService> {
    // Runtime ledger invariant: re-derive realized PnL for every close since
    // the last completed audit and alarm immediately when a writer breaks the
    // identity (the 2026-08 rent bug ran three months because only a manual
    // `prism audit-pnl` could see it). The window advances per completed
    // audit (not per cycle) so settlement-finalized closes from cycles that
    // return early (empty scan set) are caught by the next finalizing cycle;
    // a crash before the first finalize of a process still leaves those
    // closes to the manual audit. Fail-open twice over: the method is
    // optional on DbApi (test doubles without it skip the check) and any
    // defect in the audit itself is caught so it can never abort the cycle
    // tail (pruning, check-in, counters).
    function auditCycleCloses(): Effect.Effect<void, never> {
      const audit = Effect.gen(function* () {
        const auditRecentCloses = db.auditRecentCloses;
        if (!auditRecentCloses) return;
        const sinceMs =
          lastPnlAuditAt > 0
            ? lastPnlAuditAt
            : firstPnlAuditBoundary > 0
              ? firstPnlAuditBoundary
              : cycle.startedAt;
        const recentClosesAudit = yield* auditRecentCloses(sinceMs);
        // Null = the read failed (already logged by DbLive). Retain the
        // watermark so the next cycle retries this exact window instead of
        // advancing past closes that were never checked.
        if (recentClosesAudit === null) return;
        lastPnlAuditAt = Date.now();
        const alarmFindings = pnlAuditAlarmFindings(recentClosesAudit);
        if (alarmFindings.length > 0) {
          console.error("[pnl-audit] Ledger invariant violated by recent closes", {
            drift: recentClosesAudit.counts.drift,
            rentUnaccounted: recentClosesAudit.counts["rent-unaccounted"],
            findings: alarmFindings,
          });
        }
      });
      return audit.pipe(Effect.catchCause(() => Effect.void));
    }
    return Effect.gen(function* () {
      // Idle-capital auto-redeploy pass (opt-in): when idle wallet capital
      // exceeds the threshold and qualified candidates exist, deploy into the
      // top-scored one — routed through the UNCHANGED allocation + risk tail,
      // so caps can reject/shrink but no gate is bypassed. A live-entry block
      // (failed post-tx wallet re-read earlier this cycle) skips the pass so
      // allocation math never runs on a stale balance.
      if (
        shouldRunIdleRedeploy(
          config.idleRedeployEnabled,
          idleRedeployCandidates.length,
          liveEntriesBlockedRestOfCycle,
        )
      ) {
        yield* runIdleRedeployPass(idleRedeployCandidates, cycle, executedExitPools);
      }
      // Budget-skipped new pools are neither scanned nor data failures:
      // exclude them from the expected count so a fully budget-skipped
      // cycle does not read as a core-data outage (scanned === 0 with
      // expected > 0 increments the consecutive-failure counter).
      yield* accountCoreDataAvailability(
        cycle.poolsScanned,
        expectedPoolsAfterBudgetSkips(poolsToScan.length, cycle.poolsBudgetSkipped),
      );
      // Issue #182: quiet-cycle decay BEFORE the arm evaluates — a cycle with
      // no execution failures resets the consecutive counter, so a stale
      // breach from a previous spike can never re-arm the pause in the same
      // pass the cycle-top resolver cleared it (which would toggle the latch
      // every cycle instead of letting it stay resolved).
      consecutiveExecutionFailures = decayExecutionFailureCounter(
        consecutiveExecutionFailures,
        executionFailuresThisCycle,
      );
      // Arm only while no pause is latched: a latched pause must not be
      // re-armed (that would reset triggeredAt every cycle), and every
      // resolver above owns clearing its own reason.
      const canArmSafetyPause =
        autonomousExecution !== null && !isSafetyPauseArmed(activeSafetyPause);
      if (canArmSafetyPause) {
        const pauseReason = shouldTriggerSafetyPause({
          dailyDrawdownPct,
          maxDailyDrawdownPct: config.maxDailyDrawdownPct,
          solDailyDrawdownPct: dailyDrawdownPctSol,
          maxSolDailyDrawdownPct: config.maxSolDailyDrawdownPct,
          solDailyDrawdownEnabled: config.solDailyDrawdownEnabled,
          consecutiveCoreDataFailures,
          consecutiveExecutionFailures,
          maxConsecutiveExecutionFailures: config.maxConsecutiveExecutionFailures,
          oldestSettlementAgeMs,
          settlementMaxPendingMs: config.settlementMaxPendingMs,
        });
        if (pauseReason) {
          activeSafetyPause = {
            walletAddress: autonomousExecution.walletAddress,
            agentInstanceId: autonomousExecution.agentInstanceId,
            reason: pauseReason,
            triggeredAt: Date.now(),
            resolvedAt: null,
          };
          yield* db.saveSafetyPause(activeSafetyPause).pipe(Effect.catch(() => Effect.void));
        }
      }
      cycle.completedAt = Date.now();
      yield* auditCycleCloses();
      // AX-PERF: expired-memory pruning moved into the daily retention
      // helper (was a full vec scan every cycle; recall already filters
      // expired rows in JS, and TTLs are day-scale).
      yield* runDueSnapshotRetention(Date.now());
      // Report engine status to the Prism Cloud API, throttled to 15 min
      // (BR5 — per-cycle POSTs were ~99% handshake overhead). PnL is the
      // aggregate UNREALIZED figure across tracked positions and INCLUDES
      // claimed fees + claimed rewards (which live on PositionRecord, not
      // the reduced PositionSnapshot), matching the canonical unrealized-PnL
      // formula in engine/pnl.ts. Forked fire-and-forget so a transient report
      // never blocks the cycle.
      {
        const heartbeatNow = Date.now();
        if (heartbeatNow - lastHeartbeatAtMs >= HEARTBEAT_MIN_INTERVAL_MS) {
          const pnl = computeCycleUnrealizedPnl(trackedPositions);
          // Stamp on completion, not on attempt (BR5 review): a failed POST
          // retries in ~60 s instead of suppressing for the full 15 min;
          // a delivered one starts the full throttle window.
          yield* Effect.forkChild(
            postEngineStatus("running", trackedPositions.size, pnl).pipe(
              Effect.tap((delivered) =>
                Effect.sync(() => {
                  lastHeartbeatAtMs = delivered
                    ? Date.now()
                    : Date.now() - HEARTBEAT_MIN_INTERVAL_MS + 60_000;
                }),
              ),
              Effect.asVoid,
            ),
            { startImmediately: true },
          );
        }
      }
      scanCount += 1;
      yield* refreshAgentState();
    });
  }

  // Token-risk prefetch: warm the overlay cache for the active scan set's
  // market-pool legs in O(1) batched Jupiter requests (≤100 mints/chunk)
  // instead of one paced slot per pool reaching a token-risk gate inside the
  // sequential loop (~30 rotating pools ≈ 75s of pacing serialized into the
  // cycle). Forked fire-and-forget so EXIT evaluation never waits on it; a
  // gate consult racing it shares the in-flight refresh inside
  // token-risk-service. Mints are known without extra RPC only for
  // market-ranked pools — watchlist/launch/held legs are few and stable, so
  // they keep consulting per-pool (status quo, cache-warm after cycle 1).
  // Bounded + fail-open inside the service.
  function appendPoolLegMints(
    mints: string[],
    tokenX: string | null | undefined,
    tokenY: string | null | undefined,
  ): void {
    if (tokenX && tokenY) mints.push(tokenX, tokenY);
  }

  function collectMarketRiskMints(activeScanSet: ReadonlySet<string>, mints: string[]): void {
    for (const rank of marketRankedPools) {
      if (activeScanSet.has(rank.pool.address)) {
        appendPoolLegMints(mints, rank.pool.tokenX, rank.pool.tokenY);
      }
    }
  }

  function collectLaunchRiskMints(activeScanSet: ReadonlySet<string>, mints: string[]): void {
    for (const address of launchScanPools) {
      if (!activeScanSet.has(address)) continue;
      const rank = launchRankedByAddress.get(address);
      if (rank !== undefined) appendPoolLegMints(mints, rank.pool.tokenX, rank.pool.tokenY);
    }
  }

  function collectHeldPoolRiskMints(activeScanSet: ReadonlySet<string>, mints: string[]): void {
    for (const pos of trackedPositions.values()) {
      if (!activeScanSet.has(pos.poolAddress)) continue;
      if (pos.tokenXMint && pos.tokenYMint) {
        appendPoolLegMints(mints, pos.tokenXMint, pos.tokenYMint);
        continue;
      }
      const marketRank = marketRankedByAddress.get(pos.poolAddress);
      if (marketRank !== undefined) {
        appendPoolLegMints(mints, marketRank.pool.tokenX, marketRank.pool.tokenY);
        continue;
      }
      const launchRank = launchRankedByAddress.get(pos.poolAddress);
      if (launchRank !== undefined) {
        appendPoolLegMints(mints, launchRank.pool.tokenX, launchRank.pool.tokenY);
      }
    }
  }

  function forkScanSetTokenRiskPrefetch(): Effect.Effect<void, never> {
    if (config.jupiterTokenRiskEnabled === false) {
      return Effect.void;
    }
    const activeScanSet = new Set(poolsToScan);
    const prefetchMints: string[] = [];
    collectMarketRiskMints(activeScanSet, prefetchMints);
    // BR28: broaden prefetch to launch pools and held-position mints so they
    // do not trickle 2 mints at a time through the paced Jupiter gate inside
    // the sequential scan loop (bounded by MAX_TOKEN_RISK_PREFETCH_MINTS).
    collectLaunchRiskMints(activeScanSet, prefetchMints);
    collectHeldPoolRiskMints(activeScanSet, prefetchMints);
    const uniqueMints = [...new Set(prefetchMints)];
    if (uniqueMints.length === 0) return Effect.void;
    return Effect.forkChild(
      Effect.promise(() => prefetchTokenRisks(uniqueMints, config)).pipe(
        Effect.asVoid,
        Effect.catchCause(() => Effect.void),
      ),
      { startImmediately: true },
    ).pipe(Effect.asVoid);
  }

  /**
   * BR28: batch-prefetch Meteora detail stats once per cycle for pools whose
   * stats resolution will need a fresh detail GET (held pools + positionless
   * pools without a reusable fresh discovery row). Turns N serial detail
   * calls into 1-2 batched `filter_by=pool_address=[...]` requests.
   */
  function prefetchDatapiDetailsForCycle(): Effect.Effect<void, never> {
    const getPoolsData = meteoraDatapi.getPoolsData;
    if (getPoolsData === undefined) return Effect.void;
    return Effect.gen(function* () {
      const nowMs = Date.now();
      const heldPools = new Set<string>();
      for (const pos of trackedPositions.values()) heldPools.add(pos.poolAddress);
      const detailNeeded = poolsToScan.filter((poolAddress) => {
        if (heldPools.has(poolAddress)) return true;
        const cached = discoveredStatsCache.getFresh(poolAddress, nowMs);
        return !(
          cached !== undefined &&
          cached.stats.isBlacklisted === false &&
          cached.stats.feeTvlRatio24h !== null
        );
      });
      if (detailNeeded.length === 0) return;
      yield* getPoolsData(detailNeeded).pipe(Effect.catch(() => Effect.succeed(new Map())));
    }).pipe(Effect.catch(() => Effect.void));
  }

  const runScanCycle = (): Effect.Effect<void, never, EntryPrepService> => {
    const cycleId = randomUUID();
    let completedCycle: AgentCycle | null = null;
    return Effect.gen(function* () {
      coreDataFailuresThisCycle = 0;
      cycleAppliedProposalIds = new Set<string>();
      yield* flushPendingDailyBaselineWrite();
      // Prune APR observations older than the previous cycle: rotation
      // consumers may read an incumbent not yet re-scanned this cycle, so
      // last-cycle entries must survive — but entries from pools that left
      // the scan set must not validate rotation arms or yield baselines
      // forever.
      for (const [addr, entry] of poolFeeAprByAddress) {
        if (entry.scanCount < scanCount - 1) poolFeeAprByAddress.delete(addr);
      }
      assessCycleHerding();
      const closedPositionsForCycle = yield* readClosedLedgerForCycle();
      const cycleRealizedPnlHalted = yield* evaluateCycleRealizedPnlHalt();
      yield* runPoolPnlKillSwitch(closedPositionsForCycle);

      const cycle: AgentCycle = {
        cycleId,
        startedAt: Date.now(),
        poolsScanned: 0,
        poolsDecided: 0,
        poolsExecuted: 0,
        poolsFailed: 0,
        decisions: [],
        totalGasCostSol: 0,
        paperTrading: config.paperTrading,
        rollingRealizedPnlHalted: cycleRealizedPnlHalted,
      };
      completedCycle = cycle;
      // Capture the opening PnL-audit boundary on the first cycle, before any
      // early return can skip past it (see firstPnlAuditBoundary).
      if (firstPnlAuditBoundary === 0) firstPnlAuditBoundary = cycle.startedAt;

      console.info("Scan cycle started", { cycleId: cycle.cycleId });

      // Settlement recovery runs before optional scan warmups so a cold
      // Meteora/DLMM batch cannot delay orphan recovery, settlement jobs, or
      // the overdue-settlement check.
      const oldestSettlementAgeMs = yield* runCycleSettlementPhase();
      // Post-settlement + periodic empty-ATA rent sweep (live only, fail-open).
      yield* maybeReclaimEmptyAtaRent();

      yield* refreshAutonomousCandidates(scanCount);
      yield* refreshFallenAngelCandidates(scanCount);
      yield* refreshMarketUniverse(Date.now());
      yield* refreshLaunchScan(Date.now());
      // The universe refresh may have rebuilt the market top-K — make the
      // fresh active set visible to the "no pools" check and the scan loop.
      rebuildPoolsToScan();
      yield* forkScanSetTokenRiskPrefetch();
      yield* prefetchDatapiDetailsForCycle();
      // BR19b: one batched 6 B active-bin slice read for the whole scan set
      // (≤100 pools per getMultipleAccounts) instead of one per pool inside
      // the sequential loop. Optional on AdapterApi so test doubles stay
      // valid; the adapter method itself is fail-open.
      const prefetchActiveSlices = adapter.prefetchActiveSlices;
      if (prefetchActiveSlices !== undefined) {
        yield* prefetchActiveSlices(poolsToScan).pipe(Effect.catchCause(() => Effect.void));
      }

      yield* resolveCycleExecutionFailuresPause();
      if (poolsToScan.length === 0) {
        console.info(
          "No pools configured — skipping cycle (run 'prism setup', set WATCHLIST_POOLS, or enable MARKET_SCAN_ENABLED=true)",
        );
        // Issue #182: a skipped cycle is a quiet cycle — no execution failure
        // was possible, so the consecutive counter decays like any other
        // quiet cycle (otherwise recovery lags behind skipped cycles).
        executionFailuresThisCycle = 0;
        consecutiveExecutionFailures = decayExecutionFailureCounter(
          consecutiveExecutionFailures,
          executionFailuresThisCycle,
        );
        // The one path where an expected-but-empty scan set is observable:
        // this return skips finalizeScanCycle, so without this the
        // core_data_unavailable breaker could never see a discovery outage.
        yield* accountCoreDataAvailability(0, expectsPoolsToScan() ? 1 : 0);
        yield* runDueSnapshotRetention(Date.now());
        yield* refreshRaydiumRadar(Date.now());
        yield* scheduleRaydiumPaperRefresh(Date.now());
        yield* scheduleOrcaPaperRefresh(Date.now());
        cycle.completedAt = Date.now();
        return;
      }

      // F6: tick paper-trading day counter once per cycle.
      if (config.paperTrading) {
        yield* tickPaperDays;
      }

      yield* reconcileCycleWallet();
      yield* refreshCycleSolBudget();
      yield* logWalletComposition();

      // Qualified-but-unconsumed ENTER candidates for the opt-in idle-capital
      // redeploy pass (empty and never read when the feature is off).
      const idleRedeployCandidates: IdleRedeployCandidate[] = [];
      // Follow-up 3655404926: every pool whose EXIT actually executes this cycle
      // (paper + live, deterministic or agent-adjusted). The redeploy pass
      // excludes these so an exit can never be followed by a same-cycle re-entry
      // — the no-exit-and-reenter invariant (AGENTS.md §multiple-positions).
      const executedExitPools = new Set<string>();
      // Reset AFTER the issue #182 resolve block above: the resolver reads the
      // PREVIOUS cycle's failure count, and this cycle's failures start counting
      // from here (recordExecutionOutcome increments it during the pool loop).
      executionFailuresThisCycle = 0;
      cycleWalletPositionHeads = null;

      yield* decidePoolsInCycle(cycle, idleRedeployCandidates, executedExitPools);

      yield* finalizeScanCycle(
        cycle,
        idleRedeployCandidates,
        executedExitPools,
        oldestSettlementAgeMs,
      );
      // Observability-only refresh runs after settlement, pool decisions, and
      // finalization so a slow Raydium request can never delay trading work or
      // consume the new-pool scan-cycle budget.
      yield* refreshRaydiumRadar(Date.now());
      yield* scheduleRaydiumPaperRefresh(Date.now());
      yield* scheduleOrcaPaperRefresh(Date.now());
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          await settleWireMeterResponses();
          const wireSnapshot = snapshotAndResetWireBytes();
          createLogger("wire-bytes").info("cycle", { cycleId, ...wireSnapshot });
          pruneClosedPaperFeeAccruals();
          if (completedCycle === null) return;
          const cycle = completedCycle;
          const completedAt = cycle.completedAt ?? Date.now();
          console.info("Scan cycle complete", {
            cycleId: cycle.cycleId,
            scanned: cycle.poolsScanned,
            decided: cycle.poolsDecided,
            executed: cycle.poolsExecuted,
            failed: cycle.poolsFailed,
            budgetSkipped: cycle.poolsBudgetSkipped ?? 0,
            durationSec: ((completedAt - cycle.startedAt) / 1000).toFixed(1),
            rotation: {
              entriesExecuted: sessionEntriesExecuted,
              exitsExecuted: sessionExitsExecuted,
              avgPositionAgeMin: Number(
                avgTrackedPositionAgeMin(trackedPositions, Date.now()).toFixed(1),
              ),
            },
            wireBytes: wireSnapshot.totals.totalBytes,
            wireRequests: wireSnapshot.totals.count,
            // SOL twin telemetry (null = unknown this cycle/day; see
            // docs/plan/2026-12-15-sol-denominated-drawdown-and-pnl.md).
            dailyDrawdownPctSol,
            solPriceUsdForEquity: effectiveSolPriceForEquity(),
            dailyBaselineEquitySol,
          });
        }),
      ),
    );
  };

  // ─── Agent check-ins ────────────────────────────────────────────────────────

  /** Latest approved, non-stale proposal for the pool (supervised apply). */
  const findPendingProposal = (
    proposals: ReadonlyArray<AgentProposal>,
    poolAddress: string,
    staleMs: number,
    now: number,
  ): AgentProposal | undefined => {
    for (let i = proposals.length - 1; i >= 0; i--) {
      const p = proposals[i];
      if (!p) continue;
      if (p.poolAddress !== poolAddress) continue;
      if (p.status !== "approved") continue;
      if (isProposalStale(p, staleMs, now)) continue;
      return p;
    }
    return undefined;
  };

  // ─── Per-pool evaluation ───────────────────────────────────────────────────

  /** Enriched pool stats + runner classification inputs for one pool-cycle (bins excluded: fetched after the safety screen). */
  interface PoolStatsOutcome {
    readonly pool: PoolState;
    readonly datapiStats: MeteoraPoolStats | null;
    /** Universe print time when stats came from cache; null = fresh detail just fetched. */
    readonly datapiStatsObservedAtMs: number | null;
    readonly poolFeeAprPct: number;
    readonly runnerAprOutlier: boolean;
    readonly runnerConsecutiveCount: number;
    readonly rawPoolTvlUsd: number;
  }

  function parseAprObsRing(raw: string | null): Array<{ at: number; apr: number }> {
    if (!raw) return [];
    try {
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const parsed = JSON.parse(raw) as Array<{ at: number; apr: number }>;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function runnerAprMaxGapMs(observedAtMs: number | null): number {
    const scanIntervalMs = config.scanIntervalMs ?? 600_000;
    const printIntervalMs =
      observedAtMs === null ? scanIntervalMs : (config.marketScanRefreshIntervalMs ?? 1_800_000);
    return runnerObservationMaxGapMs(
      printIntervalMs,
      scanIntervalMs,
      config.marketScanRunnerConfirmCycles ?? 2,
    );
  }

  /** Record this cycle's fee-APR observation; persistence across the
   * confirm window keeps single-cycle spikes from qualifying a runner. */
  function recordRunnerAprObservation(
    poolAddress: string,
    poolFeeAprPct: number,
    runnerFloorApr: number,
    observedAtMs: number | null,
  ): Effect.Effect<{ readonly consecutiveCount: number; readonly priorAprs: number[] }, never> {
    return Effect.gen(function* () {
      // G1: runner admission + rotation superiority must PERSIST across
      // consecutive above-floor observations — a single-cycle fee spike never
      // qualifies. The per-pool observation ring lives in the metadata table
      // (`aprob:<pool>`, newest-first, max 4). Fail-open: a metadata read
      // error yields an empty history, so a cold-start pool builds
      // observations before it can qualify.
      const RUNNER_OBS_RING = MAX_RUNNER_CONFIRM_CYCLES;
      const aprObsRaw = yield* db
        .getMetadata(`aprob:${poolAddress}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const aprObs = parseAprObsRing(aprObsRaw);
      const obsNow = observedAtMs ?? Date.now();
      // Universe prints follow the refresh cadence; detail prints follow the
      // scan cadence. Include scan-cycle jitter across the supported window
      // so four production refreshes can still confirm a runner.
      const runnerMaxGapMs = runnerAprMaxGapMs(observedAtMs);
      // BR7 dedupe (BR10 review): a universe print served across cycles
      // carries the same observedAtMs — appending it again fakes
      // persistence. Reject ANY already-seen-or-older timestamp, not just
      // a duplicate head (a detail print can land between two servings of
      // the same universe print; appending the older one would corrupt
      // the newest-first ring and double-count one print).
      const isDuplicatePrint = observedAtMs !== null && aprObs.some((o) => o.at >= observedAtMs);
      if (isDuplicatePrint) {
        return {
          consecutiveCount: consecutiveAboveFloorObservations(
            aprObs,
            runnerFloorApr,
            aprObs[0]?.at ?? obsNow,
            runnerMaxGapMs,
          ),
          priorAprs: aprObs.filter((o) => o.at !== observedAtMs).map((o) => o.apr),
        };
      }
      const aprObservations = [{ at: obsNow, apr: poolFeeAprPct }, ...aprObs].slice(
        0,
        RUNNER_OBS_RING,
      );
      yield* db
        .setMetadata(`aprob:${poolAddress}`, JSON.stringify(aprObservations))
        .pipe(Effect.catch(() => Effect.void));
      return {
        consecutiveCount: consecutiveAboveFloorObservations(
          aprObservations,
          runnerFloorApr,
          obsNow,
          runnerMaxGapMs,
        ),
        priorAprs: aprObs.map((o) => o.apr),
      };
    });
  }

  // Real pool stats, resolved datapi (primary) > dexscreener (300 req/min)
  // > geckoterminal (30 req/min) > the adapter's fabricated heuristic
  // (last-resort safety net). The chosen source is tagged onto the pool so
  // the volume/fee gates skip heuristic fiction instead of acting on it.
  // Data-API-exclusive safety signals are never sourced from DexScreener or
  // gecko: they stay null and the screener fails open on null.
  // Runner APR tracking: map write stays UNCONDITIONAL (rotation reads every
  // incumbent's APR regardless of runner-enabled); only the SQLite ring is gated.
  function trackRunnerApr(
    poolAddress: string,
    poolFeeAprPct: number,
    tvlUsd: number,
    measured: boolean,
    observedAtMs: number | null,
  ): Effect.Effect<
    { readonly runnerConsecutiveCount: number; readonly runnerAprOutlier: boolean },
    never
  > {
    return Effect.gen(function* () {
      setBoundedMap(
        poolFeeAprByAddress,
        poolAddress,
        {
          feeAprPct: poolFeeAprPct,
          tvlUsd,
          measured,
          scanCount,
        },
        MAX_TRACKED_POOL_STATE,
      );
      // Without runner or rotation no consumer reads these (isMarketRunner checks
      // enabled; mult doubles only on outlier) — stay at fail-closed defaults.
      const runnerTracking =
        config.marketScanRunnerEnabled === true || config.marketScanRotationEnabled === true;
      if (!runnerTracking) return { runnerConsecutiveCount: 0, runnerAprOutlier: false };
      // Measured-only ring: a modeled (gecko) or fabricated (heuristic) APR
      // must never satisfy the persistence proof — classification already
      // requires a datapi print this cycle, so modeled observations would
      // only let a spike qualify one cycle early through a datapi flicker.
      // The gap check on the next measured observation breaks consecutiveness
      // across the modeled stretch.
      if (!measured) return { runnerConsecutiveCount: 0, runnerAprOutlier: false };
      const runnerFloorApr = config.marketScanRunnerMinFeeApr ?? DEFAULT_RUNNER_MIN_FEE_APR;
      const obs = yield* recordRunnerAprObservation(
        poolAddress,
        poolFeeAprPct,
        runnerFloorApr,
        observedAtMs,
      );
      // Euphoria damper: CURRENT measured APR spiking vs its OWN recent history
      // suppresses runner classification from admission + rotation superiority.
      // Cold-start (<3 prior obs) fail-opens; durable spikes re-classify as
      // history catches up.
      const outlier = resolveRunnerAprOutlier(
        config.runnerAprOutlierEnabled,
        obs.priorAprs,
        poolFeeAprPct,
        config.runnerAprOutlierPercentile,
      );
      return { runnerConsecutiveCount: obs.consecutiveCount, runnerAprOutlier: outlier };
    });
  }

  /**
   * Datapi stats resolution (BR7): positionless universe pools reuse this
   * refresh's list row (age-bounded by the refresh interval); held pools and
   * non-universe pools fetch fresh detail. Returns the stats print time for
   * runner-ring dedupe (null = fetched just now).
   */
  function shouldPreserveCachedBlacklist(
    entry: { readonly stats: MeteoraPoolStats } | undefined,
  ): boolean {
    return entry !== undefined && entry.stats.isBlacklisted !== false;
  }

  function resolveDatapiStats(
    poolAddress: string,
  ): Effect.Effect<
    { readonly stats: MeteoraPoolStats | null; readonly observedAtMs: number | null },
    never
  > {
    return Effect.gen(function* () {
      const hasTrackedPosition = [...trackedPositions.values()].some(
        (pos) => pos.poolAddress === poolAddress,
      );
      // Held positions always fetch fresh per-pool detail; positionless
      // pools reuse a fresh discovery row within its source staleness bound.
      const cachedEntry = hasTrackedPosition
        ? undefined
        : discoveredStatsCache.getFresh(poolAddress, Date.now());
      // Completeness gate: a row without the 24h fee window is a partial
      // payload (schema drift or synthetic fixture) — detail-fetch instead
      // of synthesizing stats the gates would misread.
      const reuseCachedStats =
        cachedEntry !== undefined &&
        cachedEntry.stats.isBlacklisted === false &&
        cachedEntry.stats.feeTvlRatio24h !== null;
      if (reuseCachedStats) {
        return { stats: cachedEntry.stats, observedAtMs: cachedEntry.fetchedAtMs };
      }
      const stats = yield* meteoraDatapi.getPoolData(poolAddress);
      // Failed refresh of a suspicious cached row (blacklist flag true or
      // unknown): preserve the cached verdict entry-blocking instead of
      // failing open to secondary stats. The caller treats cached verdicts
      // as non-terminal (no candidate quarantine) — a later successful
      // detail response with explicit false clears the restriction. The
      // entry is already inside its source staleness bound (getFresh).
      if (stats === null && shouldPreserveCachedBlacklist(cachedEntry)) {
        return { stats: cachedEntry!.stats, observedAtMs: cachedEntry!.fetchedAtMs };
      }
      return { stats, observedAtMs: null };
    });
  }

  /**
   * Lowest TVL floor among every enabled entry lane. A positionless pool whose
   * fresh Data-API-measured TVL is strictly below this floor cannot pass any
   * lane's TVL gate, so it is deterministically rejected before any pool-state
   * or bin RPC. Hot-window's own depth band/floor and launch/fallen-angel
   * floors are included so lower-lane entries are never short-circuited.
   */
  // oxlint-disable-next-line complexity -- explicit per-lane floor list is clearer inline.
  function lowestEnabledLaneTvlFloorUsd(): number {
    const floors: number[] = [config.minPoolTvlUsd];
    if (config.launchScanEnabled === true || config.launchExecutionEnabled === true) {
      floors.push(config.launchScanMinTvlUsd ?? 5_000);
    }
    if (config.fallenAngelEnabled === true) {
      floors.push(config.fallenAngelMinTvlUsd ?? 0);
    }
    if (config.hotWindowEnabled === true) {
      floors.push(config.hotWindowMinPoolTvlUsd ?? 500);
    }
    if (
      solBidResearchActive(config.solBidResearchEnabled, config.paperTrading) ||
      supportRangeActive(config.supportRangeEnabled, config.paperTrading)
    ) {
      floors.push(0);
    }
    const finite = floors.filter((floor) => Number.isFinite(floor));
    return finite.length > 0 ? Math.min(...finite) : config.minPoolTvlUsd;
  }

  function resolveSecondaryPoolStats(
    poolAddress: string,
    datapiStats: MeteoraPoolStats | null,
    priceFeeRate: number,
  ): Effect.Effect<
    {
      readonly geckoStats: GeckoPoolStats | null;
      readonly dexscreenerStats: DexscreenerPoolStats | null;
    },
    never
  > {
    return Effect.gen(function* () {
      const dexscreenerStats =
        datapiStats === null &&
        config.dexscreenerEnabled !== false &&
        dexscreenerOption._tag === "Some"
          ? yield* dexscreenerOption.value.getPoolStats(poolAddress, priceFeeRate)
          : null;
      const geckoStats =
        datapiStats === null && dexscreenerStats === null && config.geckoTerminalEnabled !== false
          ? yield* gecko.getPoolStats(poolAddress, priceFeeRate)
          : null;
      return { geckoStats, dexscreenerStats };
    });
  }

  function secondaryFeeRateForPool(pool: PoolState): number {
    return pool.baseFeeRate ?? 0.0025 + pool.binStep / 10_000;
  }

  function resolvePoolStats(
    poolAddress: string,
    preResolvedDatapi?: {
      readonly stats: MeteoraPoolStats | null;
      readonly observedAtMs: number | null;
    },
  ): Effect.Effect<PoolStatsOutcome, Error> {
    // oxlint-disable-next-line complexity -- one ordered stats/enrichment pipeline.
    return Effect.gen(function* () {
      // Lazy stats: datapi is cached 30s and hits near-100% on watched pools —
      // check it FIRST so the adapter skips its reserve + price reads entirely.
      const { stats: datapiStats, observedAtMs: statsObservedAtMs } =
        preResolvedDatapi ?? (yield* resolveDatapiStats(poolAddress));
      // BR25b: hydrate the adapter token-metadata cache from the already-
      // fetched Data API row (mint + symbol + decimals) before getPoolState
      // resolves metadata, so known tokens skip DefiLlama/RPC single-mint
      // probes. Missing/partial hints are ignored fail-open.
      if (datapiStats !== null && adapter.hydrateTokenMetadata !== undefined) {
        const hints = datapiTokenMetadataHints(datapiStats);
        if (hints.length > 0) yield* adapter.hydrateTokenMetadata(hints);
      }
      const rawPool = yield* adapter.getPoolState(
        poolAddress,
        datapiStats !== null ? { skipStats: true } : undefined,
      );
      // Bins are fetched by the caller AFTER the safety screen: a
      // safety-rejected pool with no held positions needs no bins,
      // snapshot, or metrics (saves 1-2 Solana RPC per rejected pool).
      pushBinHistory(poolAddress, rawPool.activeBinId);
      setBoundedMap(binStepByAddress, poolAddress, rawPool.binStep, MAX_TRACKED_POOL_STATE);
      // DexScreener has 10× the keyless quota and a 30s edge cache, so it is
      // the first secondary. GeckoTerminal is only consumed when DexScreener
      // misses; the providers have independent quotas and never compete for
      // the same bucket. Prefer the exact local DLMM base-fee fraction
      // (getFeeInfo) over the crude binStep heuristic when available.
      const { geckoStats, dexscreenerStats } = yield* resolveSecondaryPoolStats(
        poolAddress,
        datapiStats,
        secondaryFeeRateForPool(rawPool),
      );
      // The gecko* fee rate is the pool's binStep-derived base fee applied to
      // REAL volume (gecko's own pool_fee_percentage is null for every CL pool,
      // and DexScreener exposes no fee field at all). DexScreener carries
      // the SAME trust posture as gecko (measured volume/TVL, modeled fees, NO
      // safety signals) and is enriched through the same `enrichPoolFromGecko`
      // path, so no new `statsSource` value ripples through the trust model.
      // skipStats zeroes heuristic tvl — the overlay overwrites it on this path.
      const pool =
        datapiStats !== null
          ? enrichPoolWithDatapi(rawPool, datapiStats)
          : dexscreenerStats !== null
            ? enrichPoolFromGecko(rawPool, dexscreenerStats)
            : geckoStats !== null
              ? enrichPoolFromGecko(rawPool, geckoStats)
              : rawPool;
      // A runner-admitted pool (any managed scan path) whose MEASURED
      // (datapi) fee APR clears the runner floor enters with the LAUNCH
      // posture instead of the flat normal posture. Modeled
      // secondary-source / heuristic fees never classify a runner. The APR
      // ring records for every scanned pool, so persistence accumulates
      // regardless of which path admitted it.
      const poolFeeAprPct = pool.tvlUsd > 0 ? (pool.fees24hUsd * 365 * 100) / pool.tvlUsd : 0;
      const { runnerConsecutiveCount, runnerAprOutlier } = yield* trackRunnerApr(
        poolAddress,
        poolFeeAprPct,
        pool.tvlUsd,
        pool.statsSource === "datapi",
        statsObservedAtMs,
      );
      if (runnerAprOutlier) {
        console.info(
          `[regime-gate] runner APR self-outlier ${poolAddress} — ${poolFeeAprPct.toFixed(0)}% sits at the top of its own recent history; runner classification suppressed`,
        );
      }
      return {
        pool,
        datapiStats,
        datapiStatsObservedAtMs: statsObservedAtMs,
        poolFeeAprPct,
        runnerAprOutlier,
        runnerConsecutiveCount,
        // Fresh raw pool read from this cycle's getPoolState (0 when the
        // datapi-hit path skipped on-chain stats). Reused by the TVL-drop
        // guard when it carries a usable on-chain reserve TVL.
        rawPoolTvlUsd: rawPool.tvlUsd,
      };
    });
  }

  /** Per-cycle snapshot + W15 depeg/drain signals for one pool. */
  function capturePoolSnapshot(
    poolAddress: string,
    pool: PoolState,
    binArray: Effect.Success<ReturnType<typeof adapter.getBinArray>>,
  ) {
    return Effect.gen(function* () {
      // TVL velocity + IL price-drift need a previous reference point, so the
      // previous snapshot must be read BEFORE persisting the current one.
      // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
      const previousSnapshots = yield* (
        db
          .getLightSnapshots(
            poolAddress,
            pool.timestamp - PREVIOUS_SNAPSHOT_WINDOW_MS,
            pool.timestamp,
          )
          // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<PoolSnapshot>)))
      );
      const previousSnapshot =
        previousSnapshots.length > 0 ? previousSnapshots[previousSnapshots.length - 1] : undefined;
      const w15Signals = detectDepegAndLiquidityDrain(pool, previousSnapshots, config);
      // Persist a snapshot every cycle (both paper and live): TVL velocity and
      // the TVL-drop EXIT are dead code without per-cycle history. The full
      // bin-array detail is only stored under ENABLE_SNAPSHOT_CAPTURE (paper)
      // as before; routine rows stay lightweight.
      function buildPersistedSnapshot(): PoolSnapshot {
        const windowRatio = (key: string): number | null => pool.feeYieldWindows?.[key] ?? null;
        return {
          poolAddress: poolAddress,
          timestamp: pool.timestamp,
          activeBinId: pool.activeBinId,
          tvlUsd: pool.tvlUsd,
          volume24hUsd: pool.volume24hUsd,
          fees24hUsd: pool.fees24hUsd,
          apr: pool.apr,
          currentPrice: pool.currentPrice,
          binStep: pool.binStep,
          statsSource: pool.statsSource,
          tokenXSymbol: pool.tokenXSymbol,
          tokenYSymbol: pool.tokenYSymbol,
          // v30 capture enrichments: everything replay needs that the 24h
          // aggregates alone cannot reconstruct — leg mints (safety/W15
          // replay), farm flags (score/confidence terms), Data-API fee
          // windows (stable-fee expected-profit + launch decay), per-pool
          // base fee (modeled-fee honesty), and the bin-utilization scalar
          // computed from the FULL fetched bins even when the stored
          // bin_array_json below is the lightweight empty-bins form.
          tokenXMint: pool.tokenX,
          tokenYMint: pool.tokenY,
          hasFarm: pool.hasFarm ?? null,
          farmAprPct: pool.farmAprPct ?? null,
          feeTvlRatio30m: windowRatio("30m"),
          feeTvlRatio1h: windowRatio("1h"),
          feeTvlRatio2h: windowRatio("2h"),
          feeTvlRatio4h: windowRatio("4h"),
          feeTvlRatio12h: windowRatio("12h"),
          feeTvlRatio24h: windowRatio("24h"),
          baseFeePct: pool.baseFeePct ?? null,
          // NULL (unknown), not 0, when reserves weren't fetched —
          // otherwise replay can't distinguish measured-zero from unknown.
          binUtilization:
            binArray.reservesKnown === false ? null : strategy.computeBinUtilization(binArray),
          reservesKnown: binArray.reservesKnown ?? null,
          binArray:
            config.enableSnapshotCapture && config.paperTrading
              ? { ...binArray, binStep: pool.binStep }
              : {
                  lowerBinId: binArray.lowerBinId,
                  upperBinId: binArray.upperBinId,
                  bins: [],
                  activeBinId: binArray.activeBinId,
                  binStep: pool.binStep,
                  reservesKnown: binArray.reservesKnown,
                },
        };
      }
      // Never persist an invalid mark into price history (NaN fails the NOT
      // NULL constraint as a synchronous SQLite defect; 0/negative would
      // poison drift/volatility feeds). Snapshot writes are auxiliary and
      // fail open for both typed errors and synchronous driver defects.
      const snapshotPrice = positivePriceOrNull(pool.currentPrice);
      if (snapshotPrice === null) {
        console.warn("Snapshot skipped: invalid pool price", {
          pool: poolAddress,
          currentPrice: pool.currentPrice,
        });
      } else {
        yield* db.saveSnapshot({ ...buildPersistedSnapshot(), currentPrice: snapshotPrice }).pipe(
          Effect.catchCause((err) => {
            console.warn("Snapshot save failed", { pool: poolAddress, err });
            return Effect.void;
          }),
        );
      }
      return { previousSnapshot, previousSnapshots, w15Signals };
    });
  }

  /** Freeze-leg adjudication status from the token-risk overlay. */
  /** Freeze-enablement + stablecoin-trust classification per leg. */
  interface FreezeTrustClassification {
    readonly freezeEnabledX: boolean;
    readonly freezeEnabledY: boolean;
    readonly trustedX: boolean;
    readonly trustedY: boolean;
    readonly untrustedFreezeX: boolean;
    readonly untrustedFreezeY: boolean;
  }

  function classifyFreezeTrust(
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    authX: Effect.Success<ReturnType<typeof adapter.getMintAuthorities>> | null,
    authY: Effect.Success<ReturnType<typeof adapter.getMintAuthorities>> | null,
  ): FreezeTrustClassification {
    const freezeEnabledX = isFreezeAuthorityEnabled(
      datapiStats?.tokenXFreezeAuthorityDisabled,
      authX?.freezeAuthority,
    );
    const freezeEnabledY = isFreezeAuthorityEnabled(
      datapiStats?.tokenYFreezeAuthorityDisabled,
      authY?.freezeAuthority,
    );
    const trustedX = isTrustedMint(config.stablecoinMints, pool.tokenX);
    const trustedY = isTrustedMint(config.stablecoinMints, pool.tokenY);
    return {
      freezeEnabledX,
      freezeEnabledY,
      trustedX,
      trustedY,
      untrustedFreezeX: hasUntrustedFreeze(freezeEnabledX, trustedX),
      untrustedFreezeY: hasUntrustedFreeze(freezeEnabledY, trustedY),
    };
  }
  type FreezeLegStatus = "datapiVerified" | "sus" | "goPlusRisk" | "jupiterVerified" | "unknown";

  // Safety screening (fail-closed on positive signals, fail-open on
  // transport errors): Data-API flags, on-chain authorities, blacklists,
  // freeze-authority screening via the token-risk overlay. Returns a
  // rejected HOLD decision, or null when the pool passes.
  // oxlint-disable-next-line complexity -- ordered safety gate chain (blacklist, authorities, Token-2022, mint, freeze).
  function screenPoolSafety(
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    poolFeeAprPct: number,
    runnerConsecutiveCount: number,
    runnerAprOutlier: boolean,
    blacklistVerdictFromCache: boolean,
  ): Effect.Effect<
    { rejections: ReadonlyArray<AgentDecision> | null; mintAuthorityRunnerExempt: boolean },
    never
  > {
    const recordSafetyWarning = (content: string) =>
      memory
        .upsert({ category: "warning", content, poolAddress })
        .pipe(Effect.catch(() => Effect.void));
    const rejectForSafety = (reason: string): Effect.Effect<ReadonlyArray<AgentDecision>> =>
      Effect.gen(function* () {
        logger.warn("Pool rejected by safety screening", { pool: poolAddress, reason });
        yield* audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId,
            poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: `[safety] ${reason}`,
            riskResult: { approved: false, reason: `[safety] ${reason}` },
            executed: false,
            paperTrading: config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* recordSafetyWarning(`Safety screening rejected ${poolAddress}: ${reason}`);
        return [];
      });
    // oxlint-disable-next-line complexity -- ordered safety gate chain (blacklist, authorities, Token-2022, mint, freeze).
    return Effect.gen(function* () {
      // 1. Meteora Data API flags: is_blacklisted, freeze_authority_disabled.
      if (datapiStats !== null && datapiStats.isBlacklisted !== false) {
        const isBlacklisted = datapiStats.isBlacklisted === true;
        const blacklistReason = isBlacklisted
          ? "Meteora Data API flags pool as blacklisted"
          : "Meteora Data API blacklist flag is missing or invalid";
        // The only verdict quarantined on the candidate: a third-party
        // blacklist that is never exempted by any config flag, so there is no
        // operator action that could legitimately rehabilitate it. A verdict
        // preserved from an unexpired universe row after a FAILED detail
        // refresh blocks entry but is NOT terminal — a later successful
        // detail response with explicit false clears it.
        if (isBlacklisted && !blacklistVerdictFromCache) {
          yield* rejectCandidatesForPool(poolAddress, blacklistReason);
        }
        return {
          rejections: yield* rejectForSafety(blacklistReason),
          mintAuthorityRunnerExempt: false,
        };
      }
      // 2. On-chain mint accounts: mint authority doubles as the documented
      //    deployer fallback for the deployer blacklist.
      type MintAuthorityOutcome =
        | {
            readonly ok: true;
            readonly auth: Effect.Success<ReturnType<typeof adapter.getMintAuthorities>>;
          }
        | { readonly ok: false; readonly error: string };
      const fetchAuthorities = (mint: string): Effect.Effect<MintAuthorityOutcome, never> =>
        adapter.getMintAuthorities(mint).pipe(
          Effect.map((auth) => ({ ok: true as const, auth })),
          Effect.catch((err) => {
            const error = err instanceof Error ? err.message : String(err);
            logger.warn(
              "Mint authority fetch failed — skipping on-chain authority screening (fail-open in paper; live Token-2022 fails closed)",
              { pool: poolAddress, mint, err: String(err) },
            );
            return Effect.succeed({ ok: false as const, error });
          }),
        );
      const [authorityOutcomeX, authorityOutcomeY] = yield* Effect.all([
        fetchAuthorities(pool.tokenX),
        fetchAuthorities(pool.tokenY),
      ]);
      const authX = authorityOutcomeX.ok ? authorityOutcomeX.auth : null;
      const authY = authorityOutcomeY.ok ? authorityOutcomeY.auth : null;
      // Deterministic Token-2022 raw-TLV safety screen (both legs). Dangerous
      // extensions are hard-rejected in live AND paper; RPC/decode failures
      // fail CLOSED on live ENTER (paper keeps its fail-open resilience).
      function checkToken2022Safety(): string | null {
        const failures: string[] = [];
        const legs = [
          { mint: pool.tokenX, symbol: pool.tokenXSymbol, auth: authX, outcome: authorityOutcomeX },
          { mint: pool.tokenY, symbol: pool.tokenYSymbol, auth: authY, outcome: authorityOutcomeY },
        ];
        for (const leg of legs) {
          if (!leg.outcome.ok) {
            if (config.paperTrading !== true) {
              failures.push(
                `${leg.symbol} (${leg.mint}): mint safety read failed — ${leg.outcome.error} (fail-closed on live ENTER)`,
              );
            }
            continue;
          }
          if (leg.auth?.token2022Safe === false) {
            const reasons =
              leg.auth.token2022RejectReasons !== undefined &&
              leg.auth.token2022RejectReasons.length > 0
                ? leg.auth.token2022RejectReasons.join("; ")
                : "unsafe Token-2022 mint extension";
            failures.push(`${leg.symbol} (${leg.mint}): ${reasons}`);
          }
        }
        if (failures.length === 0) return null;
        return `[token2022-screen] ${failures.join("; ")}`;
      }

      const token2022Reject = checkToken2022Safety();
      if (token2022Reject !== null) {
        return {
          rejections: yield* rejectForSafety(token2022Reject),
          mintAuthorityRunnerExempt: false,
        };
      }
      // G5 transfer-tax screen (rule: abnormal transfer taxes are
      // inadmissible — high fees never override a failed safety gate).
      function checkTransferFeeLegs(): Effect.Effect<string | null, never> {
        if (config.allowTransferFeeTokens === true) return Effect.succeed(null);
        const feeLegs = [
          { mint: pool.tokenX, symbol: pool.tokenXSymbol, auth: authX },
          { mint: pool.tokenY, symbol: pool.tokenYSymbol, auth: authY },
        ];
        const feeChargingLegs = feeLegs.filter((leg) => leg.auth?.transferFeeEnabled === true);
        if (feeChargingLegs.length === 0) return Effect.succeed(null);
        return Effect.succeed(
          `leg ${feeChargingLegs
            .map((leg) => leg.symbol)
            .join(", ")} charges a transfer fee (ALLOW_TRANSFER_FEE_TOKENS not enabled)`,
        );
      }

      const feeReject = yield* checkTransferFeeLegs();
      if (feeReject) {
        // NOT a candidate quarantine: whether a transfer-fee leg is allowed is
        // config-dependent (ALLOW_TRANSFER_FEE_TOKENS), so the verdict must stay
        // re-evaluable. `rejected` has no outgoing edge.
        return { rejections: yield* rejectForSafety(feeReject), mintAuthorityRunnerExempt: false };
      }
      // ─── Hot-lane rug precondition — mint authority (market-scan/runner) ──
      // A non-trusted leg with a live mint authority (not renounced) lets the
      // dev mint+dump. Trusted legs (stables + SOL) are exempt.
      // AX-R: a runner-classified pool (datapi APR at/above the runner floor,
      // persistence-confirmed) whose minted leg has freeze disabled and a real
      // holder base is exempted by `isMintAuthorityRunnerExemptLeg`; the entry
      // is then size-capped at launch sizing via the threaded flag. Holders
      // come from the ranked universe row (PoolState/datapiStats carry none);
      // unknown holders fail closed inside the predicate.
      function runnerExemptMintSet(): ReadonlySet<string> {
        const discovered = marketRankedByAddress.get(poolAddress)?.pool;
        const holdersFor = (mint: string): number | undefined =>
          discovered === undefined
            ? undefined
            : mint === discovered.tokenX
              ? discovered.tokenXHolders
              : mint === discovered.tokenY
                ? discovered.tokenYHolders
                : undefined;
        const legParams = (
          mint: string,
          auth: { mintAuthority: string | null; freezeAuthority: string | null } | null,
        ) => ({
          allowMintAuthorityRunner: config.marketScanAllowMintAuthorityRunner,
          runnerEnabled: config.marketScanRunnerEnabled,
          statsSource: pool.statsSource,
          feeAprPct: poolFeeAprPct,
          runnerMinFeeApr: config.marketScanRunnerMinFeeApr,
          consecutiveAboveFloor: runnerConsecutiveCount,
          confirmCycles: config.marketScanRunnerConfirmCycles,
          aprOutlier: runnerAprOutlier,
          maxSizeUsd: config.marketScanMintAuthorityRunnerMaxSizeUsd,
          freezeDisabled: auth !== null && auth.freezeAuthority === null,
          holders: holdersFor(mint),
          minHolders: config.marketScanMinHolders ?? 1000,
        });
        const stablecoinMints = config.stablecoinMints ?? new Set<string>();
        const legExempt = (
          mint: string,
          auth: { mintAuthority: string | null; freezeAuthority: string | null } | null,
        ): boolean => {
          if (auth?.mintAuthority == null) return false;
          if (isStableOrSol(mint, stablecoinMints)) return false;
          return isMintAuthorityRunnerExemptLeg(legParams(mint, auth));
        };
        const exempt = new Set<string>();
        if (legExempt(pool.tokenX, authX)) exempt.add(pool.tokenX);
        if (legExempt(pool.tokenY, authY)) exempt.add(pool.tokenY);
        return exempt;
      }
      function checkMintAuthorityGate(): Effect.Effect<
        { reject: string | null; runnerExempt: boolean },
        never
      > {
        if (!marketScanPools.has(poolAddress)) {
          // The renounce REJECT stays market-scan-only (watchlist/launch
          // pools were never renounce-gated), but a runner-classified pool
          // admitted via any managed path still carries the AX-R size cap
          // when the exemption conditions hold — the cap is a launch-dispatch
          // safeguard, not a market-membership perk.
          return Effect.succeed({
            reject: null,
            runnerExempt: runnerExemptMintSet().size > 0,
          });
        }
        const exemptMints = runnerExemptMintSet();
        const reject = mintAuthorityRejectReason(
          [
            {
              symbol: pool.tokenXSymbol,
              mint: pool.tokenX,
              mintAuthority: authX?.mintAuthority,
              verified: datapiStats?.tokenXVerified ?? undefined,
            },
            {
              symbol: pool.tokenYSymbol,
              mint: pool.tokenY,
              mintAuthority: authY?.mintAuthority,
              verified: datapiStats?.tokenYVerified ?? undefined,
            },
          ],
          config.stablecoinMints ?? new Set<string>(),
          config.marketScanRequireRenouncedMint,
          config.marketScanVerifiedExemptMinTvlUsd,
          pool.tvlUsd,
          exemptMints,
        );
        return Effect.succeed({
          reject,
          runnerExempt: reject === null && exemptMints.size > 0,
        });
      }

      const mintGate = yield* checkMintAuthorityGate();
      if (mintGate.reject) {
        return {
          rejections: yield* rejectForSafety(mintGate.reject),
          mintAuthorityRunnerExempt: false,
        };
      }
      const mintAuthorityRunnerExempt = mintGate.runnerExempt;
      if (mintAuthorityRunnerExempt) {
        logger.info(
          "[mint-authority-runner] Live mint authority exempted for runner pool — entry will be size-capped",
          { pool: poolAddress },
        );
      }
      // Deterministic local rejection precedes any network lookup: a pool
      // whose token or deployer is already in the loaded blacklist rejects
      // here, without consuming the token-risk overlay's fetch budget/timeout.
      const blacklistRejection = yield* blacklist
        .checkPool(
          poolAddress,
          pool.tokenX,
          pool.tokenY,
          resolveMintAuthority(authX),
          resolveMintAuthority(authY),
        )
        .pipe(
          // SAFETY: The preceding branch or fixture establishes the asserted contract before this operation.
          Effect.as(null as string | null),
          Effect.catchIf(
            (err): err is BlacklistError => err instanceof BlacklistError,
            (err) => Effect.succeed(err.message),
          ),
          Effect.catch((err) => {
            logger.warn("Blacklist check failed — proceeding (fail-open)", {
              pool: poolAddress,
              err: String(err),
            });
            return Effect.succeed(null);
          }),
        );
      if (blacklistRejection !== null) {
        // NOT a candidate quarantine: the token/deployer blacklist is
        // operator-maintained, so a later correction must be able to recover
        // the candidate. `rejected` has no outgoing edge.
        return {
          rejections: yield* rejectForSafety(blacklistRejection),
          mintAuthorityRunnerExempt: false,
        };
      }

      // 4. Freeze authority screening: a freeze-enabled untrusted leg is
      //    adjudicated by the lazy Jupiter/Data-API token-risk overlay.
      return {
        rejections: yield* screenFreezeAuthority(
          poolAddress,
          cycleId,
          pool,
          datapiStats,
          authX,
          authY,
        ),
        mintAuthorityRunnerExempt,
      };
    });
  }

  // Per-leg trust exemption: a freeze-enabled leg is exempt when its mint is
  // on the trusted stablecoin allowlist (STABLECOIN_MINTS). The pool is
  // rejected only when a NON-trusted leg has freeze authority enabled. Data
  // API blacklisting above stays fail-closed — the allowlist never exempts it.
  function screenFreezeAuthority(
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    authX: Effect.Success<ReturnType<typeof adapter.getMintAuthorities>> | null,
    authY: Effect.Success<ReturnType<typeof adapter.getMintAuthorities>> | null,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    const recordSafetyWarning = (content: string) =>
      memory
        .upsert({ category: "warning", content, poolAddress })
        .pipe(Effect.catch(() => Effect.void));
    const rejectForSafety = (reason: string): Effect.Effect<ReadonlyArray<AgentDecision>> =>
      Effect.gen(function* () {
        logger.warn("Pool rejected by safety screening", { pool: poolAddress, reason });
        yield* audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId,
            poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: `[safety] ${reason}`,
            riskResult: { approved: false, reason: `[safety] ${reason}` },
            executed: false,
            paperTrading: config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* recordSafetyWarning(`Safety screening rejected ${poolAddress}: ${reason}`);
        return [];
      });
    return Effect.gen(function* () {
      const {
        freezeEnabledX,
        freezeEnabledY,
        trustedX,
        trustedY,
        untrustedFreezeX,
        untrustedFreezeY,
      } = classifyFreezeTrust(pool, datapiStats, authX, authY);
      if (!(freezeEnabledX || freezeEnabledY)) return null;
      if (!untrustedFreezeX && !untrustedFreezeY) {
        // Every freeze-enabled leg is a trusted stablecoin — exempt.
        const exempted = describeExemptedFreezeLegs(
          pool,
          freezeEnabledX,
          trustedX,
          freezeEnabledY,
          trustedY,
        );
        logger.info("Freeze authority exempted via trusted stablecoin allowlist", {
          pool: poolAddress,
          exempted,
        });
        return null;
      }
      // Token-risk overlay (Wave 18): smart detection for UNTRUSTED
      // freeze-enabled legs. LAZY — Jupiter is consulted only when the
      // overlay is enabled AND an untrusted leg is freeze-enabled.
      function consultFreezeRiskOverlay(): Effect.Effect<
        ReadonlyMap<string, TokenRiskSignal>,
        never
      > {
        if (!tokenRiskScreeningEnabled(config)) {
          return Effect.succeed(new Map<string, TokenRiskSignal>());
        }
        return Effect.promise(() => consultTokenRisks([pool.tokenX, pool.tokenY], config));
      }

      const riskByMint = yield* consultFreezeRiskOverlay();
      const flaggedLegs = classifyFreezeLegs(
        pool,
        datapiStats,
        untrustedFreezeX,
        untrustedFreezeY,
        riskByMint,
      );
      const susLegs = flaggedLegs.filter((leg) => leg.status === "sus");
      if (susLegs.length > 0) {
        return yield* rejectForSafety(
          `Jupiter token audit flags ${describeFreezeLegs(susLegs)} as suspicious (isSus) with freeze authority enabled`,
        );
      }
      const goPlusLegs = flaggedLegs.filter((leg) => leg.status === "goPlusRisk");
      if (goPlusLegs.length > 0) {
        return yield* rejectForSafety(
          `GoPlus token security flags ${describeFreezeLegs(goPlusLegs)} as a contract-level risk with freeze authority enabled`,
        );
      }
      return yield* resolveUnknownFreezeLegs(poolAddress, cycleId, flaggedLegs);
    });
  }

  /** Adjudicate untrusted freeze-enabled legs (isSus first — no exemption cancels it). */
  function classifyFreezeLegs(
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    untrustedFreezeX: boolean,
    untrustedFreezeY: boolean,
    riskByMint: ReadonlyMap<string, TokenRiskSignal>,
  ): Array<{ symbol: string; mint: string; status: FreezeLegStatus }> {
    // isSus and GoPlus hard-risk are checked BEFORE any exemption: a
    // flagged token is rejected even if the Data API marks it verified —
    // one spoofed positive must not cancel the only hard rejects.
    const classifyLeg = (
      flagged: boolean,
      datapiVerified: boolean,
      mint: string,
    ): FreezeLegStatus | null => {
      if (!flagged) return null;
      const signal = riskByMint.get(mint);
      if (signal?.isSus === true) return "sus";
      if (signal?.goPlusHardRisk != null) return "goPlusRisk";
      if (datapiVerified) return "datapiVerified";
      if (signal?.isVerified === true) return "jupiterVerified";
      return "unknown";
    };
    const flaggedLegs: Array<{ symbol: string; mint: string; status: FreezeLegStatus }> = [];
    const legXStatus = classifyLeg(
      untrustedFreezeX,
      datapiStats?.tokenXVerified === true,
      pool.tokenX,
    );
    if (legXStatus !== null) {
      flaggedLegs.push({ symbol: pool.tokenXSymbol, mint: pool.tokenX, status: legXStatus });
    }
    const legYStatus = classifyLeg(
      untrustedFreezeY,
      datapiStats?.tokenYVerified === true,
      pool.tokenY,
    );
    if (legYStatus !== null) {
      flaggedLegs.push({ symbol: pool.tokenYSymbol, mint: pool.tokenY, status: legYStatus });
    }
    return flaggedLegs;
  }

  /** Describe flagged legs for audit strings. */
  function describeFreezeLegs(legs: ReadonlyArray<{ symbol: string; mint: string }>): string {
    return legs.map((leg) => `${leg.symbol} (${leg.mint})`).join(" and ");
  }

  /** Verified legs pass with provenance; unknown legs smart-screen or strictly reject. */
  function resolveUnknownFreezeLegs(
    poolAddress: string,
    cycleId: string,
    flaggedLegs: Array<{ symbol: string; mint: string; status: FreezeLegStatus }>,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    const recordSafetyWarning = (content: string) =>
      memory
        .upsert({ category: "warning", content, poolAddress })
        .pipe(Effect.catch(() => Effect.void));
    const rejectForSafety = (reason: string): Effect.Effect<ReadonlyArray<AgentDecision>> =>
      Effect.gen(function* () {
        logger.warn("Pool rejected by safety screening", { pool: poolAddress, reason });
        yield* audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId,
            poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: `[safety] ${reason}`,
            riskResult: { approved: false, reason: `[safety] ${reason}` },
            executed: false,
            paperTrading: config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* recordSafetyWarning(`Safety screening rejected ${poolAddress}: ${reason}`);
        return [];
      });
    return Effect.gen(function* () {
      for (const leg of flaggedLegs) {
        if (leg.status === "datapiVerified") {
          logger.warn("Freeze authority exempted via Data API verification", {
            pool: poolAddress,
            token: `${leg.symbol} (${leg.mint})`,
          });
          yield* recordSafetyWarning(
            `${leg.symbol} (${leg.mint}) is a verified token (Meteora Data API) with freeze authority — exempted`,
          );
        } else if (leg.status === "jupiterVerified") {
          logger.warn("Freeze authority passed via Jupiter verification", {
            pool: poolAddress,
            token: `${leg.symbol} (${leg.mint})`,
          });
          yield* recordSafetyWarning(
            `${leg.symbol} (${leg.mint}) is a Jupiter Verified token with freeze authority — passed by risk overlay`,
          );
        }
      }
      const unknownLegs = flaggedLegs.filter((leg) => leg.status === "unknown");
      if (unknownLegs.length > 0) {
        if (config.freezeSmartScreening === true) {
          // Smart screening: pass the untrusted freeze-enabled pool through to
          // the quality pipeline (pre-filters / confidence / risk gates remain
          // the backstop). No rejected [safety] HOLD audit — the pool genuinely
          // continues processing.
          logger.warn("Freeze authority passed to quality pipeline (smart screening)", {
            pool: poolAddress,
            freezeEnabled: describeFreezeLegs(unknownLegs),
          });
          yield* recordSafetyWarning(
            `Freeze authority enabled on ${describeFreezeLegs(unknownLegs)} for ${poolAddress}; FREEZE_SMART_SCREENING active — quality pipeline decides`,
          );
        } else {
          return yield* rejectForSafety(
            `Freeze authority enabled on ${describeFreezeLegs(unknownLegs)}; add trusted stablecoin mints to STABLECOIN_MINTS to exempt, or set FREEZE_SMART_SCREENING=true`,
          );
        }
      }
      return null;
    });
  }

  /** Entry pre-filter + memory recall (null = positionless pool skipped). Metrics
   * are computed inline by the caller so the hot-window lane keeps its
   * original position between the metric warning and the pre-filter. */
  function gatePoolQuality(
    poolAddress: string,
    pool: PoolState,
    metrics: PoolMetrics,
    hotLaneOwnsPool: boolean,
    prospectiveLane: LaneId,
  ) {
    return Effect.gen(function* () {
      const laneT = laneThresholds[prospectiveLane];
      const entryEligible = strategy.passesPreFilter(
        pool,
        metrics.volumeAuthenticity,
        metrics.binUtilization,
        config.minPoolTvlUsd,
        laneT.volumeAuthThreshold,
        laneT.minBinUtilization,
        hasMeasuredVolume(metrics),
        metrics.binUtilizationKnown,
      );
      if (!entryEligible) {
        logger.debug("Pool failed entry pre-filter", {
          pool: poolAddress,
          reasons: preFilterFailures({
            tvlUsd: pool.tvlUsd,
            authScore: metrics.volumeAuthenticity,
            binUtilization: metrics.binUtilization,
            minTvlUsd: config.minPoolTvlUsd,
            minAuthScore: laneT.volumeAuthThreshold,
            minBinUtilization: laneT.minBinUtilization,
            authKnown: hasMeasuredVolume(metrics),
            binUtilizationKnown: metrics.binUtilizationKnown,
          }),
        });
        // Deteriorating liquidity/volume must not suppress the very exits
        // that protect positions from that deterioration.
        if (!hotLaneOwnsPool && positionsForPool(trackedPositions, poolAddress).length === 0) {
          return null;
        }
      }
      // Check memory for warnings. AX-PERF: the KNN recall (embedding +
      // expanding-window vec0 queries) only fed the deleted sync agent
      // prompt; the deterministic boolean is a SQL existence check and no
      // recall runs. Fail-open to false either way.
      const warnings: Array<{ category: string; createdAt: number }> = [];
      const hasRecentWarning = yield* db
        .hasRecentPoolWarning(poolAddress, Date.now() - 7 * 24 * 60 * 60 * 1000)
        .pipe(Effect.catch(() => Effect.succeed(false)));
      return { metrics, warnings, hasRecentWarning, entryEligible };
    });
  }

  /** Hot-window daily state: loss-halt flag, day key, consumed trip budget. */
  function readHotWindowDayState(nowMs: number, dailyLossHaltUsd: number) {
    return Effect.gen(function* () {
      // Daily loss halt: sum today's closed hot-window realized PnL.
      // AX-PERF: SQL-side sum over today's hot-window closes (UTC day window
      // == hotWindowDayKey equality) instead of the full closed ledger.
      let halted = false;
      const dayKey = hotWindowDayKey(nowMs);
      const todaysRealizedHot = yield* db
        .getHotWindowRealizedSumSince(utcDayStart(nowMs))
        .pipe(Effect.catch(() => Effect.succeed(0)));
      if (todaysRealizedHot < -dailyLossHaltUsd) halted = true;
      // Trip budget for today.
      const tripsRaw = yield* db
        .getMetadata(`hot_trips:${dayKey}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const tripsToday = tripsRaw === null ? 0 : Number(tripsRaw) || 0;
      return { halted, dayKey, tripsToday };
    });
  }

  /** Fresh/requalified hot-window candidate TVL: the data-API print wins when valid. */
  function hotWindowEffectiveTvlUsd(pool: PoolState, datapiStats: MeteoraPoolStats | null): number {
    if (datapiStats === null) return pool.tvlUsd;
    if (!Number.isFinite(datapiStats.tvlUsd) || datapiStats.tvlUsd <= 0) return pool.tvlUsd;
    return datapiStats.tvlUsd;
  }

  /** Hot-window config bundle for one pool-cycle. */
  interface HotWindowCycleConfig {
    readonly enabled: true;
    readonly entrySizeUsd: number;
    readonly maxPoolTvlUsd: number;
    readonly minPoolTvlUsd: number;
    readonly printingRatio1h: number;
    readonly minSharePct: number;
    readonly maxSharePct: number;
    readonly holdMaxMs: number;
    readonly maxTripsPerDay: number;
    readonly dailyLossHaltUsd: number;
    readonly maxOpen: number;
    readonly lossReentryBlockMs: number;
    readonly volumeSpike:
      | {
          readonly baselineWindow: number;
          readonly spikeRatio: number;
          readonly minPoints: number;
          readonly minVolumeUsd: number;
        }
      | undefined;
    readonly shortWindowVolume:
      | {
          readonly minVolume1mUsd: number;
          readonly minVolume5mUsd: number;
        }
      | undefined;
  }

  /** Exit lifecycle for held hot positions. */
  function evaluateHotWindowExits(
    hotPositions: PositionRecord[],
    hotCfg: HotWindowCycleConfig,
    nowMs: number,
    halted: boolean,
  ): AgentDecision[] {
    const hotDecisions: Array<AgentDecision> = [];
    for (const p of hotPositions) {
      const exitEval = evaluateHotWindowExit({
        config: hotCfg,
        ageMs: nowMs - p.timestamp,
        outOfRangeSince: p.outOfRangeSince,
        halted,
      });
      if (exitEval.exit) {
        hotDecisions.push({
          action: "EXIT",
          poolAddress: p.poolAddress,
          positionId: p.positionId,
          confidence: 1,
          reasoning: `[hot-window:${exitEval.reason}] ${p.positionId} (halted=${halted}, age ${((nowMs - p.timestamp) / 60_000).toFixed(0)}m, hold ${hotCfg.holdMaxMs / 60_000}m)`,
        });
      }
    }
    return hotDecisions;
  }

  /** ENTER a currently-printing, correctly-sized pool (no hot held, no non-hot held). */
  function qualifyHotWindowEnter(
    poolAddress: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    hotCfg: HotWindowCycleConfig,
    nowMs: number,
    tripsToday: number,
  ): Effect.Effect<
    { readonly hotEnter: AgentDecision | null; readonly hotSkipReason: string },
    never
  > {
    return Effect.gen(function* () {
      // Flash trigger B (volume burst): fees lag volume, so a measured
      // burst against the pool's OWN trailing snapshot baseline is the
      // EARLY entry signal while the 1h fee ratio still lags its floor.
      // Measured stats only (datapi/gecko rows); modeled heuristic volume
      // never classifies. Fail-open: thin history or unmeasured source →
      // no verdict → trigger A rules alone.
      function detectHotVolumeBurst(): Effect.Effect<
        { readonly verdict: VolumeSpikeResult | null; readonly measuredVolume24h: number | null },
        never
      > {
        return Effect.gen(function* () {
          if (
            hotCfg.volumeSpike === undefined ||
            (pool.statsSource !== "datapi" && pool.statsSource !== "geckoterminal")
          ) {
            return { verdict: null, measuredVolume24h: null };
          }
          const volWindowMs = Math.max(
            30 * 60_000,
            (hotCfg.volumeSpike.baselineWindow + 3) * (config.scanIntervalMs ?? 600_000),
          );
          const volSnaps = yield* db
            .getLightSnapshots(poolAddress, nowMs - volWindowMs, nowMs)
            .pipe(
              Effect.catch(() =>
                // SAFETY: The fallback literal satisfies the declared readonly array type.
                Effect.succeed([] as ReadonlyArray<PoolSnapshot>),
              ),
            );
          const measuredVols = volSnaps
            .filter((s) => s.statsSource === "datapi" || s.statsSource === "geckoterminal")
            .map((s) => s.volume24hUsd);
          if (measuredVols.length === 0) {
            return { verdict: null, measuredVolume24h: null };
          }
          return {
            verdict: detectVolumeSpike({
              volumes: measuredVols,
              baselineWindow: hotCfg.volumeSpike.baselineWindow,
              spikeRatio: hotCfg.volumeSpike.spikeRatio,
              minPoints: hotCfg.volumeSpike.minPoints,
            }),
            measuredVolume24h: pool.volume24hUsd,
          };
        });
      }

      function readShortWindowVolumes(): Effect.Effect<
        { readonly volume1mUsd: number | null; readonly volume5mUsd: number | null },
        never
      > {
        if (hotCfg.shortWindowVolume === undefined) {
          return Effect.succeed({ volume1mUsd: null, volume5mUsd: null });
        }
        if (pool.statsSource !== "datapi" && pool.statsSource !== "geckoterminal") {
          return Effect.succeed({ volume1mUsd: null, volume5mUsd: null });
        }
        return Effect.gen(function* () {
          const now = Date.now();
          const snaps = yield* db.getLightSnapshots(poolAddress, now - 10 * 60_000, now).pipe(
            Effect.catch(() =>
              // SAFETY: The fallback literal satisfies the declared readonly array type.
              Effect.succeed([] as ReadonlyArray<PoolSnapshot>),
            ),
          );
          const readings = snaps
            .filter((s) => s.statsSource === "datapi" || s.statsSource === "geckoterminal")
            .map((s) => ({ tsMs: s.timestamp, volume24hUsd: s.volume24hUsd }));
          return computeShortWindowVolumes({
            readings,
            nowMs: now,
            maxStalenessMs: Math.max(5 * 60_000, 2 * (config.scanIntervalMs ?? 600_000)),
          });
        });
      }

      const burst = yield* detectHotVolumeBurst();
      const volumeSpikeVerdict = burst.verdict;
      const measuredVolume24h = burst.measuredVolume24h;
      const shortVolumes = yield* readShortWindowVolumes();
      const enterEval = evaluateHotWindowEnter({
        config: hotCfg,
        feeTvlRatio1h: datapiStats?.feeTvlRatio1h ?? null,
        tvlUsd: hotWindowEffectiveTvlUsd(pool, datapiStats),
        volumeSpike: volumeSpikeVerdict,
        volume24hUsd: measuredVolume24h,
        volume1mUsd: shortVolumes.volume1mUsd,
        volume5mUsd: shortVolumes.volume5mUsd,
      });
      if (enterEval.qualify) {
        const burstEntry = isHotBurstEntry(
          volumeSpikeVerdict,
          datapiStats?.feeTvlRatio1h,
          hotCfg.printingRatio1h,
        );
        return {
          hotEnter: {
            action: "ENTER",
            poolAddress,
            confidence: 0.7,
            reasoning: buildHotEnterReasoning(
              burstEntry,
              volumeSpikeVerdict?.ratio ?? null,
              datapiStats?.feeTvlRatio1h,
              pool.tvlUsd,
              enterEval.sizeUsd,
              tripsToday,
              hotCfg.maxTripsPerDay,
            ),
            positionSizeUsd: enterEval.sizeUsd,
            positionMode: "hot-window",
            entryStrategySpec: config.hotWindowEntryStrategyType ?? "spot",
          } as const,
          hotSkipReason: "",
        };
      }
      return { hotEnter: null, hotSkipReason: enterEval.rejectReason ?? "rejected" };
    });
  }

  // ── Hot-window capture lane ──────────────────────────────────────────
  // A config-gated high-frequency lane that ONLY enters a pool currently
  // printing fees within a depth band so a tiny entry captures a meaningful
  // share. It fully owns any pool it holds a hot position on or is about to
  // enter — the generic loop is skipped for owned pools (no double-entry).
  // Returns decisions to emit, or null to fall through to the generic loop.
  function buildHotWindowShortWindowVolume():
    | { readonly minVolume1mUsd: number; readonly minVolume5mUsd: number }
    | undefined {
    const minVolume1mUsd = numberOrDefault(config.hotWindowMinVolume1mUsd, 0);
    const minVolume5mUsd = numberOrDefault(config.hotWindowMinVolume5mUsd, 0);
    if (!(minVolume1mUsd > 0 && minVolume5mUsd > 0)) return undefined;
    return { minVolume1mUsd, minVolume5mUsd };
  }

  /** Build the hot-window config bundle from operator config (pure). */
  function buildHotWindowConfig(): HotWindowCycleConfig {
    return {
      enabled: true,
      ...resolveHotWindowSizeBand(
        config.hotWindowEntrySizeUsd,
        config.hotWindowMaxPoolTvlUsd,
        config.hotWindowMinPoolTvlUsd,
        config.hotWindowPrintingRatio1h,
      ),
      minSharePct: config.hotWindowMinSharePct ?? 0.005,
      maxSharePct: config.hotWindowMaxSharePct ?? 0.05,
      holdMaxMs: config.hotWindowHoldMaxMs ?? 1_800_000,
      maxTripsPerDay: config.hotWindowMaxTripsPerDay ?? 30,
      dailyLossHaltUsd: config.hotWindowDailyLossHaltUsd ?? 3,
      maxOpen: config.hotWindowMaxOpen ?? 2,
      lossReentryBlockMs: config.hotWindowReentryBlockMs ?? 3_600_000,
      volumeSpike: buildHotWindowVolumeSpike(
        config.flashVolumeTriggerEnabled,
        config.flashBaselineWindow,
        config.flashMinSpikeRatio,
        config.flashMinVolumeUsd,
      ),
      shortWindowVolume: buildHotWindowShortWindowVolume(),
    };
  }

  function runHotWindowLane(
    poolAddress: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    suppressEnter: boolean,
    datapiStatsObservedAtMs: number | null = null,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    if (config.hotWindowEnabled !== true) return Effect.succeed(null);
    return Effect.gen(function* () {
      const nowMs = Date.now();
      const allPoolPositions = positionsForPool(trackedPositions, poolAddress);
      const hotPositions = allPoolPositions.filter((p) => p.positionMode === "hot-window");
      const nonHotHeld = allPoolPositions.filter((p) => p.positionMode !== "hot-window").length > 0;
      const hotCfg = buildHotWindowConfig();
      const dayState = yield* readHotWindowDayState(nowMs, hotCfg.dailyLossHaltUsd);
      // Exit lifecycle for held hot positions.
      const hotDecisions = evaluateHotWindowExits(hotPositions, hotCfg, nowMs, dayState.halted);
      /** Refresh stale reused universe stats before a hot-window ENTER (fail closed on failure). */
      function resolveFreshCandidateStats(): Effect.Effect<
        { readonly stats: MeteoraPoolStats | null; readonly skipReason: string | null },
        never
      > {
        if (!needsHotWindowStatsRefresh(datapiStatsObservedAtMs, nowMs)) {
          return Effect.succeed({ stats: datapiStats, skipReason: null });
        }
        const observedAgeMs =
          datapiStatsObservedAtMs !== null ? nowMs - datapiStatsObservedAtMs : null;
        return Effect.gen(function* () {
          const fresh = yield* meteoraDatapi.getPoolData(poolAddress);
          if (fresh === null) {
            logger.warn(
              "Hot-window: stale candidate stats could not be refreshed — skipping ENTER",
              { pool: poolAddress, observedAgeMs },
            );
            return { stats: datapiStats, skipReason: "stale-stats-refresh-failed" };
          }
          logger.info("Hot-window: refreshed stale candidate stats before ENTER", {
            pool: poolAddress,
            observedAgeMs,
            feeTvlRatio1h: fresh.feeTvlRatio1h,
            tvlUsd: fresh.tvlUsd,
          });
          return { stats: fresh, skipReason: null };
        });
      }
      /** Cheap capacity/day-budget conditions checked before any hot-window refresh. */
      function hotEnterCapacitySkipReason(
        hotPositions: PositionRecord[],
        nonHotHeld: boolean,
        dayState: { readonly halted: boolean; readonly tripsToday: number },
        hotCfg: HotWindowCycleConfig,
      ): string | null {
        if (hotPositions.length > 0) return "already-holding-hot";
        if (dayState.halted) return "daily-loss-halt";
        if (nonHotHeld) return "non-hot-held";
        const openHot = Array.from(trackedPositions.values()).filter(
          (p) => p.positionMode === "hot-window",
        ).length;
        if (openHot >= hotCfg.maxOpen) return "open-cap";
        if (dayState.tripsToday >= hotCfg.maxTripsPerDay) return "trip-budget";
        return null;
      }

      /** AX-X loss re-entry block: fresh closed-row read, fail-open on errors. */
      function hotLossReentryBlockReason(
        hotCfg: HotWindowCycleConfig,
        nowMs: number,
      ): Effect.Effect<string | null, never> {
        if (!(hotCfg.lossReentryBlockMs > 0)) return Effect.succeed(null);
        const readLatestLoss = db.getLatestHotWindowLossCloseAt;
        return Effect.gen(function* () {
          const latestLossCloseAtMs = readLatestLoss
            ? yield* readLatestLoss(poolAddress, nowMs - hotCfg.lossReentryBlockMs).pipe(
                Effect.catch(() => Effect.succeed(null)),
              )
            : null;
          return isHotLossReentryBlocked({
            blockMs: hotCfg.lossReentryBlockMs,
            latestLossCloseAtMs,
            nowMs,
          })
            ? "loss-reentry-block"
            : null;
        });
      }

      // ENTER a currently-printing, correctly-sized pool (only when this pool
      // holds no hot position and carries no non-hot position this cycle).
      function resolveHotEnter(
        hotPositions: PositionRecord[],
        nonHotHeld: boolean,
        dayState: { readonly halted: boolean; readonly tripsToday: number },
        hotCfg: HotWindowCycleConfig,
        nowMs: number,
      ): Effect.Effect<
        { readonly hotEnter: AgentDecision | null; readonly hotSkipReason: string | null },
        never
      > {
        return Effect.gen(function* () {
          const capacityReason = hotEnterCapacitySkipReason(
            hotPositions,
            nonHotHeld,
            dayState,
            hotCfg,
          );
          if (capacityReason !== null) return { hotEnter: null, hotSkipReason: capacityReason };
          const lossReason = yield* hotLossReentryBlockReason(hotCfg, nowMs);
          if (lossReason !== null) return { hotEnter: null, hotSkipReason: lossReason };
          const freshStats = yield* resolveFreshCandidateStats();
          if (freshStats.skipReason !== null) {
            return { hotEnter: null, hotSkipReason: freshStats.skipReason };
          }
          const entered = yield* qualifyHotWindowEnter(
            poolAddress,
            pool,
            freshStats.stats,
            hotCfg,
            nowMs,
            dayState.tripsToday,
          );
          if (entered.hotEnter === null) {
            return { hotEnter: null, hotSkipReason: entered.hotSkipReason };
          }
          return { hotEnter: entered.hotEnter, hotSkipReason: null };
        });
      }

      // Entry safety rejection blocks NEW entries only — held-position exit
      // evaluation (timebox/OOR/daily-loss above) always runs. Research mode
      // also skips new hot admission so a qualifying hot pool cannot leave a
      // non-null hotLane that blocks the research launch path; held hot exits
      // still evaluate/return above.
      const suppressReason = solBidResearchActive(config.solBidResearchEnabled, config.paperTrading)
        ? "research-lane-active"
        : suppressEnter
          ? "safety-rejected"
          : null;
      const hotEnterState =
        suppressReason !== null
          ? { hotEnter: null, hotSkipReason: suppressReason }
          : yield* resolveHotEnter(hotPositions, nonHotHeld, dayState, hotCfg, nowMs);
      const hotEnter = hotEnterState.hotEnter;
      const hotSkipReason = hotEnterState.hotSkipReason;
      // Funnel audit: every pool the lane does not enter gets one
      // attributable skip line so the idle lane is never a silent black box.
      if (hotSkipReason !== null) {
        logger.info("Hot-window skip", {
          pool: poolAddress,
          reason: hotSkipReason,
          feeTvlRatio1h: datapiStats?.feeTvlRatio1h ?? null,
          tvlUsd: pool.tvlUsd,
          tripsToday: dayState.tripsToday,
          openHot: Array.from(trackedPositions.values()).filter(
            (p) => p.positionMode === "hot-window",
          ).length,
        });
      }
      // Return hot decisions to the shared execution tail. Generic lifecycle
      // rules continue managing any non-hot positions on the same pool.
      if (hotPositions.length > 0 || hotEnter !== null) {
        if (hotEnter !== null) {
          hotDecisions.push(hotEnter);
        }
        return hotDecisions;
      }
      return null;
    });
  }

  /** Net active-bin drift + realized volatility over the recent-bin ring. */
  interface PoolDriftMetrics {
    readonly netDriftBins: number;
    readonly volatilityStddev: number;
    readonly volatilityBins: ReadonlyArray<number>;
    readonly recentBins: ReadonlyArray<number>;
  }
  function resolvePoolDriftMetrics(
    binHistory: ReadonlyMap<string, ReadonlyArray<number>>,
    poolAddress: string,
    volatilityLookbackSnapshots: number,
  ): PoolDriftMetrics {
    const recentBins = binHistory.get(poolAddress) ?? [];
    // Net active-bin drift over the recent-bin ring — the momentum signal
    // shared by the entry-shape resolution, the drift gate, and runner
    // admission. Null when the pool has no bin history (cold start): runner
    // admission fails OPEN on unknown drift (it cannot prove a decline).
    const netDriftBins =
      recentBins.length >= 2 ? recentBins[recentBins.length - 1]! - recentBins[0]! : 0;
    const lookback = Math.max(2, volatilityLookbackSnapshots);
    const volatilityBins =
      recentBins.length > lookback ? recentBins.slice(recentBins.length - lookback) : recentBins;
    return {
      netDriftBins,
      volatilityStddev: computeBinVolatilityStddev(volatilityBins),
      volatilityBins,
      recentBins,
    };
  }
  /** Deposit distribution for entries: configured shape as-is; auto picks from volatility regime. */
  function resolveEntryStrategySpec(
    entryStrategyType: EntryStrategyType,
    volatilityStddev: number,
    highVolThreshold: number,
    netDriftBins: number,
    taSignal?: TaSignal | null,
    athBidaskThreshold?: number,
  ): EntryStrategySpec {
    if (entryStrategyType !== "auto") return entryStrategyType;
    return recommendStrategy({
      volatilityStddev,
      highVolThreshold,
      netDriftBins,
      athProximity: taSignal?.athProximity ?? null,
      athBidaskThreshold,
      atSupport: taSignal?.atSupport ?? false,
    });
  }

  /** Tail target: the decision's position plus pool-level open state. */
  interface TailPosition {
    readonly pos: PositionRecord | undefined;
    readonly hasOpenPosition: boolean;
  }
  function resolveTailPosition(
    trackedPositions: Map<string, PositionRecord>,
    decision: AgentDecision,
    poolAddress: string,
  ): TailPosition {
    const targeted =
      decision.positionId === undefined ? undefined : trackedPositions.get(decision.positionId);
    return {
      pos: targeted?.poolAddress === poolAddress ? targeted : undefined,
      hasOpenPosition: positionsForPool(trackedPositions, poolAddress).length > 0,
    };
  }

  /**
   * Per-decision tail: overlay → supervised → risk → execution → audit.
   * Decisions run sequentially so a queued proposal consumed by one decision
   * is gone for the next, and executions mutate tracking deterministically
   * (per-position decisions first, ENTER last). An empty hold short-circuits.
   */
  function processDecisionTail(
    rawDecisions: ReadonlyArray<AgentDecision>,
    _poolAddress: string,
    trackedPositions: Map<string, PositionRecord>,
    finalDecisions: Array<AgentDecision>,
    runDecisionPreRisk: (
      decision: AgentDecision,
      pos: PositionRecord | undefined,
      hasOpenPosition: boolean,
    ) => Effect.Effect<
      {
        decision: AgentDecision;
        appliedQueuedProposalId: string | undefined;
        appliedAgentProposal: boolean;
        proposalValidated: boolean;
        preApplyDecision: AgentDecision | undefined;
      },
      Error
    >,
    evaluateDecisionRisk: (
      decision: AgentDecision,
      pos: PositionRecord | undefined,
      appliedAgentProposal: boolean,
      preApplyDecision: AgentDecision | undefined,
      appliedQueuedProposalId: string | undefined,
    ) => Effect.Effect<{ decision: AgentDecision; riskResult: RiskResult; denied: boolean }, Error>,
    executeDecisionTail: (
      decision: AgentDecision,
      pos: PositionRecord | undefined,
      appliedQueuedProposalId: string | undefined,
    ) => Effect.Effect<
      {
        done: boolean;
        executed: boolean;
        executionError: string | undefined;
        executionSkipped: boolean;
        movedLiveFunds: boolean;
        positionIds: readonly string[];
        targetPool: DecisionExecPool;
      },
      Error
    >,
    refreshPostExecutionWallet: (
      decision: AgentDecision,
      movedLiveFunds: boolean,
    ) => Effect.Effect<void, Error>,
    recordPostExecutionAudit: (
      decision: AgentDecision,
      executed: boolean,
      executionError: string | undefined,
      executionSkipped: boolean,
      targetPool: DecisionExecPool,
    ) => Effect.Effect<void, Error>,
    updatePostExecutionBookkeeping: (
      decision: AgentDecision,
      executed: boolean,
      executionError: string | undefined,
      pos: PositionRecord | undefined,
      appliedQueuedProposalId: string | undefined,
      riskResult: RiskResult,
      positionIds: readonly string[],
      targetPool: DecisionExecPool,
    ) => Effect.Effect<void, Error>,
  ): Effect.Effect<void, Error> {
    return Effect.gen(function* () {
      for (const rawDecision of rawDecisions) {
        let decision = rawDecision;
        // The position this decision targets (EXIT/REBALANCE/HOLD). ENTER and
        // the default positionless HOLD have none. Re-resolved against the
        // live map so executions always act on current state.
        const { pos, hasOpenPosition } = resolveTailPosition(
          trackedPositions,
          decision,
          decision.poolAddress,
        );
        const preRisk = yield* runDecisionPreRisk(decision, pos, hasOpenPosition);
        decision = preRisk.decision;
        const riskOutcome = yield* evaluateDecisionRisk(
          decision,
          pos,
          preRisk.appliedAgentProposal,
          preRisk.preApplyDecision,
          preRisk.appliedQueuedProposalId,
        );
        decision = riskOutcome.decision;
        const riskResult = riskOutcome.riskResult;
        if (riskOutcome.denied) continue;
        const execResult = yield* executeDecisionTail(
          decision,
          pos,
          preRisk.appliedQueuedProposalId,
        );
        if (execResult.done) continue;
        yield* refreshPostExecutionWallet(decision, execResult.movedLiveFunds);
        yield* recordPostExecutionAudit(
          decision,
          execResult.executed,
          execResult.executionError,
          execResult.executionSkipped,
          execResult.targetPool,
        );
        yield* updatePostExecutionBookkeeping(
          decision,
          execResult.executed,
          execResult.executionError,
          pos,
          preRisk.appliedQueuedProposalId,
          riskResult,
          execResult.positionIds,
          execResult.targetPool,
        );
        finalDecisions.push(decision);
      }
    });
  }

  const evaluatePool = (
    poolAddress: string,
    cycle: AgentCycle,
    idleRedeployCandidates: IdleRedeployCandidate[],
    executedExitPools: Set<string>,
  ): Effect.Effect<ReadonlyArray<AgentDecision>, Error, EntryPrepService> =>
    // oxlint-disable-next-line complexity -- decision-loop orchestration intentionally keeps all gates in one ordered effect.
    Effect.gen(function* () {
      const cycleId = cycle.cycleId;
      // Defined before the gate-phase call: maintenance refresh closures below
      // run when the gate phase throws (issue #232), before `entryGates` exists.
      const solBidResearch = solBidResearchActive(
        config.solBidResearchEnabled,
        config.paperTrading,
      );
      // Issue #232: position maintenance is independent of entry eligibility.
      // The gate phase (pool state + datapi metrics) throws for a pool whose
      // fetch fails — a delisted pool 404s on every cycle — and this generator
      // used to abort before OOR tracking and the value mark ran, freezing
      // `out_of_range_since` and `current_value_usd` at entry values. Those
      // positions then reported a stale unrealized PnL and sat outside every
      // risk gate that reads those fields (trailing stop, IL dominance,
      // max-age, fee starvation). See runEntryGatesWithPositionMaintenance.
      const entryGates = yield* runEntryGatesWithPositionMaintenance();
      if (entryGates.halt) return entryGates.halt;
      const metrics = entryGates.metrics;
      const { hasRecentWarning, entryEligible } = entryGates.quality;
      const safetyRejected = entryGates.safetyRejected;
      const known24hPriceChangePct = entryGates.known24hPriceChangePct;
      const previousTvlUsd = entryGates.previousSnapshot?.tvlUsd ?? null;
      const freshPoolStateTvlUsd = entryGates.rawPoolTvlUsd;
      // Per-pool-cycle memo for the TVL-drop corroboration fallback read (only
      // used when the fresh cycle pool read carried no on-chain TVL).
      let tvlDropCorroborationRead: number | null | undefined;
      function resolveTvlDropOnChainTvl(): Effect.Effect<number | null, Error> {
        return Effect.gen(function* () {
          if (Number.isFinite(freshPoolStateTvlUsd) && freshPoolStateTvlUsd > 0) {
            return freshPoolStateTvlUsd;
          }
          if (tvlDropCorroborationRead === undefined) {
            const onChainPool = yield* adapter
              .getPoolState(poolAddress)
              .pipe(Effect.catch(() => Effect.succeed(null)));
            tvlDropCorroborationRead = onChainPool?.tvlUsd ?? null;
          }
          return tvlDropCorroborationRead;
        });
      }
      const pool = entryGates.pool;
      const datapiStats = entryGates.datapiStats;
      const datapiStatsObservedAtMs = entryGates.datapiStatsObservedAtMs;
      const poolFeeAprPct = entryGates.poolFeeAprPct;
      const runnerAprOutlier = entryGates.runnerAprOutlier;
      const isMarketRunner = entryGates.isMarketRunner;
      const isMarketRunnerCandidate = entryGates.isMarketRunnerCandidate;
      const w15Signals = entryGates.w15Signals;
      const mintAuthorityRunnerExempt = entryGates.mintAuthorityRunnerExempt;
      // Fetched this cycle for metrics; paper accrual (#324) values its bin
      // reserves for the measured fee share — captured here because the
      // gate-phase union only narrows at this site.
      const cycleBinArray = entryGates.binArray;

      // Decision rules
      const feeIlRatio = metrics.feeIlRatio;
      const volumeAuth = metrics.volumeAuthenticity;
      const tvlVelocity = metrics.tvlVelocity;
      const binUtilization = metrics.binUtilization;

      /** IL-dominance signal (null = gate does not apply this cycle). */
      interface IlDominanceSignal {
        readonly ilUsd: number;
        readonly hodlValueUsd: number;
        readonly feesClaimedUsd: number;
      }

      /** Lifecycle exit verdict (fallen-angel / launch / take-profit lanes). */
      interface LifecycleExit {
        readonly reasoning: string;
      }

      /** Measured 1h launch fees + tracked peak for the volume-decay gate. */
      interface LaunchFees1h {
        readonly currentFees1hUsd: number | null;
        readonly peakFees1hUsd: number | null;
      }

      // OOR tracking must run before EXIT conditions so that out-of-range
      // cycle counts accumulate even when fee/IL triggers an EXIT.
      function trackPositionRange(
        pos: PositionRecord,
        pool: PoolState,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const inRange = pool.activeBinId >= pos.lowerBinId && pool.activeBinId <= pos.upperBinId;
          const nowMs = Date.now();
          let previousRangeStats = positionRangeStatsCache.get(pos.positionId);
          if (previousRangeStats === undefined) {
            const raw = yield* db
              .getMetadata(positionRangeStatsMetadataKey(pos.positionId))
              .pipe(Effect.catch(() => Effect.succeed(null)));
            previousRangeStats = parsePositionRangeStats(raw) ?? undefined;
          }
          const nextRangeStats = advancePositionRangeStats(previousRangeStats ?? null, {
            nowMs,
            inRange,
          });
          positionRangeStatsCache.set(pos.positionId, nextRangeStats);
          yield* persistMetadataIfSupported(
            db,
            positionRangeStatsMetadataKey(pos.positionId),
            JSON.stringify(nextRangeStats),
          );
          if (!inRange) {
            if (pos.outOfRangeSince === null) {
              pos.outOfRangeSince = nowMs;
              yield* alertSvc.sendAlert({
                type: "position_out_of_range",
                severity: "critical",
                message:
                  `Position ${pos.positionId} out of range on ${pool.tokenXSymbol}/${pool.tokenYSymbol}: ` +
                  `active bin ${pool.activeBinId} is outside [${pos.lowerBinId}, ${pos.upperBinId}] — fees stopped accruing`,
                poolAddress,
                positionId: pos.positionId,
                data: {
                  activeBinId: pool.activeBinId,
                  lowerBinId: pos.lowerBinId,
                  upperBinId: pos.upperBinId,
                },
              });
            }
            pos.oorCycleCount++;
          } else {
            pos.outOfRangeSince = null;
            pos.oorCycleCount = 0;
            // Range-consumption warning: alert once per cooldown when the active
            // bin has drifted ≥80% toward an edge of the position range.
            const halfWidth = (pos.upperBinId - pos.lowerBinId) / 2;
            if (halfWidth > 0) {
              const rangeCenter = (pos.lowerBinId + pos.upperBinId) / 2;
              const consumedPct = Math.abs(pool.activeBinId - rangeCenter) / halfWidth;
              if (consumedPct >= 0.8) {
                yield* alertSvc.sendAlert({
                  type: "range_warning",
                  severity: "warning",
                  message:
                    `Range ${(consumedPct * 100).toFixed(0)}% consumed on ${pool.tokenXSymbol}/${pool.tokenYSymbol}: ` +
                    `active bin ${pool.activeBinId} nearing edge of [${pos.lowerBinId}, ${pos.upperBinId}]`,
                  poolAddress,
                  positionId: pos.positionId,
                  data: {
                    activeBinId: pool.activeBinId,
                    lowerBinId: pos.lowerBinId,
                    upperBinId: pos.upperBinId,
                    consumedPct,
                  },
                });
              }
            }
          }
        });
      }

      // Per-cycle external-close reconcile: one position fetch per pool,
      // matched per position pubkey so a sibling's external close only
      // removes its own record. Returns the surviving positions.
      function reconcileExternalCloses(
        poolPositions: ReadonlyArray<PositionRecord>,
      ): Effect.Effect<PositionRecord[], never> {
        if (!(adapter.hasWallet() && poolPositions.some((p) => p.positionPubKey !== null))) {
          return Effect.succeed([...poolPositions]);
        }
        // oxlint-disable-next-line complexity -- wallet-head cache + per-position close loop.
        return Effect.gen(function* () {
          const walletAddress = adapter.getWalletAddress();
          if (!walletAddress) return [...poolPositions];
          const walletHeadReader = adapter.getWalletPositionHeads;
          let onChainIds: ReadonlySet<string> | null;
          if (walletHeadReader !== undefined) {
            if (
              cycleWalletPositionHeads === null ||
              cycleWalletPositionHeads.walletAddress !== walletAddress
            ) {
              const rows = yield* walletHeadReader(walletAddress).pipe(
                Effect.catch((err) => {
                  console.error(
                    "Per-cycle reconcile: failed to fetch wallet position heads — skipping",
                    {
                      pool: poolAddress,
                      err: String(err),
                    },
                  );
                  return Effect.succeed(null);
                }),
              );
              cycleWalletPositionHeads = { walletAddress, rows };
            }
            const cachedHeads = cycleWalletPositionHeads;
            if (cachedHeads === null || cachedHeads.rows === null) return [...poolPositions];
            onChainIds = new Set(
              cachedHeads.rows
                .filter((row) => row.poolAddress === poolAddress)
                .map((row) => row.positionPubKey),
            );
          } else {
            const onChainPositions = yield* adapter.getPositions(poolAddress, walletAddress).pipe(
              Effect.catch((err) => {
                console.error("Per-cycle reconcile: failed to fetch positions — skipping", {
                  pool: poolAddress,
                  err: String(err),
                });
                return Effect.succeed(null);
              }),
            );
            if (onChainPositions === null) return [...poolPositions];
            onChainIds = new Set(onChainPositions.map((p) => p.id));
          }
          const survivors: PositionRecord[] = [];
          for (const pos of poolPositions) {
            if (pos.positionPubKey && !onChainIds.has(pos.positionPubKey)) {
              console.warn(
                `Per-cycle reconcile: position ${pos.positionId} on ${poolAddress} no longer on-chain — closing ledger without realized PnL`,
              );
              const closed = yield* closeExternallyAbsent(db, pos, "cycle");
              if (!closed) {
                survivors.push(pos);
                continue;
              }
              trackedPositions.delete(pos.positionId);
              yield* memory
                .upsert({
                  category: "warning",
                  content: `Position ${pos.positionId} on ${poolAddress} was closed externally during this cycle. Removed from tracking.`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
            } else {
              survivors.push(pos);
            }
          }
          return survivors;
        });
      }

      /**
       * Record one live chain-read outcome with the stale-read tracker.
       * Live chain reads only: paper marks are local computations (no-op in
       * paper trading) and a missing adapter method (test mocks) attempts
       * no read, so neither is tracked. The episode-crossing failure warns
       * exactly once (tracker-gated) — no per-cycle spam.
       */
      function recordChainReadOutcome(
        pos: PositionRecord,
        realMark: number | null,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          if (
            config.paperTrading ||
            pos.positionPubKey == null ||
            adapter.getPositionValueUsd == null
          )
            return;
          if (realMark !== null) {
            stalePositionReads.recordSuccess(pos.positionId, Date.now());
            return;
          }
          const staleStatus = stalePositionReads.recordFailure(
            pos.positionId,
            Date.now(),
            staleReadThresholds,
          );
          if (!staleStatus.episodeStarted) return;
          logger.warn("[stale-read] position mark unreadable — blind-mark gates suppressed", {
            pool: poolAddress,
            position: pos.positionId,
            sinceLastSuccessMs: staleStatus.sinceLastSuccessMs,
          });
          yield* memory
            .upsert({
              category: "warning",
              content:
                `Position ${pos.positionId} on ${poolAddress}: live mark read failing ` +
                `(${Math.round(staleStatus.sinceLastSuccessMs / 60_000)}m since last success) — ` +
                "mark-based EXIT gates suppressed and adds blocked until the read recovers " +
                "or the forced-exit limit is reached.",
              poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
        });
      }

      // Value estimation per position (feeds the trailing stop and the
      // REBALANCE gas gate). PRIMARY mark: the real on-chain position value;
      // FALLBACK: the range-aware CLMM mark for paper positions (or cost basis
      // when entry legs are unknown), HODL-anchored for live. Paper
      // notional-fee accrual books Data-API-measured CLAIM income only — never
      // modeled or fabricated fees.
      function refreshPositionValue(
        pos: PositionRecord,
        pool: PoolState,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const realMark =
            pos.positionPubKey != null && adapter.getPositionValueUsd != null
              ? yield* adapter
                  .getPositionValueUsd(poolAddress, pos.positionPubKey)
                  .pipe(Effect.catch(() => Effect.succeed(null)))
              : null;
          yield* recordChainReadOutcome(pos, realMark);
          // Explicit null check (not `??`): the adapter contract returns null
          // when the mark is unavailable, never 0 — a genuine 0-valued position
          // is real data (dust) and must not silently fall back to the
          // price-anchored mark. Paper positions have no on-chain account, so
          // mark them with the range-aware CLMM value (out-of-range IL shows
          // up in unrealized PnL instead of hiding behind the HODL flat);
          // live fallback stays HODL-anchored.
          const paperMarkDetails =
            pos.positionPubKey == null
              ? paperClmmMarkDetailsUsd({
                  depositedUsd: pos.depositedUsd,
                  entryPriceUsd: pos.entryPriceUsd,
                  anchorBinId: pos.activeBinId,
                  currentPrice: pool.currentPrice,
                  lowerBinId: pos.lowerBinId,
                  upperBinId: pos.upperBinId,
                  binStep: pool.binStep,
                  entryAmountXUsd: pos.entryAmountXUsd,
                  entryAmountYUsd: pos.entryAmountYUsd,
                  valuationAnchorPriceUsd: pos.valuationAnchorPriceUsd,
                  valuationAnchorBinId: pos.valuationAnchorBinId,
                  valuationAnchorValueUsd: pos.valuationAnchorValueUsd,
                  valuationAnchorQuotePriceUsd: pos.valuationAnchorQuotePriceUsd,
                  currentQuotePriceUsd: poolQuotePriceUsd(pool),
                  allowSingleSidedOutsideAnchor: solBidResearch,
                })
              : null;
          const paperMark = paperMarkTotalUsd(paperMarkDetails);
          const fallbackMark = paperMark ?? estimatePositionValue(pos, pool);
          const estimatedValue = realMark !== null ? realMark : fallbackMark;
          pos.currentValueUsd = estimatedValue;
          // Provenance for P&L-gated exits: a live fallback (HODL/deposit) is
          // NOT a valuation of what a close would withdraw, while paper's
          // fallback is exactly the mark its settlement books.
          pos.valueMarkKnown = realMark !== null || pos.positionPubKey == null;
          // Peak tracks the trailing-stop EQUITY stock (mark + banked fees
          // net of recompounded), not the fee-blind principal mark — see
          // trailingEquityUsd. Legacy mark-only peaks are ≤ equity peaks, so
          // the first post-deploy cycles can only understate drawdown.
          const equityValueUsd = trailingEquityUsd({
            currentValueUsd: estimatedValue,
            cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
            cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
            depositedUsd: pos.depositedUsd,
            entryAmountXUsd: pos.entryAmountXUsd,
            entryAmountYUsd: pos.entryAmountYUsd,
          });
          const highest = pos.highestValueUsd ?? pos.depositedUsd;
          if (equityValueUsd > highest) {
            pos.highestValueUsd = equityValueUsd;
          }
          // Paper auto-compound simulation helpers (see accruePaperPositionFees).
          function paperAutoCompoundActive(): boolean {
            return (
              config.autoCompoundFees === true &&
              (config.feeDestination ?? "compound") === "compound"
            );
          }
          function paperCompoundSnapshot() {
            const open = Array.from(trackedPositions.values());
            const portfolioValueUsd =
              Math.max(paperCashUsd, 0) +
              open.reduce((sum, tracked) => sum + Math.max(tracked.currentValueUsd, 0), 0);
            const poolExposureUsd = open
              .filter((tracked) => tracked.poolAddress === poolAddress)
              .reduce((sum, tracked) => sum + Math.max(tracked.currentValueUsd, 0), 0);
            return { portfolioValueUsd, poolExposureUsd };
          }
          function scalePaperCompoundBasis(targetUsd: number): void {
            const anchorValueBefore = pos.valuationAnchorValueUsd ?? pos.depositedUsd;
            const compounded = applyCompoundToCostBasis({
              depositedUsd: pos.depositedUsd,
              currentValueUsd: pos.currentValueUsd,
              highestValueUsd: pos.highestValueUsd,
              compoundedFeesUsd: targetUsd,
            });
            pos.depositedUsd = compounded.depositedUsd;
            pos.currentValueUsd = compounded.currentValueUsd;
            pos.highestValueUsd = compounded.highestValueUsd;
            if (pos.valuationAnchorValueUsd != null) {
              pos.valuationAnchorValueUsd += targetUsd;
            }
            if (
              pos.entryAmountXUsd == null ||
              pos.entryAmountYUsd == null ||
              !(anchorValueBefore > 0)
            ) {
              return;
            }
            const scale = (anchorValueBefore + targetUsd) / anchorValueBefore;
            pos.entryAmountXUsd *= scale;
            pos.entryAmountYUsd *= scale;
          }
          function applyPaperCompound(
            targetUsd: number,
            remainingPendingUsd: number,
            now: number,
            headroomUsd: number,
            thresholdUsd: number,
          ): Effect.Effect<void, never> {
            return Effect.gen(function* () {
              yield* persist(`savePosition ${pos.positionId}`, db.savePosition(pos));
              yield* db
                .savePositionEvent({
                  id: randomUUID(),
                  poolAddress,
                  positionPubKey: pos.positionPubKey,
                  positionId: pos.positionId,
                  event: "COMPOUND",
                  valueUsd: targetUsd,
                  feesUsd: null,
                  price: pool.currentPrice,
                  metadata: {
                    kind: "paper_compound",
                    compoundedFeesUsd: targetUsd,
                    deferredFeesUsd: remainingPendingUsd,
                    headroomUsd,
                    thresholdUsd,
                  },
                  createdAt: now,
                })
                .pipe(Effect.catch(() => Effect.void));
            });
          }
          function paperMapNumber(map: ReadonlyMap<string, number>, key: string): number {
            return map.get(key) ?? 0;
          }
          function trackPaperCompoundFeeDelta(deltaFeesUsd: number): void {
            if (!paperAutoCompoundActive()) return;
            paperPendingCompoundFeesUsd.set(
              pos.positionId,
              paperMapNumber(paperPendingCompoundFeesUsd, pos.positionId) + deltaFeesUsd,
            );
          }
          function maybeCompoundPaperFees(
            inRange: boolean,
            now: number,
          ): Effect.Effect<void, never> {
            if (!paperAutoCompoundActive()) return Effect.void;
            return Effect.gen(function* () {
              const pendingUsd = paperMapNumber(paperPendingCompoundFeesUsd, pos.positionId);
              const lastCompoundAt = paperMapNumber(paperLastCompoundAt, pos.positionId);
              const compoundIntervalMs = config.feeClaimIntervalMs ?? 0;
              if (!paperCompoundDue(inRange, pendingUsd, lastCompoundAt, compoundIntervalMs, now)) {
                return;
              }
              const { portfolioValueUsd, poolExposureUsd } = paperCompoundSnapshot();
              const headroomUsd = compoundAllocationHeadroomUsd({
                portfolioValueUsd,
                maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
                poolExposureUsd,
              });
              const targetUsd = resolveCompoundTargetUsd({
                netFeesUsd: pendingUsd,
                headroomUsd,
              });
              const gate = evaluateCompoundGate({
                netFeesUsd: targetUsd,
                minCompoundFeesUsd: config.minCompoundFeesUsd,
                compoundGasBufferUsd: config.compoundGasBufferUsd,
                rebalanceGasCostUsd:
                  config.rebalanceGasCostSol *
                  effectiveSolPriceUsd(entrySolPriceUsd, config.solPriceUsd),
              });
              if (!gate.approved) return;
              scalePaperCompoundBasis(targetUsd);
              const remainingPendingUsd = Math.max(pendingUsd - targetUsd, 0);
              paperPendingCompoundFeesUsd.set(pos.positionId, remainingPendingUsd);
              paperLastCompoundAt.set(pos.positionId, now);
              yield* applyPaperCompound(
                targetUsd,
                remainingPendingUsd,
                now,
                headroomUsd,
                gate.thresholdUsd,
              );
            });
          }
          // Paper notional-fee accrual (parity with live, #324): a paper
          // position never claims on-chain, so accrue its MEASURED share of
          // the pool's real fees while the active bin sits in range — the
          // position's per-bin liquidity against the pool's reserves at the
          // active bin, falling back to stable-window fees × capped
          // concentration, then the legacy path. Costs debit once at close
          // (paperCloseCostsUsd) — never netted per cycle, so excess costs
          // cannot disappear into a floor. Do NOT touch currentValueUsd:
          // unrealized PnL already sums claimed fees (pnl.ts), so crediting
          // the value column too would double-add.
          function accruePaperPositionFees(): Effect.Effect<void, never> {
            return Effect.gen(function* () {
              if (!(
                config.paperTrading &&
                pos.positionPubKey == null &&
                pool.statsSource === "datapi"
              )) {
                return;
              }
              const now = Date.now();
              const lastAccrualAt = paperFeeAccrualAt.get(pos.positionId);
              paperFeeAccrualAt.set(pos.positionId, now);
              const inRange =
                pool.activeBinId >= pos.lowerBinId && pool.activeBinId <= pos.upperBinId;
              let valuedBins: ReadonlyArray<ValuedBinUsd> | null = null;
              let binsFallbackReason: string | null = "out-of-range";
              if (inRange) {
                const resolved = yield* resolvePaperAccrualBins(pool);
                valuedBins = resolved.valuedBins;
                binsFallbackReason = resolved.binsFallbackReason;
              }
              const detail = computePaperFeeAccrualDetailed({
                fees24hUsd: pool.fees24hUsd,
                tvlUsd: pool.tvlUsd,
                depositedUsd: pos.depositedUsd,
                activeBinId: pool.activeBinId,
                lowerBinId: pos.lowerBinId,
                upperBinId: pos.upperBinId,
                firstCycle: lastAccrualAt == null,
                elapsedMs: lastAccrualAt == null ? 0 : now - lastAccrualAt,
                scanIntervalMs: config.scanIntervalMs,
                rangeHalfWidthBins: Math.max((pos.upperBinId - pos.lowerBinId) / 2, 0),
                binStep: pool.binStep,
                stableDailyFeesUsd: stableDailyFeesUsd(pool.feeYieldWindows, pool.tvlUsd),
                valuedBins,
              });
              const deltaFeesUsd = detail.accrualUsd;
              const resolution = detail.resolution;
              if (deltaFeesUsd > 0 && resolution !== null) {
                pos.cumulativeFeesClaimedUsd += deltaFeesUsd;
                const accrualMetadata: PaperAccrualEventMetadata = {
                  kind: "paper_accrual",
                  share: resolution.share,
                  baseFeesUsd: resolution.baseFeesUsd,
                  source: resolution.source,
                  poolPerBinUsd: resolution.poolPerBinUsd,
                  rangeBinsUsd: resolution.rangeBinsUsd,
                  positionPerBinUsd: resolution.positionPerBinUsd,
                  concentration: resolution.concentration,
                };
                if (binsFallbackReason != null) {
                  accrualMetadata.binsFallbackReason = binsFallbackReason;
                }
                yield* db
                  .savePositionEvent({
                    id: randomUUID(),
                    poolAddress,
                    positionPubKey: pos.positionPubKey,
                    positionId: pos.positionId,
                    event: "CLAIM",
                    valueUsd: deltaFeesUsd,
                    feesUsd: deltaFeesUsd,
                    price: pool.currentPrice,
                    metadata: accrualMetadata,
                    createdAt: now,
                  })
                  .pipe(Effect.catch(() => Effect.void));
                trackPaperCompoundFeeDelta(deltaFeesUsd);
                yield* maybeCompoundPaperFees(inRange, now);
                return;
              }
              yield* maybeCompoundPaperFees(inRange, now);
            });
          }

          /** Paper-only shadow hedge overlay; logic lives in top-level helpers. */
          function updatePaperShadowHedge(
            markDetails: PaperShadowHedgeMarkDetails | null,
          ): Effect.Effect<void, never> {
            return updatePaperShadowHedgeForPosition({
              db,
              memory,
              config,
              pos,
              pool,
              poolAddress,
              markDetails,
              notedUnhedgeable: hedgeShadowUnhedgeableNoted,
            });
          }

          /**
           * USD-valued bin reserves for the measured accrual share (#324):
           * this cycle's fetched bins priced with the pool's per-leg token
           * prices (#325 plumbing) and on-chain decimals. Every gap —
           * reserves not fetched, a leg price unknown, decimals unavailable
           * or unpriceable reserves — returns null + the reason, and the
           * accrual falls back down the chain. Never fails the cycle.
           */
          function resolvePaperAccrualBins(
            accrualPool: PoolState,
          ): Effect.Effect<
            { valuedBins: ReadonlyArray<ValuedBinUsd> | null; binsFallbackReason: string | null },
            never
          > {
            return Effect.gen(function* () {
              if (
                cycleBinArray == null ||
                cycleBinArray.reservesKnown === false ||
                cycleBinArray.bins.length === 0
              ) {
                return { valuedBins: null, binsFallbackReason: "bins-unavailable" };
              }
              const priceX = positivePriceOrNull(accrualPool.tokenXPriceUsd);
              const priceY = poolQuotePriceUsd(accrualPool);
              if (priceX == null || priceY == null) {
                return { valuedBins: null, binsFallbackReason: "token-prices-unavailable" };
              }
              const decX = yield* adapter
                .getTokenDecimals(accrualPool.tokenX)
                .pipe(Effect.catch(() => Effect.succeed(null)));
              const decY = yield* adapter
                .getTokenDecimals(accrualPool.tokenY)
                .pipe(Effect.catch(() => Effect.succeed(null)));
              const valuedBins = valueBinsUsd({
                bins: cycleBinArray.bins,
                tokenXPriceUsd: priceX,
                tokenYPriceUsd: priceY,
                tokenXDecimals: decX,
                tokenYDecimals: decY,
              });
              return valuedBins == null
                ? { valuedBins: null, binsFallbackReason: "bins-unpriceable" }
                : { valuedBins, binsFallbackReason: null };
            });
          }

          yield* accruePaperPositionFees();
          yield* updatePaperShadowHedge(paperMarkDetails);
          // AX-PERF: narrow cycle-state write (mark/peak/fees/OOR) instead
          // of the 39-column savePosition upsert for every held position
          // every cycle. Lifecycle transitions keep using savePosition.
          yield* persist(
            `updatePositionCycleState ${pos.positionId}`,
            db.updatePositionCycleState(pos.positionId, {
              currentValueUsd: pos.currentValueUsd,
              highestValueUsd: pos.highestValueUsd,
              cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
              outOfRangeSince: pos.outOfRangeSince,
              oorCycleCount: pos.oorCycleCount,
            }),
          );
        });
      }

      /**
       * Best-effort OOR + mark refresh for held positions when the gate phase
       * failed (issue #232). Deliberately independent of the datapi/metrics
       * pipeline: a minimal pool read supplies everything both trackers need.
       * Every failure is logged and swallowed, and the previous marks are left
       * in place — a stale mark is recoverable, a fabricated one is not.
       */
      function maintainHeldPositionsAfterGateFailure(gateError: Error): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const held = positionsForPool(trackedPositions, poolAddress);
          if (held.length === 0) return;
          logger.warn("Entry gates failed — refreshing held position marks independently", {
            pool: poolAddress,
            positions: held.length,
            error: gateError.message,
          });
          const poolState = yield* adapter.getPoolState(poolAddress, { skipStats: true }).pipe(
            Effect.catch((err) => {
              // Nothing to refresh from. Leave prior OOR/mark state untouched.
              logger.warn("Held-position refresh skipped — pool state unavailable", {
                pool: poolAddress,
                error: err instanceof Error ? err.message : String(err),
              });
              return Effect.succeed(null);
            }),
          );
          if (poolState === null) return;
          for (const pos of held) {
            yield* trackPositionRange(pos, poolState).pipe(Effect.catch(() => Effect.void));
            yield* refreshPositionValue(pos, poolState).pipe(Effect.catch(() => Effect.void));
          }
        });
      }

      /**
       * The gate phase, with issue #232's maintenance fallback. On failure the
       * held-position refresh runs first and the error is then re-raised, so
       * the pool's failure accounting (poolsFailed, coreDataFailuresThisCycle)
       * and the caller's catch behave exactly as before.
       */
      function runEntryGatesWithPositionMaintenance() {
        return runPoolEntryGates().pipe(
          Effect.catch((err) =>
            maintainHeldPositionsAfterGateFailure(err).pipe(Effect.andThen(Effect.fail(err))),
          ),
        );
      }

      // Launch peak-fee pruning (Launch Mode v2): drop entries whose position
      // closed or left the launch lane. In-memory only — the time-box
      // exit backstops a restart.
      function pruneLaunchPeakFees(): void {
        if (config.launchScanEnabled === true && config.launchExecutionEnabled === true) {
          for (const pid of launchPeakFees1h.keys()) {
            const tracked = trackedPositions.get(pid);
            if (tracked === undefined || tracked.positionMode !== "launch") {
              launchPeakFees1h.delete(pid);
            }
          }
        }
      }

      /**
       * Toxic-gap shadow signal (opt-in, never gates): pool price vs the
       * Jupiter-implied reference (leg-price ratio) beyond the fee band
       * marks likely informed flow. Logged for calibration against System
       * One's toxic-flow judgment; promotion to a gate requires measured
       * lift, mirroring the System One shadow discipline.
       */
      function logToxicGapShadow(): Effect.Effect<void, never> {
        if (config.toxicGapEnabled !== true || config.paperTrading) {
          return Effect.void;
        }
        function computeToxicVerdict(legPrices: TokenPriceMap): ReturnType<typeof assessToxicGap> {
          const priceX = legPrices[pool.tokenX];
          const priceY = legPrices[pool.tokenY];
          const legsKnown = priceX != null && priceY != null && priceX > 0 && priceY > 0;
          // SAFETY: legsKnown established both leg prices are finite positives.
          const referencePrice = legsKnown ? (priceY as number) / (priceX as number) : null;
          const baseFeeRate =
            pool.baseFeePct != null && Number.isFinite(pool.baseFeePct)
              ? pool.baseFeePct / 100
              : (pool.baseFeeRate ?? 0.0025 + pool.binStep / 1e4);
          return assessToxicGap({
            poolPrice: pool.currentPrice,
            referencePrice,
            baseFeeRate,
            maxReferenceAgeMs: config.toxicGapMaxReferenceAgeMs ?? 5_000,
            excessThresholdBps: config.toxicGapExcessThresholdBps ?? 0,
          });
        }
        return Effect.gen(function* () {
          const legPrices = yield* adapter
            .getTokenPrices([pool.tokenX, pool.tokenY], { useFallback: false })
            .pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)));
          const toxic = computeToxicVerdict(legPrices);
          if (toxic.known && toxic.toxic) {
            logger.info("[toxic-gap] pool price beyond fee band vs reference — shadow signal", {
              pool: poolAddress,
              gapBps: toxic.gapBps,
              feeBandBps: toxic.feeBandBps,
              excessBps: toxic.excessBps,
            });
          } else {
            logger.debug("[toxic-gap] shadow verdict", {
              pool: poolAddress,
              known: toxic.known,
              toxic: toxic.toxic,
              reason: toxic.reason,
            });
          }
        });
      }

      /** HODL benchmark USD for a position (entry legs repriced, quote-USD
       *  adjusted like the mark), or null when entry legs are unknown. */
      function computePositionHodlUsd(pos: PositionRecord): number | null {
        if (
          pos.entryAmountXUsd == null ||
          pos.entryAmountYUsd == null ||
          pos.entryPriceUsd == null
        ) {
          return null;
        }
        const hodlLegacyUsd = computeHodlValueUsd(
          pos.entryAmountXUsd,
          pos.entryAmountYUsd,
          pos.entryPriceUsd,
          pool.currentPrice,
        );
        // Same quote-USD repricing as the mark (#325): comparing a USD mark
        // against a quote-units HODL would fabricate IL on a quote drop.
        return hodlLegacyUsd === null ? null : quoteAdjustedHodlUsd(pos, pool, hodlLegacyUsd);
      }

      // IL-dominance pre-check: fires only when IL protection is enabled, the
      // position is actively out of range (fees stopped accruing → pure IL
      // bleed), entry legs are known, and unrealized IL exceeds cumulative
      // fees by the configured factor and the USD floor.
      function computeIlDominance(pos: PositionRecord): IlDominanceSignal | null {
        if (
          // Mark-projection gate (HODL − currentValue): never vote on a blind mark.
          !isStaleRead(pos) &&
          config.ilProtectionEnabled === true &&
          pos.outOfRangeSince !== null &&
          pos.entryAmountXUsd != null &&
          pos.entryAmountYUsd != null &&
          pos.entryPriceUsd != null
        ) {
          // currentValueUsd is the heuristic estimatePositionValue mark
          // refreshed in the per-position value loop above, not an oracle
          // price; the HODL benchmark is the real on-chain entry legs.
          const hodlValueUsd = computePositionHodlUsd(pos);
          if (hodlValueUsd !== null) {
            const ilUsd = hodlValueUsd - pos.currentValueUsd;
            const feesClaimedUsd = pos.cumulativeFeesClaimedUsd;
            if (
              isIlDominant(
                ilUsd,
                feesClaimedUsd,
                config.ilDominanceExitFactor,
                config.ilDominanceMinUsd,
              )
            ) {
              return { ilUsd, hodlValueUsd, feesClaimedUsd };
            }
          }
        }
        return null;
      }

      // Fallen-angel lifecycle (Wave 19): TP-ladder rung or invalidation stop.
      function evaluateFallenAngelExit(pos: PositionRecord): LifecycleExit | null {
        if (config.fallenAngelEnabled === true && pos.positionMode === "fallen-angel") {
          const faLadderParsed = parseTpLadder(pos.tpLadderJson);
          if (faLadderParsed !== null && pos.invalidationStopPrice != null) {
            const faEval = evaluateTpLadder(
              pool.currentPrice,
              faLadderParsed,
              pos.invalidationStopPrice,
            );
            if (faEval.status === "invalidation") {
              return {
                reasoning: `[fa-invalidation] Price ${pool.currentPrice.toFixed(6)} <= invalidation stop ${pos.invalidationStopPrice.toFixed(6)} — thesis broken`,
              };
            }
            if (faEval.status === "tp" && faEval.rungReached) {
              return {
                reasoning: `[fa-tp-ladder] Price ${pool.currentPrice.toFixed(6)} reached target ${faEval.rungReached.targetPrice.toFixed(6)} — scale out ${(faEval.scaleOutFraction ?? 0) * 100}%`,
              };
            }
          }
        }
        return null;
      }

      // Normal-lane take-profit: a non-FA position carrying a single-rung TP
      // ladder exits deterministically at its rung — profits lock BEFORE the
      // loss-side exits. The ladder's "invalidation" status fires nothing here.
      function evaluateTpTargetExit(pos: PositionRecord): LifecycleExit | null {
        if (
          pos.positionMode !== "fallen-angel" &&
          pos.tpLadderJson != null &&
          (config.takeProfitEnabled ?? false)
        ) {
          const tpLadderParsed = parseTpLadder(pos.tpLadderJson);
          if (tpLadderParsed !== null) {
            const tpEval = evaluateTpLadder(
              pool.currentPrice,
              tpLadderParsed,
              // The normal lane stores an invalidation price (entry ×
              // (1 − trailingStopPct)), so evaluateTpLadder can return
              // "invalidation". This branch deliberately ignores that status:
              // the trailing stop and the loss-side exits own the downside.
              // 0 is only the fallback for a legacy row with no stored price.
              pos.invalidationStopPrice ?? 0,
            );
            if (tpEval.status === "tp" && tpEval.rungReached) {
              return {
                reasoning: `[tp-target] Price ${pool.currentPrice.toFixed(6)} reached target ${tpEval.rungReached.targetPrice.toFixed(6)} — take profit`,
              };
            }
          }
        }
        return null;
      }

      // Launch 1h-fee measurement (datapi only) + tracked-peak update for the
      // volume-decay gate. A non-datapi source degrades the gate with a bounded
      // per-position warning; datapi-up-but-window-missing is routine debug.
      function measureLaunchFees1h(pos: PositionRecord): LaunchFees1h {
        const currentFees1hUsd = measureCurrentLaunchFees1h(
          pool.statsSource,
          datapiStats?.feeTvlRatio1h ?? null,
          pool.tvlUsd,
        );
        if (currentFees1hUsd === null) {
          if (pool.statsSource !== "datapi") {
            logger.warn("Launch position: 1h fees unmeasured — volume-decay gate degraded", {
              pool: pos.poolAddress,
              position: pos.positionId,
              statsSource: pool.statsSource,
            });
          } else {
            logger.debug("Launch position: 1h fees unmeasured — volume-decay gate skipped", {
              pool: pos.poolAddress,
              position: pos.positionId,
            });
          }
        }
        const peakFees1hUsd = trackLaunchFeePeak(
          launchPeakFees1h,
          pos.positionId,
          currentFees1hUsd,
        );
        trimOldestMapEntries(launchPeakFees1h, MAX_TRACKED_POOL_STATE);
        return { currentFees1hUsd, peakFees1hUsd };
      }

      // Launch lifecycle (Launch Mode v2): time-box, 1h-fee volume-decay,
      // peak-value drawdown, fee/IL floor. Runs whenever a stored position is
      // a launch position — INDEPENDENT of the entry flags.
      /** Human-readable detail for a launch-lifecycle exit reason. */
      function describeLaunchExitReason(
        launchReason: string,
        pos: PositionRecord,
        fees: LaunchFees1h,
      ): string {
        if (launchReason === "timebox") {
          return describeLaunchTimeboxExit(pos.timestamp, config.launchTimeboxHours);
        }
        if (launchReason === "volume-decay") {
          return describeLaunchVolumeDecayExit(
            fees.currentFees1hUsd,
            config.launchVolumeDecayExitPct,
            fees.peakFees1hUsd,
          );
        }
        if (launchReason === "drawdown") {
          return describeLaunchDrawdownExit(
            trailingEquityUsd(pos),
            resolveLaunchDrawdownPct(
              pos.launchRunner,
              config.launchRunnerDrawdownPct,
              config.launchExitDrawdownPct,
            ),
            pos.highestValueUsd,
          );
        }
        if (launchReason === "fee-il") {
          return `fee/IL ${metrics.feeIlRatio.toFixed(2)} < 0.5`;
        }
        return "exit";
      }

      /** Launch equity take-profit (Heart Attack TP): launch positions are
       *  exempt from the generic trailing stop, so without this a runner
       *  that doubled gives the gain back to the timebox/drawdown exits. */
      function evaluateLaunchTpExit(pos: PositionRecord): LifecycleExit | null {
        const triggered = launchEquityTakeProfitTriggered({
          currentValueUsd: pos.currentValueUsd,
          cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
          cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
          depositedUsd: pos.depositedUsd,
          thresholdPct: config.launchTakeProfitPct ?? 0,
          denomination: config.launchTakeProfitDenomination ?? "usd",
          entrySolPriceUsd: pos.entrySolPriceUsd ?? null,
          exitSolPriceUsd: effectiveSolPriceUsd(entrySolPriceUsd, config.solPriceUsd),
        });
        if (!triggered) return null;
        return {
          reasoning: `[launch-tp] Equity PnL reached +${((config.launchTakeProfitPct ?? 0) * 100).toFixed(1)}% target (${config.launchTakeProfitDenomination ?? "usd"}) — take profit`,
        };
      }

      function launchExitEvaluation(pos: PositionRecord, fees: LaunchFees1h) {
        return launchPositionExit({
          createdAtMs: pos.timestamp,
          now: Date.now(),
          timeboxHours: config.launchTimeboxHours ?? 6,
          volumeDecayExitPct: config.launchVolumeDecayExitPct ?? 0.1,
          // Runner mode uses the shakeout-tolerant drawdown; otherwise the crash
          // calibration applies.
          drawdownPct: resolveLaunchDrawdownPct(
            pos.launchRunner,
            config.launchRunnerDrawdownPct,
            config.launchExitDrawdownPct,
          ),
          currentFees1hUsd: fees.currentFees1hUsd,
          peakFees1hUsd: fees.peakFees1hUsd,
          // Equity stock vs equity peak (highestValueUsd now tracks equity):
          // comparing banked-fee-inclusive peak to a fee-exclusive mark
          // would overstate drawdown by the banked amount.
          currentValueUsd: trailingEquityUsd(pos),
          // Seed the drawdown peak from the deposit: highestValueUsd stays
          // null until the position appreciates, so an initial 25% loss
          // would otherwise never trip the drawdown gate. A stale (blind)
          // mark disables ONLY this mark-dependent rule so the remaining
          // mark-independent rules (timebox, volume-decay, fee-IL) still run.
          peakValueUsd: isStaleRead(pos) ? null : (pos.highestValueUsd ?? pos.depositedUsd),
          // Fee-purity: a modeled ratio (gecko/heuristic, feeIlRatioKnown
          // false) must never fire the launch fee-il exit — null skips the
          // rule, mirroring the normal chain's feeIlRatioKnown guard.
          feeIlRatio: hasMeasuredFees(metrics) ? metrics.feeIlRatio : null,
        });
      }

      function evaluateLaunchExit(pos: PositionRecord, fees: LaunchFees1h): LifecycleExit | null {
        if (pos.positionMode !== "launch") return null;
        // Profits lock before the loss-side lifecycle rules below.
        const tpExit = evaluateLaunchTpExit(pos);
        if (tpExit !== null) return tpExit;
        // Stale marks disable only the drawdown input (peakValueUsd null);
        // timebox / volume-decay / fee-IL are mark-independent and still vote.
        const launchExitEval = launchExitEvaluation(pos, fees);
        if (!launchExitEval.exit) return null;
        // The peak is NOT deleted here: the exit decision may still be
        // blocked downstream — the peak stays until the position actually
        // closes (see the launchPeakFees1h prune in the close path).
        const launchReason = launchExitEval.reason ?? "exit";
        return {
          reasoning: `[launch-${launchReason}] ${describeLaunchExitReason(launchReason, pos, fees)}`,
        };
      }

      // Runner scale-in (Heart Attack step 2): the dip band TRACKS the falling
      // price — re-anchor at dip% below the NEW price and top up with fresh
      // quote capital via the atomic rebalance. Runs only when the launch exit
      // did NOT fire this cycle — never scale into a dying position.
      /** Size a runner scale-in top-up in quote-token atomics (live price only).
       * Unavailable decimals/price top out at 0 and the top-up is skipped. */
      function sizeScaleInTopUp(topUpUsd: number): Effect.Effect<bigint, never> {
        return Effect.gen(function* () {
          const tokenXDecimals = yield* adapter
            .getTokenDecimals(pool.tokenX)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          // Live price only — a hardcoded fallback must never size a
          // top-up (useFallback: false; an unavailable price tops out at
          // 0 and the top-up is skipped).
          const priceX = (yield* adapter
            .getTokenPrices([pool.tokenX], { useFallback: false })
            .pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES))))[pool.tokenX];
          if (tokenXDecimals === null || priceX == null || priceX <= 0) return 0n;
          return BigInt(Math.floor((topUpUsd / priceX) * 10 ** tokenXDecimals));
        });
      }

      /** Emit the scale-in REBALANCE (SOL-reserved, dip-anchored, width-capped).
       * Null when the batch SOL budget cannot cover the top-up.
       */
      function emitScaleInDecision(
        pos: PositionRecord,
        topUpUsd: number,
        topUpAtomicX: bigint,
        scaleInReason: string | null | undefined,
        dipOffsetOverride?: number,
      ): Effect.Effect<AgentDecision | null, never> {
        return Effect.gen(function* () {
          // Reserve the SOL the top-up costs (autonomous canary/live
          // swaps SOL for a non-SOL quote leg): skip — never force —
          // when the batch budget cannot cover it, exactly like ENTER.
          const solCostLamports = resolveScaleInSolCost(
            solFundedEntryMode,
            topUpUsd,
            effectiveSolPriceUsd(entrySolPriceUsd, config.solPriceUsd),
            pool.tokenX === SOL_MINT || pool.tokenY === SOL_MINT,
          );
          function reserveScaleInSol(solCostLamports: bigint): boolean {
            if (solCostLamports <= 0n) return true;
            if (entrySolBudgetLamports < solCostLamports) return false;
            entrySolBudgetLamports -= solCostLamports;
            return true;
          }
          if (!reserveScaleInSol(solCostLamports)) {
            logger.info("Runner scale-in skipped — SOL budget insufficient", {
              pool: poolAddress,
              position: pos.positionId,
            });
            return null;
          }
          const dipOffset =
            dipOffsetOverride ?? resolveRunnerDipOffset(pool.binStep, config.launchRunnerDipPct);
          const runnerWidth = clampRunnerHalfWidth(
            dipOffset,
            config.launchRunnerHalfWidthBins,
            config.maxRebalanceRangeBins,
          );
          // EMIT a position-targeted REBALANCE decision: the normal
          // executor runs it through risk.evaluate (safety pause),
          // the agent overlay and the paper/live dispatch — after every
          // exit gate has had its say this cycle.
          return {
            action: "REBALANCE",
            poolAddress,
            positionId: pos.positionId,
            confidence: 1,
            reasoning: `[launch-scale-in] ${scaleInReason ?? "price step reached"}`,
            rebalanceParams: {
              newLowerBinId: pool.activeBinId - runnerWidth + dipOffset,
              newUpperBinId: pool.activeBinId + runnerWidth + dipOffset,
              slippageBps: config.maxSwapSlippageBps ?? 50,
              topUp: { amountXAtomic: topUpAtomicX, amountYAtomic: 0n },
              topUpUsd,
            },
          } as const;
        });
      }

      function maybeScaleInRunner(
        pos: PositionRecord,
        launchLifecycle: LifecycleExit | null,
      ): Effect.Effect<AgentDecision | null, never> {
        if (launchLifecycle !== null) return Effect.succeed(null);
        // Scale-in is an add: blocked while the position's mark OR any sibling
        // position on the pool is blind (sizing sums all pool positions).
        if (poolHasStaleRead()) return Effect.succeed(null);
        if (!(
          pos.launchRunner === true &&
          (config.launchRunnerScaleInEnabled !== false ||
            config.launchWinnerScaleInEnabled === true)
        )) {
          return Effect.succeed(null);
        }
        function sizeRunnerTopUp(): number {
          // Per-pool allocation headroom: a scale-in ADDS new capital to
          // the pool's aggregate exposure — the same cap the risk tail
          // applies to entries. Paper reads the live cash ledger, not the
          // cycle-start wallet snapshot.
          const cashUsd = config.paperTrading ? Math.max(paperCashUsd, 0) : lastWalletBalanceUsd;
          const poolExposureUsd = Array.from(trackedPositions.values())
            .filter((p) => p.poolAddress === poolAddress)
            .reduce((sum, p) => sum + p.currentValueUsd, 0);
          const portfolioValueUsd =
            cashUsd +
            Array.from(trackedPositions.values()).reduce((sum, p) => sum + p.currentValueUsd, 0);
          const poolCapUsd = Math.max(
            0,
            (config.maxPerPoolAllocationPct ?? 0.4) * portfolioValueUsd - poolExposureUsd,
          );
          return scaleInTopUpUsd({
            walletUsd: cashUsd,
            sizePct: config.launchRunnerScaleInSizePct ?? 0.25,
            poolCapUsd,
            maxTopUpUsd: config.launchPositionMaxSizeUsd ?? 100,
          });
        }

        function pickScaleInDecision() {
          const trigger = resolveScaleInTrigger(
            pos.launchRunnerAnchorPrice,
            pool.currentPrice,
            config.launchRunnerScaleInStepPct,
            pos.launchRunnerSteps,
            config.launchRunnerScaleInMaxSteps,
          );
          if (config.launchRunnerScaleInEnabled !== false) {
            const dip = shouldScaleInRunner(trigger);
            if (dip.scale) return { decision: dip, winner: false };
          }
          if (config.launchWinnerScaleInEnabled === true) {
            const equityPositive =
              pos.currentValueUsd + pos.cumulativeFeesClaimedUsd + pos.cumulativeRewardsClaimedUsd >
              pos.depositedUsd;
            const winner = shouldScaleInWinner({ ...trigger, equityPositive });
            if (winner.scale) return { decision: winner, winner: true };
          }
          return {
            decision: { scale: false, reason: null },
            winner: false,
          };
        }

        return Effect.gen(function* () {
          const { decision: scaleInDecision, winner } = pickScaleInDecision();
          if (scaleInDecision.scale && pos.positionPubKey !== null) {
            const topUpUsd = sizeRunnerTopUp();
            const topUpAtomicX = yield* sizeScaleInTopUp(topUpUsd);
            if (topUpUsd >= 5 && topUpAtomicX > 0n) {
              return yield* emitScaleInDecision(
                pos,
                topUpUsd,
                topUpAtomicX,
                scaleInDecision.reason,
                winner ? 0 : undefined,
              );
            }
          }
          return null;
        });
      }

      /** Lifecycle + pool-degradation EXIT gates (fa → launch → tp → W15 → IL → loss-cap → dust → TVL). */
      function conf1PositionExit(pos: PositionRecord, reasoning: string): AgentDecision {
        return {
          action: "EXIT",
          poolAddress,
          positionId: pos.positionId,
          confidence: 1,
          reasoning,
        };
      }

      function maybePositionLossCapExit(pos: PositionRecord): AgentDecision | null {
        const lossInput = {
          depositedUsd: pos.depositedUsd,
          currentValueUsd: pos.currentValueUsd,
          cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
          cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
          maxLossPct: config.maxPositionLossPct ?? 0.35,
        };
        if (!isPositionLossCapBreached(lossInput)) return null;
        return conf1PositionExit(pos, positionLossCapReasoning(lossInput));
      }

      function maybeMaxPositionAgeExit(pos: PositionRecord): AgentDecision | null {
        const ageInput = {
          positionMode: pos.positionMode ?? null,
          ageMs: Date.now() - pos.timestamp,
          maxAgeMs: config.maxPositionAgeMs ?? 0,
        };
        if (!isMaxPositionAgeBreached(ageInput)) return null;
        return conf1PositionExit(pos, maxPositionAgeReasoning(ageInput));
      }
      function maybeFeeStarvationExit(pos: PositionRecord): AgentDecision | null {
        const starveInput = {
          ageMs: Date.now() - pos.timestamp,
          cumulativeFeesUsd: pos.cumulativeFeesClaimedUsd,
          cumulativeRewardsUsd: pos.cumulativeRewardsClaimedUsd,
          starveAgeMs: config.feeStarvationAgeMs ?? 0,
          starveFeesUsd: config.feeStarvationMinFeesUsd ?? 1,
        };
        if (!isFeeStarved(starveInput)) return null;
        return conf1PositionExit(pos, feeStarvationReasoning(starveInput));
      }

      function checkDeterministicExits(
        pos: PositionRecord,
        faLifecycle: LifecycleExit | null,
        launchLifecycle: LifecycleExit | null,
        tpTargetLifecycle: LifecycleExit | null,
        ilDominance: IlDominanceSignal | null,
        suppressEconomicExit = false,
        supportRangeLifecycle: LifecycleExit | null = null,
      ): Effect.Effect<AgentDecision | null, Error> {
        function readTaCloses(): Effect.Effect<readonly number[], Error> {
          // A disabled gate needs no price-history read (TA_EXHAUSTION_ENABLED).
          if ((config.taExhaustionEnabled ?? true) !== true && config.taGateEnabled === false)
            return Effect.succeed([]);
          return Effect.gen(function* () {
            // TA closes feed: current_price history over a window sized for
            // TA_EXHAUSTION_MIN_POINTS closes with 2x slack for missed cycles;
            // measured sources only (datapi/geckoterminal), fail-open [].
            const taWindowMs = Math.max(
              60 * 60_000,
              TA_EXHAUSTION_MIN_POINTS * 2 * (config.scanIntervalMs ?? 600_000),
            );
            const taSnaps = yield* db
              .getLightSnapshots(poolAddress, pool.timestamp - taWindowMs, pool.timestamp)
              .pipe(
                Effect.catch(() =>
                  // SAFETY: The fallback literal satisfies the declared readonly array type.
                  Effect.succeed([] as ReadonlyArray<PoolSnapshot>),
                ),
              );
            return taSnaps
              .filter((s) => s.statsSource === "datapi" || s.statsSource === "geckoterminal")
              .map((s) => s.currentPrice);
          });
        }
        function checkLifecycleExit(): AgentDecision | null {
          if (faLifecycle) return conf1PositionExit(pos, faLifecycle.reasoning);
          if (launchLifecycle) return conf1PositionExit(pos, launchLifecycle.reasoning);
          if (tpTargetLifecycle) return conf1PositionExit(pos, tpTargetLifecycle.reasoning);
          if (supportRangeLifecycle) {
            return conf1PositionExit(pos, supportRangeLifecycle.reasoning);
          }
          return null;
        }
        return Effect.gen(function* () {
          const taCloses = yield* readTaCloses();
          const lifecycleExit = checkLifecycleExit();
          if (lifecycleExit) return lifecycleExit;
          // TA-exhaustion EXIT (#237): RSI(2) confluence over current_price
          // history. Profit-only: exits only when projected realized P&L (net
          // of modeled close costs) is known and non-negative; losing or
          // unknown positions fall through to loss-side capital protection.
          // Fail-open null when cold/junk.
          function taExhaustionExitIfAllowed(
            closes: readonly number[],
          ): Effect.Effect<AgentDecision | null, never> {
            if (suppressEconomicExit) return Effect.succeed(null);
            return checkTaExhaustionExit(closes, pos);
          }
          const taExit = yield* taExhaustionExitIfAllowed(taCloses);
          if (taExit) return taExit;
          // Bear-lane TA profit-lock: extended top (BB %B ≥ 1 + Supertrend
          // down) closes only a position already in profit.
          const taLockExit = maybeTaProfitLockExit(taCloses, pos);
          if (taLockExit) return taLockExit;
          if (w15Signals.depeg || w15Signals.liquidityDrain) {
            return conf1PositionExit(
              pos,
              buildW15ExitReasoning(w15Signals.depeg, w15Signals.liquidityDrain),
            );
          }
          function taPolicy(position: PositionRecord) {
            const base = resolveTaExhaustionPolicy({
              enabled: config.taExhaustionEnabled,
              rsiThreshold: config.taExhaustionRsiThreshold,
              minHoldMs: config.taExhaustionMinHoldMs,
              minNetUsd: config.taExhaustionMinNetUsd,
            });
            // Dynamic maturity floor (TA_EXHAUSTION_MATURITY_FLOOR, default
            // on): the TA exit may not fire before this position's realized
            // fees cover one round trip — the same break-even identity
            // economicExitMature applies to fee/IL and yield-regression
            // exits. Without it the gate fired at ~0.9h median holds and
            // paid certain round-trip costs for a noise-spike price leg.
            // A zero-fee position falls back to MIN_YIELD_EXIT_AGE_MS.
            const ageMs = Math.max(Date.now() - position.timestamp, 0);
            const roundTripCostUsd =
              researchTaCloseCostsUsd(position, ageMs) ??
              liveCloseCostsUsd({
                positionSizeUsd: position.depositedUsd,
                ageDays: ageMs / DAY_MS,
                swapCostPct: config.runnerSwapCostPct ?? 0,
                harvestCostUsd: config.feeCaptureHarvestCostUsd ?? 0,
                txCostUsd: config.harvestTxCostUsdEst ?? 0,
              });
            // Composition (cliff guard included) lives in hold-policy so the
            // replay kernel binds the identical floor (BR8).
            const minHoldMs = resolveTaMaturityFloorMs({
              enabled: config.taExhaustionMaturityFloor === true,
              ageMs,
              accruedFeesUsd: position.cumulativeFeesClaimedUsd,
              roundTripCostUsd,
              fallbackMs: config.minYieldExitAgeMs ?? 43_200_000,
              staticMinHoldMs: base.minHoldMs,
            });
            return minHoldMs > base.minHoldMs ? { ...base, minHoldMs } : base;
          }
          // Mirror the EXIT execution dispatch: live mode always uses live
          // accounting, and paper mode's PAPER_MODE_EXIT_LIVE hybrid uses it for
          // a live-identity position. The projection must price the close the
          // selected executor will actually run.
          function taLiveAccounting(position: PositionRecord): boolean {
            return (
              !config.paperTrading ||
              (config.paperModeExitLive === true && position.positionPubKey !== null)
            );
          }
          /**
           * Selected paper close cost for the TA projection when the SOL
           * deep-bid research lane is active: the same shared helper the paper
           * settlement uses (X-leg-only swap cost), so projection and close
           * agree. Undefined preserves the generic paper/live calculation.
           */
          function researchTaCloseCostsUsd(
            position: PositionRecord,
            ageMs: number,
          ): number | undefined {
            if (taLiveAccounting(position)) return undefined;
            if (!solBidResearchActive(config.solBidResearchEnabled, config.paperTrading)) {
              return undefined;
            }
            return resolvePaperCloseCostsUsd(
              position,
              paperCloseCostDepsFromConfig(config),
              Math.max(ageMs, 0) / DAY_MS,
              resolveSolBidCurrentXLegValueUsd(position, pool),
            );
          }
          // Paper settlement debits the modeled costs of every prior rebalance
          // (paperRebalanceCostsUsd over the position's REBALANCE events), so
          // the projection must debit them too. A live-executed close does not
          // charge them; a read failure matches the close path (caught → 0).
          function readTaRebalanceCosts(position: PositionRecord): Effect.Effect<number, never> {
            if (taLiveAccounting(position)) return Effect.succeed(0);
            // AX-PERF: this position's events only (position_id index) —
            // the pool-wide history read grew with every pool round-trip.
            return db.getPositionEventsByPosition(position.positionId).pipe(
              Effect.map((events) => paperRebalanceCostsUsd(events, position.positionId)),
              Effect.catch(() => Effect.succeed(0)),
            );
          }
          // A live close withdraws pending swap fees and sweeps pending LM
          // rewards; the mark (position holdings) includes neither. Reads are
          // bounded so a stalled RPC can never hold the TA vote (and the
          // loss-side exits queued behind it); a timeout or failed read is
          // unknown (NaN), never zero.
          function readTaPendingFeesUsd(position: PositionRecord): Effect.Effect<number, never> {
            if (!taLiveAccounting(position) || position.positionPubKey === null) {
              return Effect.succeed(0);
            }
            const read = adapter.getClaimableFeesUsd;
            if (read === undefined) return Effect.succeed(Number.NaN);
            return read(poolAddress, position.positionPubKey).pipe(
              Effect.timeout(TA_PENDING_READ_TIMEOUT),
              Effect.map((usd) => (usd === null ? Number.NaN : usd)),
              Effect.catch(() => Effect.succeed(Number.NaN)),
            );
          }
          function readTaPendingRewardsUsd(position: PositionRecord): Effect.Effect<number, never> {
            if (!taLiveAccounting(position) || position.positionPubKey === null) {
              return Effect.succeed(0);
            }
            const read = adapter.getClaimableRewardsUsd;
            if (read === undefined) return Effect.succeed(Number.NaN);
            return read(poolAddress, position.positionPubKey).pipe(
              Effect.timeout(TA_PENDING_READ_TIMEOUT),
              Effect.map((usd) => (usd === null ? Number.NaN : usd)),
              Effect.catch(() => Effect.succeed(Number.NaN)),
            );
          }
          // A Token-2022 transfer-fee leg makes the mark/pending USD (gross
          // amounts) differ from the close withdrawal (exclude-transfer-fee
          // amounts). Mint authorities are cached; a fee leg or an unreadable
          // mint makes the projection unknown rather than guessing a sign.
          function readTaNetAmountsKnown(position: PositionRecord): Effect.Effect<boolean, never> {
            if (!taLiveAccounting(position)) return Effect.succeed(true);
            return Effect.all(
              [adapter.getMintAuthorities(pool.tokenX), adapter.getMintAuthorities(pool.tokenY)],
              { concurrency: 2 },
            ).pipe(
              Effect.map(
                ([x, y]) => x.transferFeeEnabled !== true && y.transferFeeEnabled !== true,
              ),
              Effect.catch(() => Effect.succeed(false)),
            );
          }
          function maybeTaProfitLockExit(
            closes: readonly number[],
            position: PositionRecord,
          ): AgentDecision | null {
            if (config.taGateEnabled === false) return null;
            // Profit-lock prices the mark: never lock (or claim) profit on a blind mark.
            if (isStaleRead(position)) return null;
            const netPnlUsd =
              position.currentValueUsd +
              position.cumulativeFeesClaimedUsd +
              position.cumulativeRewardsClaimedUsd -
              position.depositedUsd;
            if (!isTaProfitLock(assessTaSignal({ closes }), netPnlUsd)) return null;
            return conf1PositionExit(
              position,
              taggedExitReason(
                "ta-profit-lock",
                `extended top (Bollinger %B>=1, Supertrend down) with net P&L $${netPnlUsd.toFixed(2)} — locking profit`,
              ),
            );
          }
          function checkTaExhaustionExit(
            closes: readonly number[],
            position: PositionRecord,
          ): Effect.Effect<AgentDecision | null, never> {
            return Effect.gen(function* () {
              // TA-exhaustion projects realized P&L from the mark: a stale
              // (blind fallback) mark must never trigger it (2026-12-14).
              if (isStaleRead(position)) return null;
              const policy = taPolicy(position);
              const ageMs = Math.max(Date.now() - position.timestamp, 0);
              // Pure preflight: the per-position DB/SDK reads below only run
              // when the confluence would actually vote.
              if (taExhaustionVote({ closes, ageMs, policy }) === null) return null;
              const liveAccounting = taLiveAccounting(position);
              const rebalanceCostsUsd = yield* readTaRebalanceCosts(position);
              const [pendingFeesUsd, pendingRewardsUsd, netAmountsKnown] = yield* Effect.all(
                [
                  readTaPendingFeesUsd(position),
                  readTaPendingRewardsUsd(position),
                  readTaNetAmountsKnown(position),
                ],
                { concurrency: 3 },
              );
              const researchCloseCostsUsd = researchTaCloseCostsUsd(position, ageMs);
              return maybeTaExhaustionExit({
                poolAddress,
                positionId: position.positionId,
                closes,
                ageMs,
                netPnlUsd: taExhaustionNetPnlUsd({
                  depositedUsd: position.depositedUsd,
                  currentValueUsd: position.currentValueUsd,
                  cumulativeFeesClaimedUsd: position.cumulativeFeesClaimedUsd,
                  cumulativeRewardsClaimedUsd: position.cumulativeRewardsClaimedUsd,
                  pendingFeesUsd,
                  pendingRewardsUsd,
                  rebalanceCostsUsd,
                  markKnown: position.valueMarkKnown === true,
                  // A live row without a measured entry overhead settles as
                  // NULL (exitOverheadUnknown); its projection is unknown too.
                  entryOverheadKnown:
                    !(liveAccounting && position.positionPubKey !== null) ||
                    hasMeasuredEntryOverhead(position.entryOverheadUsd),
                  transferFeeKnown: netAmountsKnown,
                  ageMs,
                  paperTrading: !liveAccounting,
                  swapCostPct: config.runnerSwapCostPct,
                  harvestCostUsd: config.feeCaptureHarvestCostUsd,
                  conversionCostPct: config.feeCaptureConversionCostPct,
                  txCostUsd: config.harvestTxCostUsdEst,
                  ...(researchCloseCostsUsd !== undefined
                    ? { closeCostsUsd: researchCloseCostsUsd }
                    : undefined),
                }),
                policy,
              });
            });
          }
          function checkIlDominanceExit(): Effect.Effect<AgentDecision | null, Error> {
            return Effect.gen(function* () {
              if (!ilDominance) return null;
              yield* alertSvc.sendAlert({
                type: "il_dominance",
                severity: "critical",
                message: `IL dominance EXIT on ${pool.tokenXSymbol}/${pool.tokenYSymbol} position ${pos.positionId}: IL $${ilDominance.ilUsd.toFixed(2)} exceeds ${config.ilDominanceExitFactor ?? 2}× fees ($${ilDominance.feesClaimedUsd.toFixed(2)})`,
                poolAddress,
                positionId: pos.positionId,
                data: {
                  ilUsd: ilDominance.ilUsd,
                  hodlValueUsd: ilDominance.hodlValueUsd,
                  feesClaimedUsd: ilDominance.feesClaimedUsd,
                },
              });
              return conf1PositionExit(
                pos,
                taggedExitReason(
                  "il-dominance",
                  `$${ilDominance.ilUsd.toFixed(2)} IL exceeds ${config.ilDominanceExitFactor ?? 2}× cumulative fees ($${ilDominance.feesClaimedUsd.toFixed(2)}) while out of range`,
                ),
              );
            });
          }

          const ilExit = yield* checkIlDominanceExit();
          if (ilExit) return ilExit;
          // Grouped to keep this generator's branch count under the
          // project's complexity ceiling (mirrors checkTvlDropExit /
          // checkIlDominanceExit being pulled into their own closures).
          // Both are simple synchronous checks with no alert/memory side
          // effects, so combining them doesn't change externally-observable
          // ordering vs the alerting exits (IL-dominance above, TVL-drop below).
          function checkLossCapOrDustExit(): AgentDecision | null {
            // Both legs price the mark (loss cap + dust cleanup): a stale
            // blind mark neither breaches the cap nor reads as dust.
            if (isStaleRead(pos)) return null;
            const lossCapExit = maybePositionLossCapExit(pos);
            if (lossCapExit) return lossCapExit;
            if (!isDustExit(config.dustExitUsd, pos.currentValueUsd)) return null;
            // Dust cleanup: a position whose REAL mark fell below the dust
            // threshold is dead capital — reclaim the slot for a real position.
            // Shadow mode records it; live mode closes it.
            return conf1PositionExit(
              pos,
              buildDustExitReasoning(pos.currentValueUsd, config.dustExitUsd),
            );
          }
          const lossCapOrDustExit = checkLossCapOrDustExit();
          if (lossCapOrDustExit) return lossCapOrDustExit;
          // Age exits grouped (max-age → starvation) to keep the generator
          // under the complexity ceiling; both are synchronous, order
          // preserved: loss-cap → dust → tvl-drop → max-age → starvation.
          function checkAgeExit(): AgentDecision | null {
            const maxAgeExit = maybeMaxPositionAgeExit(pos);
            if (maxAgeExit) return maxAgeExit;
            return suppressEconomicExit ? null : maybeFeeStarvationExit(pos);
          }
          function checkTvlDropExit(): Effect.Effect<AgentDecision | null, Error> {
            return Effect.gen(function* () {
              if (!(tvlVelocity < -config.tvlDropExitPct)) return null;
              // Datapi TVL can glitch for a single refresh while on-chain
              // reserves are intact (paper A/B 2026-12: $103.6k -> $57.6k ->
              // $103.6k with unchanged price/bins). Corroborate a Data-API
              // drop against on-chain reserve TVL before closing; a failed or
              // unusable corroborating read fails open to the existing exit.
              if (pool.statsSource === "datapi" && previousTvlUsd !== null && previousTvlUsd > 0) {
                // Reuse the fresh cycle pool state's on-chain TVL when it has
                // one; otherwise fall back to ONE memoized corroborating read
                // per pool-cycle (never per position).
                const onChainTvlUsd = yield* resolveTvlDropOnChainTvl();
                if (
                  isTvlDropContradictedByOnChain({
                    previousTvlUsd,
                    onChainTvlUsd,
                    dropThresholdPct: config.tvlDropExitPct,
                  })
                ) {
                  logger.info(
                    "[tvl-drop] Data API TVL drop contradicted by on-chain reserves — exit suppressed",
                    {
                      pool: poolAddress,
                      previousTvlUsd,
                      datapiTvlUsd: pool.tvlUsd,
                      onChainTvlUsd,
                    },
                  );
                  return null;
                }
              }
              if (!poolExitFired) {
                yield* memory
                  .upsert({
                    category: "warning",
                    content: `Pool ${poolAddress} TVL dropped sharply. Exit triggered.`,
                    poolAddress,
                  })
                  .pipe(Effect.catch(() => Effect.void));
              }
              return {
                action: "EXIT",
                poolAddress,
                positionId: pos.positionId,
                confidence: 0.85,
                reasoning: taggedExitReason(
                  "tvl-drop",
                  `TVL dropped ${(Math.abs(tvlVelocity) * 100).toFixed(1)}% — capital protection exit`,
                ),
              } as const;
            });
          }

          const tvlExit = yield* checkTvlDropExit();
          if (tvlExit) return tvlExit;
          const ageExit = checkAgeExit();
          if (ageExit) return ageExit;
          return null;
        });
      }

      // Volume-authenticity EXIT (fee-trend signal, not capital danger):
      // hold-bias suppresses it for in-range positions still harvesting.
      function checkVolumeAuthExit(
        pos: PositionRecord,
      ): Effect.Effect<AgentDecision | null, Error> {
        if (hasMeasuredVolume(metrics) && volumeAuth < thresholdsFor(pos).volumeAuthThreshold) {
          // Hold-bias (HOLD_BIAS_ENABLED): the volume-authenticity EXIT is a
          // fee-TREND signal — under hold-bias an in-range position keeps
          // collecting fees instead of being recycled through spread cost.
          if (config.holdBiasEnabled === true && pos.outOfRangeSince === null) {
            console.info(
              `[hold-bias] suppressing volume-auth EXIT ${poolAddress} — in-range position keeps harvesting`,
            );
            return Effect.succeed(null);
          }
          return Effect.gen(function* () {
            return {
              action: "EXIT",
              poolAddress,
              positionId: pos.positionId,
              confidence: 0.8,
              reasoning: taggedExitReason(
                "volume-authenticity",
                `Volume authenticity ${volumeAuth.toFixed(2)} below threshold`,
              ),
            } as const;
          });
        }
        return Effect.succeed(null);
      }

      // Fee/IL EXIT (immature positions exempt — the ratio is near-zero before
      // fees accrue): hold-bias suppresses in-range wobbles above -10%.
      // Dynamic maturity: the fixed age gate replaced by THIS position's
      // realized fee rate (engine/hold-policy.ts).
      function economicExitMature(pos: PositionRecord): boolean {
        return (
          Date.now() - pos.timestamp >=
          resolveExitMaturityMs({
            ageMs: Math.max(Date.now() - pos.timestamp, 0),
            accruedFeesUsd: pos.cumulativeFeesClaimedUsd,
            roundTripCostUsd: liveCloseCostsUsd({
              positionSizeUsd: pos.depositedUsd,
              ageDays: Math.max(Date.now() - pos.timestamp, 0) / DAY_MS,
              swapCostPct: config.runnerSwapCostPct ?? 0,
              harvestCostUsd: config.feeCaptureHarvestCostUsd ?? 0,
              txCostUsd: config.harvestTxCostUsdEst ?? 0,
            }),
            fallbackMs: config.minYieldExitAgeMs ?? 43_200_000,
          })
        );
      }

      function checkFeeIlExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, Error> {
        // binUtilizationKnown guard: with bin reserves unknown the IL
        // concentration multiplier falls back to 1 (minimum IL estimate),
        // inflating the ratio and silently suppressing this exit. Unknown
        // bins → ratio untrustworthy → skip (trailing/loss-cap still guard).
        if (
          economicExitMature(pos) &&
          hasMeasuredFees(metrics) &&
          metrics.binUtilizationKnown &&
          feeIlRatio < 0.5
        ) {
          // feeIlRatioUnknown (heuristic) → skip: a fabricated-low ratio must
          // not force an exit.
          if (
            config.holdBiasEnabled === true &&
            pos.outOfRangeSince === null &&
            pos.currentValueUsd >= pos.depositedUsd * 0.9
          ) {
            // Hold-bias: a fee/IL dip on an in-range position not yet down
            // >10% is a fee-trend wobble, not capital danger — keep harvesting.
            console.info(
              `[hold-bias] suppressing fee/IL EXIT ${poolAddress} — in-range, drawdown ${(100 - (pos.currentValueUsd / Math.max(pos.depositedUsd, 0.01)) * 100).toFixed(1)}% within tolerance`,
            );
            return Effect.succeed(null);
          }
          return Effect.gen(function* () {
            return {
              action: "EXIT",
              poolAddress,
              positionId: pos.positionId,
              confidence: 0.75,
              reasoning: taggedExitReason(
                "fee-il",
                `Fee/IL ratio ${feeIlRatio.toFixed(2)} below 0.5`,
              ),
            } as const;
          });
        }
        return Effect.succeed(null);
      }

      // G7 yield-regression: a tracked position whose MEASURED fee APR fell
      // below its entry-time APR × threshold is dead capital (launch excluded).
      function checkYieldRegressionExit(
        pos: PositionRecord,
      ): Effect.Effect<AgentDecision | null, Error> {
        const yieldWindowMature = economicExitMature(pos);
        if (!(
          yieldWindowMature &&
          pos.positionMode !== "launch" &&
          pool.statsSource === "datapi" &&
          poolFeeAprPct > 0
        )) {
          return Effect.succeed(null);
        }
        return Effect.gen(function* () {
          // Measured (datapi) only; the entry baseline is recorded at ENTER
          // execution (`yieldbase:<positionId>`). Launch positions have their
          // own timebox lifecycle — excluded here.
          const baselineRaw = yield* db
            .getMetadata(`yieldbase:${pos.positionId}`)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          let entryAprPct: number | null = null;
          if (baselineRaw) {
            try {
              // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              entryAprPct = (JSON.parse(baselineRaw) as { entryAprPct: number }).entryAprPct;
            } catch {
              entryAprPct = null;
            }
          }
          const regressionPct = config.yieldRegressionExitPct ?? 0.5;
          const entryApr = entryAprPct;
          if (
            entryApr !== null &&
            yieldRegressionFires({
              entryAprPct: entryApr,
              currentAprPct: poolFeeAprPct,
              regressionPct,
            })
          ) {
            if (
              config.holdBiasEnabled === true &&
              pos.outOfRangeSince === null &&
              pos.currentValueUsd >= pos.depositedUsd * 0.9
            ) {
              // Hold-bias: APR decay alone doesn't sell an in-range position
              // that isn't materially underwater — fees still accrue.
              console.info(
                `[hold-bias] suppressing yield-regression EXIT ${poolAddress} — in-range, APR decay only`,
              );
              return null;
            }
            return {
              action: "EXIT",
              poolAddress,
              positionId: pos.positionId,
              confidence: 1,
              reasoning: `[yield-regression] APR ${poolFeeAprPct.toFixed(0)}% < ${(regressionPct * 100).toFixed(0)}% of entry ${entryApr.toFixed(0)}%`,
            } as const;
          }
          return null;
        });
      }

      // Trailing stop (profit protection): breach must persist across
      // consecutive cycles (#153) — a single noisy snapshot never fires.
      function checkTrailingStopExit(
        pos: PositionRecord,
      ): Effect.Effect<AgentDecision | null, Error> {
        function trackTrailingBreach(breached: boolean): number {
          if (!breached) {
            trailingStopBreachCount.delete(pos.positionId);
            return 0;
          }
          const breaches = (trailingStopBreachCount.get(pos.positionId) ?? 0) + 1;
          setBoundedMap(trailingStopBreachCount, pos.positionId, breaches, MAX_WARNED_POOLS);
          return breaches;
        }

        return Effect.gen(function* () {
          // Launch positions are exempt: the launch lifecycle's own
          // drawdown (25% shakeout-tolerant) owns their downside. The
          // generic trailing stop preempted it — a dip-anchored runner sits
          // underwater by design pre-fill, and a 10-20% generic stop fired
          // before the ladder could fill.
          if (pos.positionMode === "launch") return null;
          // Equity drawdown prices the mark: a stale cycle neither counts a
          // breach nor fires — clear any prior count so recovery re-confirms.
          if (isStaleRead(pos)) {
            trailingStopBreachCount.delete(pos.positionId);
            return null;
          }
          const estimatedValue = pos.currentValueUsd;
          // Equity-based drawdown (mark + banked fees net of recompounded
          // vs the equity peak) — a fee-blind mark drawdown crystallized
          // round trips on positions whose banked fees already covered the dip.
          const equityValueUsd = trailingEquityUsd(pos);
          const { highest, drawdown } = computeTrailingDrawdown(
            equityValueUsd,
            pos.highestValueUsd,
            pos.depositedUsd,
          );
          const breached = drawdown > config.trailingStopPct;
          const breaches = trackTrailingBreach(breached);
          if (breached && breaches >= config.trailingStopConfirmCycles) {
            return {
              action: "EXIT",
              poolAddress,
              positionId: pos.positionId,
              confidence: 0.8,
              reasoning: taggedExitReason(
                "trailing-stop",
                `value dropped ${(drawdown * 100).toFixed(1)}% from peak $${highest.toFixed(2)} (${breaches}/${config.trailingStopConfirmCycles} cycles)`,
              ),
            } as const;
          }
          if (!breached) {
            // Only a genuinely non-breaching cycle emits the large-pnl warning;
            // a breached-but-unconfirmed cycle is on the path to a trailing-stop
            // EXIT and the confirmed critical alert — no warning spam first.
            const pnlPct = computeUnrealizedPnlPct(pos.depositedUsd, estimatedValue);
            if (pnlPct < -0.15) {
            }
          }
          return null;
        });
      }

      // Bonus-stage verdicts computed in Phase 1 (keyed by positionId) and
      // consumed in Phase 2 to hold the token side instead of repositioning.
      const bonusStageByPosition = new Map<string, BonusStageVerdict>();

      // EXIT decision for one position: deterministic gates first (each may
      // still be suppressed by hold-bias), then the trailing stop. An EXIT
      // from any gate wins over a scale-in REBALANCE. A bonus-stage hold
      // suppresses fee/trend exits, trailing stop and TA exhaustion; hard
      // capital protection (loss cap, W15, TVL drop, TP) stays armed.
      function decidePositionExit(
        pos: PositionRecord,
        faLifecycle: LifecycleExit | null,
        launchLifecycle: LifecycleExit | null,
        tpTargetLifecycle: LifecycleExit | null,
        ilDominance: IlDominanceSignal | null,
        bonusStage: BonusStageVerdict | null = null,
        supportRangeLifecycle: LifecycleExit | null = null,
      ): Effect.Effect<AgentDecision | null, Error> {
        return Effect.gen(function* () {
          const forcedReason = bonusStageExitReason(bonusStage);
          if (forcedReason !== null) return conf1PositionExit(pos, forcedReason);
          const bonusActive = bonusStageIsActive(bonusStage);
          const scaleIn = bonusActive ? null : yield* maybeScaleInRunner(pos, launchLifecycle);
          const deterministicExit = yield* checkDeterministicExits(
            pos,
            faLifecycle,
            launchLifecycle,
            tpTargetLifecycle,
            bonusActive ? null : ilDominance,
            bonusActive,
            supportRangeLifecycle,
          );
          if (deterministicExit !== null) return deterministicExit;
          if (bonusActive) return null;
          const exitDecision =
            (yield* checkVolumeAuthExit(pos)) ??
            (yield* checkFeeIlExit(pos)) ??
            (yield* checkYieldRegressionExit(pos)) ??
            (yield* checkTrailingStopExit(pos));
          return exitDecision ?? scaleIn;
        });
      }

      // W15 fast-EXIT pre-alert (fires whenever the signals are present,
      // independent of any single position's exit decision).
      function alertW15Signals(): Effect.Effect<void, never> {
        if (!(w15Signals.depeg || w15Signals.liquidityDrain)) return Effect.void;
        return Effect.gen(function* () {
          const reasons = [
            ...(w15Signals.depeg
              ? [`stablecoin deviation ${(w15Signals.depeg.deviationUsd * 100).toFixed(2)}%`]
              : []),
            ...(w15Signals.liquidityDrain
              ? [
                  `TVL ${(w15Signals.liquidityDrain.tvlPct * 100).toFixed(1)}%, volume ${(w15Signals.liquidityDrain.volumePct * 100).toFixed(1)}%`,
                ]
              : []),
          ];
          yield* alertSvc.sendAlert({
            type: w15Signals.liquidityDrain ? "liquidity_drain" : "stablecoin_depeg",
            severity: "critical",
            message: `Fast EXIT signal on ${pool.tokenXSymbol}/${pool.tokenYSymbol}: ${reasons.join("; ")}`,
            poolAddress,
            data: { ...w15Signals },
          });
        });
      }

      // ── Per-position tracking ───────────────────────────────────────────
      // A pool may hold several positions (tight+wide pairs). Every position
      // gets independent OOR tracking, value estimation, and its own
      // EXIT/REBALANCE/HOLD decision; the pool gets at most one ENTER.
      let poolPositions = positionsForPool(trackedPositions, poolAddress).sort(
        (a, b) => a.timestamp - b.timestamp || a.positionId.localeCompare(b.positionId),
      );

      // Stale-read sets for this pool-cycle (populated after the value
      // refresh loop below; the gate closures above read them at call time).
      // A stale position's currentValueUsd is the blind fallback mark:
      // mark-projection exits must not vote on it, adds on the pool are
      // blocked, and past the hard limit the position is force-exited.
      const stalePositionIds = new Set<string>();
      const staleForcedExitIds = new Set<string>();
      const staleSinceMsByPosition = new Map<string, number>();
      const isStaleRead = (pos: PositionRecord): boolean => stalePositionIds.has(pos.positionId);
      const poolHasStaleRead = (): boolean =>
        poolPositions.some((p) => stalePositionIds.has(p.positionId));
      const isManagedPoolForEnter = (): boolean =>
        poolPositions.length > 0 ||
        approvedPoolAddresses.includes(poolAddress) ||
        autonomousCandidatePools.has(poolAddress) ||
        marketScanPools.has(poolAddress) ||
        // Launch Mode v2: launch-gated pools are managed pools once the
        // execution lane is enabled (empty set on the default path).
        launchScanPools.has(poolAddress);

      // OOR tracking must run before EXIT conditions so that out-of-range
      // cycle counts accumulate even when fee/IL triggers an EXIT.
      for (const pos of poolPositions) {
        yield* trackPositionRange(pos, pool);
      }

      // Per-cycle external-close reconcile: one position fetch per pool,
      // matched per position pubkey so a sibling's external close only
      // removes its own record.
      poolPositions = yield* reconcileExternalCloses(poolPositions);

      const { netDriftBins, volatilityStddev, volatilityBins, recentBins } =
        resolvePoolDriftMetrics(binHistory, poolAddress, config.volatilityLookbackSnapshots);
      // SystemOne shadow consult + paper-only soft-gate judgments: ENTER-candidate
      // pools only, AFTER Phase-1 EXITs + W15 alerts so advisory latency
      // (~0.5-2.5s + pacing) never blocks capital protection. Fail-open:
      // disabled without SYSTEMONE_ENABLED + credentials; transport/parse failures return
      // ok:false (paced via systemOneFetch, no retry). Returns judgments for the
      // soft gate; memory logs disagreements only.
      interface SystemOneConsult {
        readonly judgments: SystemOneJudgments | null;
        readonly fromCache: boolean;
      }
      // Module-scope fetch (below): consult + store under one cache key so
      // the shadow path and the ENTER-slot fresh re-consult share it.
      function runSystemOneShadowLog(): Effect.Effect<SystemOneConsult, never> {
        return Effect.gen(function* () {
          if (
            systemOneShadowSkipped({
              enabled: config.systemOneEnabled,
              cloudflareAccountId: config.cloudflareAccountId,
              cloudflareApiToken: config.cloudflareApiToken,
              entryEligible,
              poolExitFired,
              openPositionCount: trackedPositions.size,
              maxOpenPositions: config.maxOpenPositions,
            })
          )
            return { judgments: null, fromCache: false };
          const cacheKey = systemOneCacheKey(
            poolAddress,
            pool.statsSource,
            netDriftBins,
            pool.activeBinId,
          );
          const cached = systemOneCachedVerdict(
            cacheKey,
            Date.now(),
            config.systemOneCacheTtlMs ?? 45 * 60_000,
          );
          if (cached !== null) return { judgments: cached, fromCache: true };
          const heuristic = buildSystemOneShadowHeuristic({
            entryStrategyType: config.entryStrategyType,
            volatilityStddev,
            volatilityExitStddev: config.volatilityExitStddev,
            netDriftBins,
            maxNegativeDriftBins: config.marketScanMaxNegativeDriftBins,
          });
          const judgments = yield* fetchSystemOneVerdict({
            poolAddress,
            pool,
            metrics,
            volatilityStddev,
            netDriftBins,
            recentBinCount: recentBins.length,
            cloudflareAccountId: config.cloudflareAccountId,
            cloudflareApiToken: config.cloudflareApiToken,
            systemOneTimeoutMs: config.systemOneTimeoutMs,
          });
          if (judgments === null) return { judgments: null, fromCache: false };
          const disagrees = systemOneShadowDisagrees(judgments, heuristic);
          logSystemOneShadowVerdict(poolAddress, judgments, heuristic, metrics, disagrees);
          if (!disagrees) return { judgments, fromCache: false };
          yield* memory
            .upsert({
              category: "pattern",
              content: `SystemOne shadow disagree ${poolAddress}: systemOne-deposit=${judgments.depositPick} heuristic-deposit=${heuristic.deposit} toxic=${judgments.toxicFlowNoul} stress=${judgments.regimeStressNoul}`,
              poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          return { judgments, fromCache: false };
        });
      }

      // Wave 9: resolve the entry/rebalance range half-width once per
      // pool-cycle — static baseline (ENTRY_RANGE_HALF_WIDTH_BINS or the
      // binStep tier), scaled by σ when VOLATILITY_ADAPTIVE_RANGES is on.
      // σ=0 (cold start, <2 snapshots) yields the bounded baseline.
      const rangeHalfWidth = resolveRangeHalfWidth({
        binStep: pool.binStep,
        configuredBaseHalfWidth: config.entryRangeHalfWidthBins,
        adaptiveEnabled: config.volatilityAdaptiveRanges,
        volatilityStddev,
        maxFullRangeBins: config.maxRebalanceRangeBins,
        minPriceCoveragePct: config.minRangeHalfWidthPct,
      });

      // Bear-lane TA state for this pool-cycle: loaded lazily by the
      // [ta-gate] ENTER check (Gecko daily bars primary, measured snapshot
      // closes fallback) and consumed by the normal ENTER push + idle
      // redeploy capture. Null = unknown (cold/junk/disabled) — fail-open.
      let poolTaSignal: TaSignal | null = null;
      let poolTaDip: TaEntryDip | null = null;
      // AX-X falling-knife input: whether either leg is non-major (the
      // known ~24h change arrives via entryGates). Consumed only by the
      // runner/launch drift gates when bin drift is unknown.
      const poolHasNonMajorLeg = !(
        isStableOrSol(pool.tokenX, config.stablecoinMints ?? new Set<string>()) &&
        isStableOrSol(pool.tokenY, config.stablecoinMints ?? new Set<string>())
      );
      // TA/support OHLCV must be tokenY-per-tokenX (same orientation as
      // pool.currentPrice), not Gecko's default USD: request quote-token
      // candles and validate returned base/quote mints against the adapter
      // pool tokens; mismatch/unknown meta → null (support unknown, fail-closed).
      function loadPoolPriceOhlcv(
        options: Pick<OhlcvRequestOptions, "timeframe" | "limit" | "aggregate"> = {},
      ): Promise<GeckoOhlcvSignals | null> {
        return getGeckoPoolOhlcv(poolAddress, { ...options, currency: "token" })
          .then((raw) =>
            raw === null ? null : normalizeGeckoOhlcvToPoolPrice(raw, pool.tokenX, pool.tokenY),
          )
          .catch(() => null);
      }

      function loadTaSignal(force = false): Effect.Effect<TaSignal | null, never> {
        return Effect.gen(function* () {
          if (!force && config.taGateEnabled === false) return null;
          const ohlcv = yield* Effect.promise(() => loadPoolPriceOhlcv());
          if (ohlcv !== null) {
            // Gecko signals carry bars newest-first; assess in ascending time.
            const bars = [...ohlcv.bars].sort((a, b) => a.timestampSec - b.timestampSec);
            if (bars.length >= TA_SIGNAL_MIN_POINTS) {
              const fromBars = assessTaSignal({
                closes: bars.map((b) => b.close),
                highs: bars.map((b) => b.high),
                lows: bars.map((b) => b.low),
                ath: ohlcv.atlHigh,
                athKnown: ohlcv.atlHigh > 0,
              });
              if (fromBars !== null) return fromBars;
            }
          }
          const taWindowMs = Math.max(
            60 * 60_000,
            TA_EXHAUSTION_MIN_POINTS * 2 * (config.scanIntervalMs ?? 600_000),
          );
          const taSnaps = yield* db
            .getLightSnapshots(poolAddress, pool.timestamp - taWindowMs, pool.timestamp)
            .pipe(
              Effect.catch(() =>
                // SAFETY: The fallback literal satisfies the declared readonly array type.
                Effect.succeed([] as ReadonlyArray<PoolSnapshot>),
              ),
            );
          return assessTaSignal({
            closes: taSnaps
              .filter((s) => s.statsSource === "datapi" || s.statsSource === "geckoterminal")
              .map((s) => s.currentPrice),
          });
        });
      }

      // Bonus-stage support context (daily Fib support + 15m/1h/2h supertrend),
      // loaded lazily for OOR-below bid-ask positions only and memoized per
      // pool-cycle. Intraday OHLCV uses Gecko minute/hour endpoints (cached).
      interface BonusStageSupportContext {
        readonly support: ReturnType<typeof evaluateBonusStageSupport>;
        readonly daily: TaSignal | null;
      }
      let bonusStageSupportCache: BonusStageSupportContext | null = null;

      function barsOfSignal(signal: GeckoOhlcvSignals | null): ReadonlyArray<GeckoOhlcvBar> {
        return signal === null ? [] : signal.bars;
      }

      function ascendingBars(bars: ReadonlyArray<GeckoOhlcvBar>): GeckoOhlcvBar[] {
        return [...bars].sort((a, b) => a.timestampSec - b.timestampSec);
      }

      function timeframeFromBars(
        label: string,
        bars: ReadonlyArray<GeckoOhlcvBar>,
      ): BonusStageTimeframe {
        return {
          label,
          closes: bars.map((b) => b.close),
          highs: bars.map((b) => b.high),
          lows: bars.map((b) => b.low),
        };
      }

      function buildBonusStageTimeframes(
        hourlyBars: ReadonlyArray<GeckoOhlcvBar>,
        twoHourBars: ReadonlyArray<GeckoOhlcvBar>,
        fifteenMinBars: ReadonlyArray<GeckoOhlcvBar>,
      ): BonusStageTimeframe[] {
        const timeframes: BonusStageTimeframe[] = [];
        if (hourlyBars.length >= 11)
          timeframes.push(timeframeFromBars("supertrend-1h", hourlyBars));
        if (twoHourBars.length >= 11)
          timeframes.push(timeframeFromBars("supertrend-2h", twoHourBars));
        if (fifteenMinBars.length >= 11) {
          timeframes.push(timeframeFromBars("supertrend-15m", fifteenMinBars));
        }
        return timeframes;
      }

      function resolveIntradayTimeframes(
        hourlySignal: GeckoOhlcvSignals | null,
        fifteenMinSignal: GeckoOhlcvSignals | null,
      ): BonusStageTimeframe[] {
        const hourlyBars = ascendingBars(barsOfSignal(hourlySignal));
        // Derive 2h bars locally from the hourly series: GeckoTerminal's
        // hourly aggregate endpoint only accepts 1/4/12 (aggregate=2 is 400).
        const twoHourBars = aggregateGeckoOhlcvBars(hourlyBars, 7_200);
        const fifteenMinBars = ascendingBars(barsOfSignal(fifteenMinSignal));
        return buildBonusStageTimeframes(hourlyBars, twoHourBars, fifteenMinBars);
      }

      function loadIntradaySignals(): Effect.Effect<
        readonly [GeckoOhlcvSignals | null, GeckoOhlcvSignals | null],
        never
      > {
        return Effect.all(
          [
            Effect.promise(() =>
              loadPoolPriceOhlcv({ timeframe: "hour", limit: DEFAULT_HOURLY_OHLCV_LIMIT }),
            ),
            Effect.promise(() =>
              loadPoolPriceOhlcv({
                timeframe: "minute",
                aggregate: DEFAULT_FIFTEEN_MIN_OHLCV_AGGREGATE,
                limit: DEFAULT_FIFTEEN_MIN_OHLCV_LIMIT,
              }),
            ),
          ],
          { concurrency: 2 },
        );
      }

      function assembleBonusStageSupport(
        daily: TaSignal | null,
        hourlySignal: GeckoOhlcvSignals | null,
        fifteenMinSignal: GeckoOhlcvSignals | null,
      ): BonusStageSupportContext {
        const timeframes = resolveIntradayTimeframes(hourlySignal, fifteenMinSignal);
        const support = evaluateBonusStageSupport({
          timeframes,
          dailySupportPrice: numberOrNull(daily?.supportPrice),
          dailyAtSupport: daily?.atSupport === true,
          dailyBrokenSupport: daily?.brokenSupport === true,
          currentPrice: pool.currentPrice,
          tolerancePct: numberOrDefault(config.bonusStageSupportTolerancePct, 0.02),
        });
        return { support, daily };
      }

      function loadBonusStageSupport(): Effect.Effect<BonusStageSupportContext, never> {
        return Effect.gen(function* () {
          if (bonusStageSupportCache !== null) return bonusStageSupportCache;
          const daily = yield* loadTaSignal(true);
          const [hourly, fifteenMin] = yield* loadIntradaySignals();
          bonusStageSupportCache = assembleBonusStageSupport(daily, hourly, fifteenMin);
          return bonusStageSupportCache;
        });
      }

      // Opt-in support-range lane (paper-first): share the daily TA signal +
      // intraday Supertrend lines for nearest-support selection, resolved only
      // when a normal ENTER reaches the decision push. Unknown/junk history
      // yields no support and the pure resolver falls back to the default
      // lower band — never a guessed support level.
      interface SupportRangeTaContext {
        readonly dailySignal: TaSignal | null;
        readonly timeframes: ReadonlyArray<BonusStageTimeframe>;
      }
      let supportRangeTaCache: SupportRangeTaContext | null = null;

      function loadSupportRangeTaContext(): Effect.Effect<SupportRangeTaContext, never> {
        return Effect.gen(function* () {
          if (supportRangeTaCache !== null) return supportRangeTaCache;
          const dailySignal = yield* loadTaSignal(true);
          const [hourly, fifteenMin] = yield* loadIntradaySignals();
          const timeframes = resolveIntradayTimeframes(hourly, fifteenMin);
          supportRangeTaCache = { dailySignal, timeframes };
          return supportRangeTaCache;
        });
      }

      function resolveSupportRangePlanForPool(): Effect.Effect<SupportRangePlan | null, never> {
        if (!supportRangeActive(config.supportRangeEnabled, config.paperTrading)) {
          return Effect.succeed(null);
        }
        return Effect.gen(function* () {
          const maxWidthBins = supportRangeMaxWidthBins(config.maxRebalanceRangeBins);
          if (maxWidthBins < 5) return null;
          const ta = yield* loadSupportRangeTaContext();
          const support = selectNearestCredibleSupport({
            currentPrice: pool.currentPrice,
            dailySignal: ta.dailySignal,
            timeframes: ta.timeframes,
          });
          return resolveSupportRangePlan({
            activeBinId: pool.activeBinId,
            binStep: pool.binStep,
            currentPrice: pool.currentPrice,
            support,
            taSignal: ta.dailySignal,
            config: {
              defaultLowerPct: numberOrDefault(config.supportRangeDefaultLowerPct, 0.5),
              extendedLowerPct: numberOrDefault(config.supportRangeExtendedLowerPct, 0.7),
              upperPct: numberOrDefault(config.supportRangeUpperPct, 0.05),
              athExtremeProximity: numberOrDefault(config.supportRangeAthExtremeProximity, 0.95),
              maxWidthBins,
            },
          });
        });
      }

      function resolveSupportRangeLifecycleExitForPosition(
        pos: PositionRecord,
      ): Effect.Effect<LifecycleExit | null, never> {
        if (!supportRangeActive(config.supportRangeEnabled, config.paperTrading)) {
          return Effect.succeed(null);
        }
        return Effect.gen(function* () {
          const raw = yield* db
            .getMetadata(supportRangeMetaKey(pos.positionId))
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const meta = parseSupportRangeEntryMeta(raw);
          const verdict = evaluateSupportRangeLifecycleExit({
            enabled: true,
            meta,
            positionTimestampMs: pos.timestamp,
            currentPrice: pool.currentPrice,
            nowMs: Date.now(),
            invalidationStopPct: numberOrDefault(config.supportRangeInvalidationStopPct, 0.08),
            maxHoldMs: numberOrDefault(config.supportRangeMaxHoldMs, 0),
          });
          return verdict.exit && verdict.reasoning !== null
            ? { reasoning: verdict.reasoning }
            : null;
        });
      }

      function parsePositiveMetaNumber(metaRaw: string | null): number | null {
        if (metaRaw === null || metaRaw === "") return null;
        const parsed = Number(metaRaw);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      }

      function bonusStageLevelKey(metaKey: string): string {
        return `${metaKey}:level`;
      }

      function clearBonusStageMetadata(metaKey: string): Effect.Effect<void, never> {
        return db
          .setMetadataBatch([
            { key: metaKey, value: "" },
            { key: bonusStageLevelKey(metaKey), value: "" },
          ])
          .pipe(Effect.catch(() => Effect.void));
      }

      function clearBonusStageIfStored(metaKey: string): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const raw = yield* db.getMetadata(metaKey).pipe(Effect.catch(() => Effect.succeed(null)));
          if (raw !== null && raw !== "") yield* clearBonusStageMetadata(metaKey);
        });
      }

      function updateBonusStageMetadata(
        metaKey: string,
        verdict: BonusStageVerdict,
        nowMs: number,
        stageStartedAtMs: number | null,
        supportLevel: number | null,
      ): Effect.Effect<void, never> {
        if (verdict.startNow) {
          return db
            .setMetadataBatch([
              { key: metaKey, value: String(nowMs) },
              {
                key: bonusStageLevelKey(metaKey),
                value: supportLevel === null ? "" : String(supportLevel),
              },
            ])
            .pipe(Effect.catch(() => Effect.void));
        }
        if (verdict.clearStage && stageStartedAtMs !== null) {
          return clearBonusStageMetadata(metaKey);
        }
        return Effect.void;
      }

      function computeBonusStageVerdictForPosition(
        pos: PositionRecord,
        support: BonusStageSupportContext["support"],
        stageStartedAtMs: number | null,
        stageSupportLevel: number | null,
        nowMs: number,
      ): BonusStageVerdict {
        return evaluateBonusStage({
          enabled: true,
          entryDistribution: pos.entryDistribution,
          positionMode: stringOrNull(pos.positionMode),
          launchRunner: booleanOrNull(pos.launchRunner),
          activeBinId: pool.activeBinId,
          lowerBinId: pos.lowerBinId,
          upperBinId: pos.upperBinId,
          currentPrice: pool.currentPrice,
          outOfRangeSinceMs: pos.outOfRangeSince,
          stageStartedAtMs,
          stageSupportLevel,
          nowMs,
          maxHoldMs: numberOrDefault(config.bonusStageMaxHoldMs, 4 * 60 * 60 * 1000),
          invalidationStopPct: numberOrDefault(config.bonusStageInvalidationStopPct, 0.08),
          support,
        });
      }

      function resolveBonusStageForPosition(
        pos: PositionRecord,
      ): Effect.Effect<BonusStageVerdict | null, never> {
        if (config.bonusStageEnabled !== true) return Effect.succeed(null);
        if (pos.entryDistribution !== "bidask") return Effect.succeed(null);
        if (pos.positionMode === "launch" || pos.launchRunner === true) {
          return Effect.succeed(null);
        }
        const metaKey = `bonus_stage:${pos.positionId}`;
        return Effect.gen(function* () {
          if (!(pool.activeBinId < pos.lowerBinId)) {
            yield* clearBonusStageIfStored(metaKey);
            return null;
          }
          const metaRaw = yield* db
            .getMetadata(metaKey)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const levelRaw = yield* db
            .getMetadata(bonusStageLevelKey(metaKey))
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const stageStartedAtMs = parsePositiveMetaNumber(metaRaw);
          const stageSupportLevel = parsePositiveMetaNumber(levelRaw);
          const { support } = yield* loadBonusStageSupport();
          const nowMs = Date.now();
          const verdict = computeBonusStageVerdictForPosition(
            pos,
            support,
            stageStartedAtMs,
            stageSupportLevel,
            nowMs,
          );
          yield* updateBonusStageMetadata(
            metaKey,
            verdict,
            nowMs,
            stageStartedAtMs,
            support.supportLevel,
          );
          return verdict;
        });
      }

      // Value estimation per position (feeds the trailing stop and the
      // REBALANCE gas gate); OOR counters above are persisted by the same save.
      //
      // PRIMARY mark: the real on-chain position value (adapter reads the
      // position's actual X/Y bin holdings and prices them — captures genuine
      // IL). FALLBACK: the HODL-anchored mark (price revaluation of the
      // recorded entry legs) or, when entry legs are unknown, the cost basis.
      // The old bin-drift heuristic is gone: it fabricated 10-40% drawdowns
      // from sub-1% price moves, so the trailing stop fired every cycle and
      // churned positions open/closed with ~zero realized P&L (live
      // deployments saw 340+ positions in 2.5 weeks and −$218 of churn).
      // getPositionValueUsd is optional in the service contract (test mocks)
      // and never fails — null falls through to the price-anchored mark.
      for (const pos of poolPositions) {
        yield* refreshPositionValue(pos, pool);
      }
      // Derive this cycle's stale set from the tracker (live mode only —
      // paper marks are local, so the guard is a no-op in paper trading).
      stalePositionReads.prune(new Set(trackedPositions.keys()));
      if (!config.paperTrading) {
        for (const pos of poolPositions) {
          const staleStatus = stalePositionReads.status(
            pos.positionId,
            Date.now(),
            staleReadThresholds,
          );
          if (!staleStatus.stale) continue;
          stalePositionIds.add(pos.positionId);
          staleSinceMsByPosition.set(pos.positionId, staleStatus.sinceLastSuccessMs);
          if (staleStatus.forcedExit) staleForcedExitIds.add(pos.positionId);
        }
      }
      // Hot-window exits must see the range/value state refreshed above. The
      // earlier gate pass only admits the lane; evaluating it before refresh
      // let a newly out-of-range position wait one extra cycle.
      const hotLane = yield* runHotWindowLane(
        poolAddress,
        pool,
        datapiStats,
        safetyRejected,
        datapiStatsObservedAtMs,
      );

      // ── Phase 1: EXIT evaluation per position ───────────────────────────
      // Pool-level degradation (TVL drop, fake volume, low fee/IL) exits
      // every position on the pool; the trailing stop is per position.
      const rawDecisions: AgentDecision[] = [...(hotLane ?? [])];
      let poolExitFired = rawDecisions.some((decision) => decision.action === "EXIT");

      yield* alertW15Signals();

      // Launch peak-fee pruning (Launch Mode v2): drop entries whose position
      // closed or left the launch lane (EXIT execution deletes the row from
      // trackedPositions in the decision tail). In-memory only — the time-box
      // exit backstops a restart.
      pruneLaunchPeakFees();

      yield* runPhase1ExitEvaluation();

      // SystemOne shadow consult AFTER capital-protecting EXITs: poolExitFired is
      // now assigned, and advisory latency never delays an EXIT or W15
      // alert. ENTER-candidate pools only. Judgments feed the paper-only
      // stress soft gate at the normal ENTER slot below (fresh re-consult
      // there when the shadow verdict came from cache — the validated gate
      // keeps today's inputs).
      const systemOneConsult = yield* runSystemOneShadowLog();
      const systemOneJudgments = systemOneConsult.judgments;

      function resolveExitFeeDensity(
        exitPool: PoolState,
        targetPoolAddress: string,
      ): number | null {
        if (targetPoolAddress !== poolAddress) return null;
        return resolveFeeDensityPerDay(exitPool.statsSource, exitPool.tvlUsd, exitPool.fees24hUsd);
      }

      function existingOorExitCount(
        cooldown: { readonly consecutiveOorExits?: number | null } | null,
      ): number {
        return cooldown?.consecutiveOorExits ?? 0;
      }

      function maybeArmTpRearm(
        exitDecision: AgentDecision,
        targetPoolAddress: string,
      ): Effect.Effect<boolean, never> {
        if (config.tpRearmEnabled !== true) return Effect.succeed(false);
        if (exitReasonTag(exitDecision.reasoning) !== "tp-target") return Effect.succeed(false);
        return Effect.gen(function* () {
          yield* db
            .setMetadata(`tp_rearm:${targetPoolAddress}`, String(Date.now()))
            .pipe(Effect.catch(() => Effect.void));
          console.info(
            `[tp-rearm] Pool ${targetPoolAddress} TP exit — cooldown skipped, below-market re-arm armed (${numberOrDefault(config.tpRearmWindowMs, 3_600_000)}ms)`,
          );
          return true;
        });
      }

      const resolveExitCooldown = (
        exitDecision: AgentDecision,
        position: PositionRecord | undefined,
      ): Effect.Effect<
        {
          poolAddress: string;
          cooldownUntil: number;
          reason: string;
          consecutiveOorExits: number;
        } | null,
        Error
      > =>
        Effect.gen(function* () {
          if (exitDecision.action !== "EXIT" || position === undefined) return null;
          const targetPoolAddress = exitDecision.poolAddress;

          // TP re-arm ("repo bawah"): a take-profit exit stamps a short-lived
          // re-arm window instead of arming the pool cooldown; the next normal
          // ENTER on this pool becomes a below-market single-sided quote bid.
          if (yield* maybeArmTpRearm(exitDecision, targetPoolAddress)) return null;

          const existingCooldown = yield* db
            .getPoolCooldown(targetPoolAddress)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const existingOorCount = existingOorExitCount(existingCooldown);
          const cooldownTrigger = classifyExitCooldownTrigger(
            exitDecision.reasoning,
            position,
            config.oorGracePeriodCycles,
          );

          if (cooldownTrigger === "oor") {
            const newOorCount = nextOorExitCount("oor", existingOorCount);
            const cooldownDuration = computeCooldownForExit({
              trigger: "oor",
              consecutiveOorExits: existingOorCount,
              config,
              feeDensityPerDay: null,
            });
            const cooldownUntil = Date.now() + cooldownDuration;
            const hours = (cooldownDuration / 3_600_000).toFixed(1);
            console.info(
              `[cooldown] Pool ${targetPoolAddress} on cooldown for ${hours}h — OOR exit #${newOorCount}`,
            );
            return {
              poolAddress: targetPoolAddress,
              cooldownUntil,
              reason: `OOR exit (#${newOorCount})`,
              consecutiveOorExits: newOorCount,
            };
          } else if (cooldownTrigger === "low-yield") {
            // Fee density is trusted ONLY from the Data API (the only source
            // of measured per-pool fees — same precedent as the paper fee
            // accrual gate above). Gecko fees are a binStep base-rate MODEL
            // on real volume and heuristic fees are fabricated, so by repo
            // convention modeled/fabricated numbers get no gate vote: only
            // datapi feeds the density scaling, everything else passes null
            // and keeps the static legacy duration. Deliberately NOT
            // isMeasuredStatsSource(), which would admit gecko.
            const feeDensityPerDay = resolveExitFeeDensity(pool, targetPoolAddress);
            const cooldownDuration = computeCooldownForExit({
              trigger: "low-yield",
              consecutiveOorExits: existingOorCount,
              config,
              feeDensityPerDay,
            });
            const cooldownUntil = Date.now() + cooldownDuration;
            const hours = (cooldownDuration / 3_600_000).toFixed(1);
            console.info(
              `[cooldown] Pool ${targetPoolAddress} on cooldown for ${hours}h — low yield exit`,
            );
            return {
              poolAddress: targetPoolAddress,
              cooldownUntil,
              reason: `Low yield exit`,
              // Preserve the OOR escalation count (see nextOorExitCount).
              consecutiveOorExits: nextOorExitCount("low-yield", existingOorCount),
            };
          }

          // Same-pool re-entry churn throttle (MIN_REENTRY_COOLDOWN_MS): arm a
          // cooldown on EVERY exit, not just OOR/low-yield (which returned
          // above, possibly longer). All other exit types — trailing-stop,
          // rotation, take-profit, yield-regression, W15, fallen-angel —
          // armed NOTHING before, so a hot pool could exit and re-admit the
          // same pool minutes later. Live forensics (2026-08): 5rCf1 re-entered
          // the same pool every ~10 min — 221 round-trips / 2 days, −$163 of
          // pure swap/spread cost drag at ~50% win rate. A 2h throttle blocks
          // ~90% of that churn class. 0 disables.
          const minReentryMs = config.minReentryCooldownMs ?? 0;
          if (minReentryMs > 0) {
            const cooldownUntil = Date.now() + minReentryMs;
            const hours = (minReentryMs / 3_600_000).toFixed(1);
            console.info(
              `[cooldown] Pool ${targetPoolAddress} on cooldown for ${hours}h — re-entry buffer after exit`,
            );
            return {
              poolAddress: targetPoolAddress,
              cooldownUntil,
              reason: "Re-entry cooldown after exit (churn throttle)",
              consecutiveOorExits: existingOorCount,
            };
          }
          return null;
        });

      // Paper entries spend the same liquid cash that backs portfolio equity;
      // otherwise the original seed can size new entries after it has already
      // been deployed. Live entries keep the reconciled chain balance.
      const walletBalanceUsd = config.paperTrading
        ? Math.max(paperCashUsd, 0)
        : lastWalletBalanceUsd;

      // Paper portfolio value = cash ledger + open marks. Live portfolio
      // value = reconciled wallet + open marks.
      const openPositions = Array.from(trackedPositions.values()).map(toRiskPosition);
      const portfolioValueUsd = resolveRedeployPortfolioValueUsd(
        config.paperTrading,
        adapter.hasWallet(),
        paperCashUsd,
        walletBalanceUsd,
        openPositions,
      );
      const dayStart = new Date(Date.now()).setUTCHours(0, 0, 0, 0);
      const dayKey = new Date(dayStart).toISOString().slice(0, 10);
      // AX-PERF: SQL SUM over today's closes instead of materializing the
      // whole closed ledger to sum one day.
      const realizedTodayUsd = yield* db
        .getDailyRealizedPnlSum(dayStart)
        .pipe(Effect.catch(() => Effect.succeed(0)));
      const drawdownOutcome = yield* evaluateDailyDrawdown();
      dailyDrawdownPct = drawdownOutcome.dailyDrawdownPct;
      const recentPnlUsd = openPositions.reduce((sum, pos) => sum + pos.unrealizedPnlUsd, 0);

      /** Cost-aware runner net-bleed signal. */
      interface RunnerNetBleed {
        readonly bleed: boolean;
        readonly reason: string;
      }

      function evaluateRunnerNetBleed(
        pos: PositionRecord,
        positionHalfWidth: number,
      ): RunnerNetBleed {
        // Cost-aware runner guard ("no bleeds at all"): the launch lifecycle owns
        // a runner's timebox / volume-decay / drawdown exits, but NONE of those
        // name the churn cost of a volatile pool — a runner can sit in-range,
        // accrue fees, and still net-negative once OOR-exit swap cost + realized
        // IL are charged. When a launched runner no longer clears its
        // net-daily-yield floor after churn/IL/swap costs, exit it rather than
        // keep bleeding. Measured fees only; unmeasured size fails closed.
        if (
          !isNetBleedCandidate(
            pos.launchRunner,
            pos.positionMode,
            config.marketScanRunnerEnabled,
            hasMeasuredFees(metrics),
            pos.currentValueUsd,
            pos.depositedUsd,
          )
        ) {
          return { bleed: false, reason: "" };
        }
        {
          const sizeUsd = resolveRunnerSizeUsd(pos.currentValueUsd, pos.depositedUsd);
          const posHalfWidth = resolveRunnerHalfWidth(positionHalfWidth, rangeHalfWidth);
          const floorPct = config.runnerNetFloorPct ?? 1;
          const stableDailyFees =
            resolveEnterDailyFeesUsd(datapiStats, pool.tvlUsd, pool.statsSource, pool.fees24hUsd) ??
            pool.fees24hUsd;
          const realizedTimeInRange = resolvePositionRealizedTimeInRangePct(pos.positionId);
          const timeInRangePct =
            realizedTimeInRange ?? resolveEmpiricalTimeInRangePct(recentBins, posHalfWidth);
          const netPct = computePositionNetDailyPct(
            stableDailyFees,
            pool.tvlUsd,
            sizeUsd,
            posHalfWidth,
            pool.binStep,
            volatilityStddev,
            config.runnerSwapCostPct,
            config.feeCaptureHarvestCostUsd,
            config.feeCaptureConversionCostPct,
            config.scanIntervalMs,
            timeInRangePct,
          );
          if (netPct < floorPct) {
            return {
              bleed: true,
              reason: `[net-bleed] runner net ${netPct.toFixed(2)}%/day < floor ${floorPct}%/day after churn/IL/swap/conversion cost — exiting to stop the bleed`,
            };
          }
        }
        return { bleed: false, reason: "" };
      }

      /** Net-bleed + volatility EXIT gates for Phase 2 (runners exempt from vol). */
      function volatilitySignalVerified(pos: PositionRecord): boolean {
        if (isStaleRead(pos)) return false;
        const now = Date.now();
        const maxAgeMs = Math.max(5 * 60_000, (config.scanIntervalMs ?? 600_000) * 2);
        if (Number.isFinite(pool.timestamp) && Math.abs(now - pool.timestamp) > maxAgeMs) {
          return false;
        }
        if (cycleBinArray.reservesKnown === false || cycleBinArray.bins.length === 0) return false;
        const lastPushAt = binHistoryLastPushAt.get(poolAddress);
        if (lastPushAt === undefined || Math.abs(now - lastPushAt) > maxAgeMs) return false;
        return true;
      }

      function volatilityExitEligible(
        isRunnerPosition: boolean,
        highVol: boolean,
        driftPct: number,
        timeSinceRebal: number,
        oorGraceExpired: boolean,
      ): boolean {
        if (isRunnerPosition || !highVol || !(driftPct > 0.6)) return false;
        return timeSinceRebal >= config.minRebalanceIntervalMs || oorGraceExpired;
      }

      function volatilityExitDecision(
        pos: PositionRecord,
        isRunnerPosition: boolean,
        highVol: boolean,
        driftPct: number,
        timeSinceRebal: number,
        oorGraceExpired: boolean,
      ): Effect.Effect<AgentDecision | null, never> {
        if (
          !volatilityExitEligible(
            isRunnerPosition,
            highVol,
            driftPct,
            timeSinceRebal,
            oorGraceExpired,
          )
        ) {
          return Effect.succeed(null);
        }
        return Effect.gen(function* () {
          if (!volatilitySignalVerified(pos)) {
            logger.warn(
              "Volatility exit suppressed — pool-state/bin reads unverified (stale or blind); other EXIT gates remain active",
              {
                pool: poolAddress,
                position: pos.positionId,
                stalePositionRead: isStaleRead(pos),
                binReservesKnown: cycleBinArray.reservesKnown !== false,
                binCount: cycleBinArray.bins.length,
                poolStateAgeMs: Number.isFinite(pool.timestamp)
                  ? Date.now() - pool.timestamp
                  : null,
              },
            );
            return null;
          }
          console.info(
            `[vol-gate] EXITING ${poolAddress} (${pos.positionId}) — high volatility (stddev=${volatilityStddev.toFixed(2)}, threshold=${config.volatilityExitStddev}). Drift=${(driftPct * 100).toFixed(0)}%`,
          );
          if (!poolExitFired) {
            yield* memory
              .upsert({
                category: "warning",
                content: `Volatility-gate EXIT for ${poolAddress}: stddev=${volatilityStddev.toFixed(2)} over ${volatilityBins.length} snapshots`,
                poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
          }
          return {
            action: "EXIT",
            poolAddress,
            positionId: pos.positionId,
            confidence: 0.8,
            reasoning: taggedExitReason(
              "volatility",
              `High volatility (σ=${volatilityStddev.toFixed(2)}) + ${(driftPct * 100).toFixed(0)}% drift — exit to wallet rather than rebalancing into new range`,
            ),
          } as const;
        });
      }

      function decidePhase2Exit(
        pos: PositionRecord,
        isRunnerPosition: boolean,
        highVol: boolean,
        driftPct: number,
        timeSinceRebal: number,
        oorGraceExpired: boolean,
        runnerNetBleed: boolean,
        runnerNetBleedReason: string,
      ): Effect.Effect<AgentDecision | null, Error> {
        return Effect.gen(function* () {
          if (runnerNetBleed) {
            console.info(
              `[net-bleed] EXITING ${poolAddress} (${pos.positionId}) — ${runnerNetBleedReason}`,
            );
            if (!poolExitFired) {
              yield* memory
                .upsert({
                  category: "warning",
                  content: `Cost-aware runner exit for ${poolAddress}: ${runnerNetBleedReason}`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
            }
            return {
              action: "EXIT",
              poolAddress,
              positionId: pos.positionId,
              confidence: 1,
              reasoning: runnerNetBleedReason,
            } as const;
          }
          return yield* volatilityExitDecision(
            pos,
            isRunnerPosition,
            highVol,
            driftPct,
            timeSinceRebal,
            oorGraceExpired,
          );
        });
      }

      /** REBALANCE evaluation for Phase 2 (simulation-first, gas + recovery gates). */
      function runPhase2Rebalance(
        pos: PositionRecord,
        driftPct: number,
        positionCenter: number,
      ): Effect.Effect<AgentDecision | null, never> {
        return Effect.gen(function* () {
          // Wave 9: adaptive mode replaces the binary high-vol widening with
          // the continuous σ-scaled width; disabled keeps the legacy behavior.
          function recommendRebalanceRange() {
            if (config.volatilityAdaptiveRanges) {
              return strategy.recommendBinRange(pool.activeBinId, pool.binStep, rangeHalfWidth);
            }
            if (!highVol) {
              return strategy.recommendBinRange(pool.activeBinId, pool.binStep, rangeHalfWidth);
            }
            return recommendBinRangeForVolatility(
              pool.activeBinId,
              pool.binStep,
              true,
              config.volatilityWideHalfWidthBins,
              config.entryRangeHalfWidthBins > 0 ? config.entryRangeHalfWidthBins : undefined,
            );
          }

          const recommended = recommendRebalanceRange();
          // Geometric total-width gate (MIN_RANGE_HALF_WIDTH_PCT): refuse a
          // rebalance whose resolved range is truncated below the requested
          // coverage (Meteora 70-bin cap on fine-binStep pools).
          const recommendedHalfWidth = Math.max(
            0,
            (recommended.upperBinId - recommended.lowerBinId) / 2,
          );
          const widthGate = rangeWidthGateCheck({
            binStep: pool.binStep,
            halfWidthBins: recommendedHalfWidth,
            minRangeHalfWidthPct: config.minRangeHalfWidthPct,
          });
          if (!widthGate.ok) {
            const reason =
              widthGate.reason ??
              `[range-width] resolved half-width ${recommendedHalfWidth} bins below MIN_RANGE_HALF_WIDTH_PCT ${config.minRangeHalfWidthPct}% — REBALANCE skipped`;
            console.info(`[range-width] Holding ${poolAddress} — ${reason}`);
            yield* audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId,
                poolAddress,
                action: "HOLD",
                confidence: 0,
                reasoning: reason,
                metrics,
                riskResult: { approved: false, reason },
                executed: false,
                paperTrading: config.paperTrading,
                positionId: pos.positionId,
              })
              .pipe(Effect.catch(() => Effect.void));
            return null;
          }
          // Directional policy: an up-only lane never chases a falling price
          // into a fresh range (that crystallizes IL into the bleed); the
          // recovery/EXIT gates own the downside path instead.
          const recommendedCenter = (recommended.lowerBinId + recommended.upperBinId) / 2;
          if (
            !rebalanceDirectionOk(
              config.rebalanceDirection ?? "both",
              recommendedCenter - positionCenter,
            )
          ) {
            console.info(
              `[rebalance-direction] Holding ${poolAddress} — direction ${config.rebalanceDirection ?? "both"} refuses move to center ${recommendedCenter} from ${positionCenter}`,
            );
            return null;
          }
          // Simulation-first: live mode runs the SDK's atomic-rebalance
          // simulation against the real position; on any simulation/transport
          // failure the gate fails closed (no rebalance this cycle).
          function simulateRebalanceOutcome(recommended: {
            readonly lowerBinId: number;
            readonly upperBinId: number;
          }) {
            if (config.paperTrading) {
              return Effect.succeed(
                estimatePaperRebalanceBenefit({
                  // Modeled/fabricated fees must never manufacture a paper
                  // rebalance benefit — unmeasured → 0 fees → benefit < 0.
                  fees24hUsd: hasMeasuredFees(metrics) ? pool.fees24hUsd : 0,
                  poolTvlUsd: pool.tvlUsd,
                  positionSizeUsd: pos.currentValueUsd,
                  activeBinId: pool.activeBinId,
                  currentLowerBinId: pos.lowerBinId,
                  currentUpperBinId: pos.upperBinId,
                  newLowerBinId: recommended.lowerBinId,
                  newUpperBinId: recommended.upperBinId,
                  binStep: pool.binStep,
                  holdingDays: Math.max(config.gasAwareMinDaysOfFeesPaidAhead, 1),
                  rebalanceCostUsd:
                    config.rebalanceGasCostSol *
                    effectiveSolPriceUsd(entrySolPriceUsd, config.solPriceUsd),
                }),
              );
            }
            if (!pos.positionPubKey) return Effect.succeed(null);
            return adapter
              .simulateRebalance(
                poolAddress,
                pos.positionPubKey,
                recommended.lowerBinId,
                recommended.upperBinId,
                preservedEntryDistribution(pos),
              )
              .pipe(
                Effect.catch((err) =>
                  Effect.sync(() => {
                    logger.warn("Rebalance simulation failed — holding position (fail-closed)", {
                      pool: poolAddress,
                      error: err instanceof Error ? err.message : String(err),
                    });
                    return null;
                  }),
                ),
              );
          }

          const sim = yield* simulateRebalanceOutcome(recommended);
          if (sim === null) {
            yield* memory
              .upsert({
                category: "warning",
                content: `Rebalance simulation unavailable for ${poolAddress} — rebalance skipped this cycle`,
                poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
            return null;
          }
          // Crystallization debit: the simulation prices fees vs gas but not
          // the reversible IL (HODL − mark) this move would lock in. The
          // recovery-force path below still bypasses the benefit gate —
          // when price will not recover, the IL is sunk either way.
          const crystallizedUsd = crystallizedIlUsd(
            computePositionHodlUsd(pos),
            pos.currentValueUsd,
          );
          const adjustedNetBenefitUsd = adjustedRebalanceBenefitUsd(
            sim.netBenefitUsd,
            crystallizedUsd,
            config.rebalanceCrystallizationFactor ?? 1,
          );
          console.info(
            `[rebalance-sim] ${poolAddress} source=${sim.source} fees=$${sim.estimatedFeesUsd.toFixed(2)} cost=$${sim.estimatedCostUsd.toFixed(2)} net=$${sim.netBenefitUsd.toFixed(2)} crystallized=$${crystallizedUsd.toFixed(2)} adjusted=$${adjustedNetBenefitUsd.toFixed(2)}`,
          );
          // F1: gas-aware gate — skip rebalance when gas cost > N days of position fees
          // Use currentValueUsd (not depositedUsd) so the share reflects the
          // position's present value. Unknown value falls back to 0 which
          // makes the gas gate reject — a conservative default.
          const positionSharePct = resolvePositionSharePct(pool.tvlUsd, pos.currentValueUsd);
          const positionDailyFeesUsd = rebalanceDailyFeesUsd({
            paperTrading: config.paperTrading,
            feesMeasured: hasMeasuredFees(metrics),
            fees24hUsd: pool.fees24hUsd,
            positionSharePct,
          });
          const gasGate = evaluateGasGate({
            rebalanceGasCostSol: config.rebalanceGasCostSol,
            solPriceUsd: effectiveSolPriceUsd(entrySolPriceUsd, config.solPriceUsd),
            positionDailyFeesUsd,
            minDaysOfFeesPaidAhead: config.gasAwareMinDaysOfFeesPaidAhead,
          });
          if (!gasGate.approved) {
            console.info(
              `[gas-gate] Holding ${poolAddress} — ${gasGate.reason} (gas=$${gasGate.gasCostUsd.toFixed(2)}, threshold=$${gasGate.feesThresholdUsd.toFixed(2)})`,
            );
            yield* memory
              .upsert({
                category: "warning",
                content: `Gas-aware rebalance gate held ${poolAddress}: ${gasGate.reason}`,
                poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId,
                poolAddress,
                action: "HOLD",
                confidence: 0,
                reasoning: `[gas-gate] ${gasGate.reason}`,
                metrics,
                riskResult: { approved: false, reason: `[gas-gate] ${gasGate.reason}` },
                executed: false,
                paperTrading: config.paperTrading,
                positionId: pos.positionId,
              })
              .pipe(Effect.catch(() => Effect.void));
            return null;
          }
          // F4: OOR recovery probability — if the recent bin path is
          // mean-reverting enough to plausibly recover, hold rather than
          // rebalance. Otherwise rebalance as usual.
          const recoveryProb = estimateRecoveryProbability(
            recoveryBins,
            Math.abs(pool.activeBinId - positionCenter),
          );
          const holdForRecovery = shouldHoldForRecovery(
            recoveryProb,
            config.oorRecoveryHoldThreshold,
          );
          if (holdForRecovery) {
            console.info(
              `[recovery-gate] Holding ${poolAddress} — recovery prob ${recoveryProb.toFixed(2)} >= ${config.oorRecoveryHoldThreshold}`,
            );
            yield* memory
              .upsert({
                category: "pattern",
                content: `OOR recovery prediction held ${poolAddress}: probability ${recoveryProb.toFixed(2)}`,
                poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId,
                poolAddress,
                action: "HOLD",
                confidence: recoveryProb,
                reasoning: `[recovery-gate] probability ${recoveryProb.toFixed(2)} >= ${config.oorRecoveryHoldThreshold} — expecting mean-reversion`,
                metrics,
                riskResult: {
                  approved: false,
                  reason: `[recovery-gate] probability ${recoveryProb.toFixed(2)} above hold threshold`,
                },
                executed: false,
                paperTrading: config.paperTrading,
                positionId: pos.positionId,
              })
              .pipe(Effect.catch(() => Effect.void));
            return null;
          }
          function buildPhase2RebalanceDecision(
            recoveryProb: number,
            netBenefitUsd: number,
          ): AgentDecision | null {
            const effectiveMinNetBenefitUsd = effectiveMinRebalanceNetBenefitUsd({
              configuredUsd: config.minRebalanceNetBenefitUsd,
              pct: config.minRebalanceNetBenefitPct,
              ticketUsd: pos.currentValueUsd,
            });
            if (
              netBenefitUsd <= effectiveMinNetBenefitUsd &&
              recoveryProb > config.oorRecoveryForceRebalanceThreshold
            ) {
              return null;
            }
            const forceRebalance = recoveryProb <= config.oorRecoveryForceRebalanceThreshold;
            return {
              action: "REBALANCE",
              poolAddress,
              positionId: pos.positionId,
              confidence: laneConfidenceFromMetrics(metrics, 0.7, 0.1, 0.9),
              reasoning: forceRebalance
                ? `[recovery-gate] force-rebalance — probability ${recoveryProb.toFixed(2)} <= ${config.oorRecoveryForceRebalanceThreshold}. Drift ${(driftPct * 100).toFixed(0)}%`
                : `Drift ${(driftPct * 100).toFixed(0)}%. Net benefit: $${netBenefitUsd.toFixed(2)}`,
              rebalanceParams: {
                newLowerBinId: recommended.lowerBinId,
                newUpperBinId: recommended.upperBinId,
                slippageBps: 50,
              },
            } as const;
          }

          return buildPhase2RebalanceDecision(recoveryProb, adjustedNetBenefitUsd);
        });
      }

      /** HOLD — a healthy fee/IL position with no recent warnings stays put. */
      function decidePhase2Hold(
        pos: PositionRecord,
        decision: AgentDecision | null,
      ): AgentDecision | null {
        // Stale-read HOLD: the mark is blind, so the only honest decision is
        // a tagged HOLD (mark gates suppressed upstream, adds blocked).
        if (decision === null && isStaleRead(pos)) {
          return {
            action: "HOLD",
            poolAddress,
            positionId: pos.positionId,
            confidence: laneConfidenceFromMetrics(metrics, 0.5, 0.05, 0.9),
            reasoning: staleReadHoldReasoning(staleSinceMsByPosition.get(pos.positionId) ?? 0),
          };
        }
        // HOLD — a held position with a healthy fee/IL and no recent warnings
        // stays put; anything else falls through to the pool's default HOLD.
        if (!decision && feeIlRatio > thresholdsFor(pos).minFeeIlRatio && !hasRecentWarning) {
          return {
            action: "HOLD",
            poolAddress,
            positionId: pos.positionId,
            confidence: laneConfidenceFromMetrics(metrics, 0.6, 0.05, 0.9),
            reasoning: `Fee/IL ${feeIlRatio.toFixed(2)} above threshold. Holding.`,
          };
        }
        return decision;
      }

      /**
       * Runner chase-up (flag-gated, default OFF): re-anchor a PROVABLY
       * UNFILLED single-sided dip band below market once price has risen
       * `runnerChaseUpEveryBins` from the anchor bin. Interval-exempt by
       * placement (runner branch runs before the generic interval gate and
       * the generic block excludes runners anyway). Fill proof is
       * fail-closed: paper requires zero booked fees/rewards; live requires
       * zero claimable fees in the SDK simulation AND Y-only (quote) holdings
       * on-chain — any unknown fails closed. The fee-accrual gates (gas /
       * recovery / net-benefit) are deliberately NOT applied: an unfilled
       * position earns no fees by definition, so those gates could never
       * pass; the simulation gate above and the downstream risk.evaluate
       * (range validation, safety pause) still run unchanged.
       */
      /**
       * Paper in-range evidence, durable across cycles: a dip band starts
       * out-of-range (above its upper bin), so the FIRST OOR stint begins at
       * entry; `trackPositionRange` resets the stint on any in-range scan.
       * A current stint that began within ~2 scan intervals of entry proves
       * the position was never observed in-range (never filled in paper's
       * cycle-sampled model) — unlike zero booked fees, which an unmeasured
       * (non-datapi) source also produces for a filled position. The
       * converse is NOT proof of a fill: a delayed first scan (>2 intervals
       * after entry, e.g. engine downtime) also returns false here, which
       * merely fails chase closed. Relist fill evidence is positive-only
       * (see `paperInRangeObservedFromSnapshots`).
       */
      function paperNeverInRangeSinceEntry(pos: PositionRecord): boolean {
        if (pos.outOfRangeSince === null) return false;
        const sinceEntryMs = pos.outOfRangeSince - pos.timestamp;
        const windowMs = 2 * Math.max(1, config.scanIntervalMs);
        return sinceEntryMs >= 0 && sinceEntryMs <= windowMs;
      }

      /**
       * POSITIVE paper in-range evidence for the relist fork: a pool snapshot
       * since entry with the active bin inside the position's range. The
       * negation of `paperNeverInRangeSinceEntry` is NOT proof of a fill —
       * a delayed first scan (engine down / pool unscanned for >2 intervals
       * after entry) also yields false there. Snapshots are only captured
       * when the pool is scanned, so no in-range snapshot ⇒ no positive
       * evidence ⇒ relist stays unproven (fees>0 remains the other proof).
       * Range changed since entry (`lastRebalanceAt > 0`) makes current
       * bounds vs old snapshots unsound → no evidence.
       */
      function paperInRangeObservedFromSnapshots(
        pos: PositionRecord,
      ): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          if (pos.lastRebalanceAt > 0) return false;
          // AX-PERF: SQL EXISTS over the position's lifetime instead of
          // loading every snapshot since entry to run `.some` over them.
          return yield* db
            .existsSnapshotInBinRange(
              poolAddress,
              pos.timestamp,
              Date.now(),
              pos.lowerBinId,
              pos.upperBinId,
            )
            .pipe(Effect.catch(() => Effect.succeed(false)));
        });
      }

      /**
       * Paper fill evidence for the SOL deep-bid research lane. The band is
       * opened wholly below market, so any later active bin at/below the upper
       * edge (including a gap-down below the lower edge), positive accrued
       * fees, or an in-range snapshot since the current anchor proves a fill.
       * A fill observed at any scan is persisted as an anchor-scoped metadata
       * marker so a gap-down that recovers above the band before the next
       * in-range snapshot stays filled; authorized paper re-anchors clear the
       * marker (and the stored anchor identity also rejects stale values).
       * Snapshot queries start after the latest re-anchor so old-range prints
       * can never be mistaken for a fill of the moved band.
       */
      function paperSolBidFilled(pos: PositionRecord): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          const markerKey = solBidFillMetadataKey(pos.positionId);
          const storedMarker = yield* db
            .getMetadata(markerKey)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (solBidFillMarkerMatches(storedMarker, pos)) return true;
          const anchorStart = Math.max(
            pos.timestamp,
            pos.lastRebalanceAt > 0 ? pos.lastRebalanceAt + 1 : 0,
          );
          const inRangeObserved =
            anchorStart > Date.now()
              ? false
              : yield* db
                  .existsSnapshotInBinRange(
                    poolAddress,
                    anchorStart,
                    Date.now(),
                    pos.lowerBinId,
                    pos.upperBinId,
                  )
                  .pipe(Effect.catch(() => Effect.succeed(false)));
          const observed = solBidObservationIsFilled({
            activeBinId: pool.activeBinId,
            upperBinId: pos.upperBinId,
            cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
            inRangeObservedSinceAnchor: inRangeObserved,
          });
          if (observed) {
            yield* persistMetadataIfSupported(db, markerKey, solBidFillAnchorKey(pos));
          }
          return observed;
        });
      }

      /**
       * Live fill proof for chase-up: the SDK simulation FIRST (it refetches
       * states and reads the position fresh; raw claimable-fee atomics come
       * from that same snapshot — the USD estimate is 0 for unpriceable
       * legs), THEN a fresh uncached holdings read. Any missing
       * method/read/simulation, timeout, or positive claimable fee fails
       * closed. Paper needs no on-chain proof beyond the record predicate
       * (no on-chain account exists).
       */
      function proveLiveUnfilledForChase(
        pos: PositionRecord,
        planned: ChaseUpPlan,
      ): Effect.Effect<
        {
          readonly ok: boolean;
          readonly amountXAtomic: bigint | null;
          readonly amountYAtomic: bigint | null;
        },
        never
      > {
        if (config.paperTrading) {
          return Effect.succeed({ ok: true, amountXAtomic: null, amountYAtomic: null });
        }
        return Effect.gen(function* () {
          if (!pos.positionPubKey || adapter.getPositionTokenAmounts === undefined) {
            return { ok: false, amountXAtomic: null, amountYAtomic: null };
          }
          const sim = yield* adapter
            .simulateRebalance(
              poolAddress,
              pos.positionPubKey,
              planned.newLowerBinId,
              planned.newUpperBinId,
            )
            .pipe(
              Effect.catch(() => Effect.succeed(null)),
              Effect.timeoutOrElse({
                duration: "15 seconds",
                orElse: () => Effect.succeed(null),
              }),
            );
          if (sim === null) return { ok: false, amountXAtomic: null, amountYAtomic: null };
          const feesZero =
            sim.claimableFeeXAtomic !== undefined && sim.claimableFeeYAtomic !== undefined
              ? sim.claimableFeeXAtomic === 0n && sim.claimableFeeYAtomic === 0n
              : sim.estimatedFeesUsd === 0;
          if (!feesZero) return { ok: false, amountXAtomic: null, amountYAtomic: null };
          const amounts = yield* adapter
            .getPositionTokenAmounts(poolAddress, pos.positionPubKey)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (amounts === null) return { ok: false, amountXAtomic: null, amountYAtomic: null };
          return {
            ok: true,
            amountXAtomic: amounts.amountXAtomic,
            amountYAtomic: amounts.amountYAtomic,
          };
        });
      }

      /** Chase eligibility: flag on, launch runner, and (paper) never a
       *  live-tracked row — paper repositioning must not reshape one. */
      function chaseRunnerEligible(pos: PositionRecord): boolean {
        return (
          config.runnerChaseUpEnabled === true &&
          pos.launchRunner === true &&
          pos.positionMode === "launch" &&
          !(config.paperTrading && pos.positionPubKey !== null)
        );
      }

      function researchChaseBlockedByFill(pos: PositionRecord): Effect.Effect<boolean, never> {
        // A gap-down fill that recovered above the band proves filled via the
        // persisted marker; never re-anchor/chase a filled research bid.
        return solBidResearch ? paperSolBidFilled(pos) : Effect.succeed(false);
      }

      function maybeChaseUpRunner(pos: PositionRecord): Effect.Effect<AgentDecision | null, never> {
        return Effect.gen(function* () {
          if (!chaseRunnerEligible(pos)) return null;
          if (yield* researchChaseBlockedByFill(pos)) return null;
          const band = resolveRunnerBandGeometry(config, pool.binStep);
          if (!band.ok) return null;
          const planned = planRunnerChaseUp({
            anchorBinId: pos.valuationAnchorBinId ?? pos.activeBinId,
            activeBinId: pool.activeBinId,
            everyBins: config.runnerChaseUpEveryBins ?? RUNNER_CHASE_UP_EVERY_BINS,
            dipOffsetBins: band.dipOffsetBins,
            halfWidthBins: band.halfWidthBins,
          });
          if (planned === null) return null;
          const proof = yield* proveLiveUnfilledForChase(pos, planned);
          const unfilled = isProvablyUnfilledSingleSidedY({
            entryAmountXUsd: pos.entryAmountXUsd,
            entryAmountYUsd: pos.entryAmountYUsd,
            cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
            cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
            activeBinId: pool.activeBinId,
            upperBinId: pos.upperBinId,
            paperTrading: config.paperTrading,
            paperNeverInRange: paperNeverInRangeSinceEntry(pos),
            liveAmountXAtomic: proof.amountXAtomic,
            liveAmountYAtomic: proof.amountYAtomic,
          });
          if (!proof.ok || !unfilled) return null;
          return {
            action: "REBALANCE",
            poolAddress,
            positionId: pos.positionId,
            confidence: 0.9,
            reasoning: `[runner-chase-up] unfilled single-sided dip band re-anchored below market after +${planned.driftBins}-bin up-drift (interval-exempt)`,
            rebalanceParams: {
              newLowerBinId: planned.newLowerBinId,
              newUpperBinId: planned.newUpperBinId,
              slippageBps: config.maxSwapSlippageBps ?? 50,
              allowOutsideActiveBin: true,
            },
          } as const;
        });
      }

      /**
       * Runner relist-above (flag-gated, default OFF). A FILLED below-market
       * dip position (funded single-sided in quote Y) whose price bounced back
       * above the range holds the acquired base token X; it relists that
       * token above market as a REBALANCE of the tracked row. Dump verdicts
       * fall through: the launch/generic exits own the dump.
       */
      function runnerRelistEligible(pos: PositionRecord): boolean {
        return (
          config.runnerRelistAboveEnabled === true &&
          pos.launchRunner === true &&
          pos.positionMode === "launch" &&
          // Paper repositioning must never reshape a live-tracked row.
          !(config.paperTrading && pos.positionPubKey !== null)
        );
      }

      function maybeRelistRunner(pos: PositionRecord): Effect.Effect<AgentDecision | null, never> {
        return Effect.gen(function* () {
          if (!runnerRelistEligible(pos)) return null;
          const relistBand = resolveRunnerBandGeometry(config, pool.binStep);
          if (!relistBand.ok) return null;
          const paperInRangeObserved = yield* paperInRangeObservedFromSnapshots(pos);
          const plan = planRunnerRelistForFacts({
            entryAmountXUsd: pos.entryAmountXUsd,
            entryAmountYUsd: pos.entryAmountYUsd,
            cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
            activeBinId: pool.activeBinId,
            lowerBinId: pos.lowerBinId,
            upperBinId: pos.upperBinId,
            paperTrading: config.paperTrading,
            tokenXMint: pool.tokenX,
            tokenYMint: pool.tokenY,
            solMint: SOL_MINT,
            stableMints: config.stablecoinMints ?? new Set<string>(),
            halfWidthBins: relistBand.halfWidthBins,
            paperInRangeObserved,
          });
          if (plan.kind === "blocked-live") {
            logger.info(
              "[runner-relist] live relist blocked — acquired leg cannot be force-deposited",
              { pool: poolAddress, position: pos.positionId, leg: plan.acquiredLeg },
            );
            return null;
          }
          if (plan.kind !== "relist") return null;
          return {
            action: "REBALANCE",
            poolAddress,
            positionId: pos.positionId,
            confidence: 0.9,
            reasoning: `[runner-relist] filled dip position relisted above market`,
            rebalanceParams: {
              newLowerBinId: plan.range.newLowerBinId,
              newUpperBinId: plan.range.newUpperBinId,
              slippageBps: config.maxSwapSlippageBps ?? 50,
              allowOutsideActiveBin: true,
            },
          } as const;
        });
      }

      /**
       * Redistribution (HawkFi Reshape-Liquidity kernel): redistribute inside the SAME
       * bounds when the active bin has drifted `redistributionTriggerBins` from the
       * anchor recorded at the last range-establishing event. The range never
       * moves — unlike a Phase-2 rebalance this does not chase price with the
       * bounds, so it cannot crystallize IL the way HFL-style range-chasing
       * does. Near an edge (within the flip buffer) the distribution flips to
       * bidask (swing shape); otherwise the preserved entry shape is kept.
       * Deliberately bypasses the fee/benefit gates like runner chase-up:
       * an in-range reshape's value is distribution, not fee harvest — the
       * downstream risk.evaluate chain still runs unchanged. OFF unless
       * REDISTRIBUTION_TRIGGER_BINS > 0. Runner positions excluded (their lanes own
       * repositioning).
       */
      function maybeRedistributePosition(
        pos: PositionRecord,
        isRunnerPosition: boolean,
        timeSinceRebal: number,
      ): AgentDecision | null {
        if (isRunnerPosition) return null;
        const triggerBins = config.redistributionTriggerBins ?? 0;
        const plan = planRedistribution({
          activeBinId: pool.activeBinId,
          anchorBinId: redistributionAnchorBinId(pos),
          lowerBinId: pos.lowerBinId,
          upperBinId: pos.upperBinId,
          triggerBins,
          intervalSatisfied: timeSinceRebal >= (config.redistributionMinIntervalMs ?? 3_600_000),
          flipBufferBins: config.redistributionFlipBufferBins ?? 0,
        });
        if (plan === null) return null;
        return {
          action: "REBALANCE",
          poolAddress,
          positionId: pos.positionId,
          confidence: 0.9,
          reasoning: `[redistribution] active bin drifted ${plan.driftBins} bins from anchor (trigger ${triggerBins}) — redistributing inside existing range${plan.flipped ? " (edge flip to bidask)" : ""}`,
          rebalanceParams: {
            newLowerBinId: pos.lowerBinId,
            newUpperBinId: pos.upperBinId,
            slippageBps: config.maxSwapSlippageBps ?? 50,
            strategySpec: plan.distribution ?? preservedEntryDistribution(pos),
          },
        } as const;
      }

      /** Generic Phase-2 rebalance gate (runner positions excluded — their
       *  chase/relist/scale-in lanes own them). */
      function phase2RebalanceDue(args: {
        readonly isRunnerPosition: boolean;
        readonly driftPct: number;
        readonly oorGraceExpired: boolean;
        readonly intervalSatisfied: boolean;
        readonly floorSatisfied: boolean;
      }): boolean {
        return (
          !args.isRunnerPosition &&
          (args.driftPct > 0.6 || args.oorGraceExpired) &&
          args.intervalSatisfied &&
          args.floorSatisfied
        );
      }

      /** Chase (unfilled) then relist (filled) — mutually exclusive by proof. */
      function maybeRunnerReposition(
        pos: PositionRecord,
        isRunnerPosition: boolean,
      ): Effect.Effect<AgentDecision | null, never> {
        return Effect.gen(function* () {
          if (!isRunnerPosition) return null;
          const chased = yield* maybeChaseUpRunner(pos);
          if (chased) return chased;
          return yield* maybeRelistRunner(pos);
        });
      }

      /** Reposition is an add on a blind-marked position: blocked while stale. */
      function maybeRunnerRepositionUnlessStale(
        pos: PositionRecord,
        isRunnerPosition: boolean,
      ): Effect.Effect<AgentDecision | null, never> {
        return isStaleRead(pos)
          ? Effect.succeed(null)
          : maybeRunnerReposition(pos, isRunnerPosition);
      }

      function bidaskFlipHalfWidth(): number {
        const maxHalf = Math.max(
          1,
          Math.floor(numberOrDefault(config.maxRebalanceRangeBins, 200) / 2),
        );
        const configuredHalf = numberOrDefault(config.bidaskFlipHalfWidthBins, 0);
        if (configuredHalf > 0) return Math.min(Math.floor(configuredHalf), maxHalf);
        return Math.min(Math.floor(rangeHalfWidth), maxHalf);
      }

      function buildBidaskFlipFacts(
        pos: PositionRecord,
        bonusStage: BonusStageVerdict | null,
      ): BidaskFlipFacts {
        return {
          enabled: true,
          entryDistribution: stringOrNull(pos.entryDistribution),
          positionMode: stringOrNull(pos.positionMode),
          launchRunner: booleanOrNull(pos.launchRunner),
          paperTrading: config.paperTrading,
          positionPubKey: pos.positionPubKey,
          staleRead: isStaleRead(pos),
          activeBinId: pool.activeBinId,
          lowerBinId: pos.lowerBinId,
          upperBinId: pos.upperBinId,
          timeSinceRebalanceMs: Date.now() - positionRangeChangedOrOpenedAt(pos),
          cooldownMs: numberOrDefault(config.bidaskFlipCooldownMs, 1_800_000),
          feeDensityPerDay: resolveFeeDensityPerDay(pool.statsSource, pool.tvlUsd, pool.fees24hUsd),
          minFeeDensityPerDay: numberOrDefault(config.bidaskFlipMinFeeDensity, 0),
          known24hPriceChangePct: numberOrNull(known24hPriceChangePct),
          maxDrawdown24hPct: numberOrDefault(config.bidaskFlipMaxDrawdown24hPct, 0.25),
          bonusStageActive: bonusStageIsActive(bonusStage),
          halfWidthBins: bidaskFlipHalfWidth(),
          gapBins: numberOrDefault(config.bidaskFlipGapBins, 1),
        };
      }

      function bidaskFlipDecision(
        pos: PositionRecord,
        bonusStage: BonusStageVerdict | null,
      ): AgentDecision | null {
        const decision = evaluateBidaskFlip(buildBidaskFlipFacts(pos, bonusStage));
        if (!decision.flip || decision.range === null) return null;
        return {
          action: "REBALANCE",
          poolAddress,
          positionId: pos.positionId,
          confidence: 0.9,
          reasoning: decision.reason,
          rebalanceParams: {
            newLowerBinId: decision.range.newLowerBinId,
            newUpperBinId: decision.range.newUpperBinId,
            slippageBps: numberOrDefault(config.maxSwapSlippageBps, 50),
            allowOutsideActiveBin: true,
            strategySpec: "bidask",
          },
        } as const;
      }

      /**
       * Bid-ask flip-up: an OOR-below bid-ask position holding the base token
       * is re-listed as a bid-ask ask ladder ABOVE market (a REBALANCE with
       * allowOutsideActiveBin). Runs after every EXIT gate and is suppressed
       * while the bonus stage owns the token-side hold.
       */
      function maybeBidaskFlip(
        pos: PositionRecord,
        bonusStage: BonusStageVerdict | null,
      ): Effect.Effect<AgentDecision | null, never> {
        if (config.bidaskFlipEnabled !== true) return Effect.succeed(null);
        return Effect.succeed(bidaskFlipDecision(pos, bonusStage));
      }

      function maybeRunnerRepositionOrFlip(
        pos: PositionRecord,
        isRunnerPosition: boolean,
        bonusStage: BonusStageVerdict | null,
      ): Effect.Effect<AgentDecision | null, never> {
        return Effect.gen(function* () {
          const runnerReposition = yield* maybeRunnerRepositionUnlessStale(pos, isRunnerPosition);
          if (runnerReposition) return runnerReposition;
          return yield* maybeBidaskFlip(pos, bonusStage);
        });
      }

      function bonusStageForPosition(positionId: string): BonusStageVerdict | null {
        const stage = bonusStageByPosition.get(positionId);
        return stage === undefined ? null : stage;
      }

      function bonusStageHoldDecision(
        pos: PositionRecord,
        bonusStage: BonusStageVerdict | null,
      ): AgentDecision | null {
        if (!bonusStageIsActive(bonusStage) || bonusStage === null) return null;
        return {
          action: "HOLD",
          poolAddress,
          positionId: pos.positionId,
          confidence: 0.5,
          reasoning: bonusStage.reason,
        };
      }

      function maybePhase2GenericRebalance(
        pos: PositionRecord,
        isRunnerPosition: boolean,
        timeSinceRebal: number,
        oorGraceExpired: boolean,
        driftPct: number,
        positionCenter: number,
      ): Effect.Effect<AgentDecision | null, Error> {
        return Effect.gen(function* () {
          const intervalSatisfied =
            timeSinceRebal >= config.minRebalanceIntervalMs || oorGraceExpired;
          const floorSatisfied = rebalanceFloorSatisfied(
            oorGraceExpired,
            timeSinceRebal,
            numberOrDefault(config.rebalanceGraceFloorMs, 3_600_000),
          );
          if (
            !isStaleRead(pos) &&
            phase2RebalanceDue({
              isRunnerPosition,
              driftPct,
              oorGraceExpired,
              intervalSatisfied,
              floorSatisfied,
            })
          ) {
            return yield* runPhase2Rebalance(pos, driftPct, positionCenter);
          }
          return null;
        });
      }

      /** Phase 2 decision for one position: net-bleed/vol EXITs, rebalance, HOLD. */
      function decidePhase2Position(
        pos: PositionRecord,
      ): Effect.Effect<AgentDecision | null, Error> {
        const positionCenter = (pos.lowerBinId + pos.upperBinId) / 2;
        const positionHalfWidth = (pos.upperBinId - pos.lowerBinId) / 2;
        const driftPct = Math.abs(pool.activeBinId - positionCenter) / (positionHalfWidth || 1);
        const timeSinceRebal = Date.now() - positionRangeChangedOrOpenedAt(pos);
        const oorGraceExpired = pos.oorCycleCount >= config.oorGracePeriodCycles;
        // Runner (Heart Attack): the dip band is deliberately below market —
        // the generic OOR/vol/rebalance machinery would see the position as
        // out-of-range and rebalance it back around the active bin, defeating
        // the ladder before it fills. The launch lifecycle owns pre-fill
        // runner exits; the trailing stop stays as a generic safety net.
        const isRunnerPosition = pos.launchRunner === true && pos.positionMode === "launch";
        /** Net-bleed verdict, suppressed on a blind mark (vol exit still fires). */
        function runnerBleedUnlessStale() {
          return isStaleRead(pos)
            ? { bleed: false, reason: "" }
            : evaluateRunnerNetBleed(pos, positionHalfWidth);
        }

        const bonusStage = bonusStageForPosition(pos.positionId);
        return Effect.gen(function* () {
          const bonusHold = bonusStageHoldDecision(pos, bonusStage);
          if (bonusHold !== null) return bonusHold;
          // Net-bleed sizes off the mark — suppressed on a blind mark; the
          // volatility exit below prices pool drift only and still fires.
          const bleed = runnerBleedUnlessStale();
          const exitDecision = yield* decidePhase2Exit(
            pos,
            isRunnerPosition,
            highVol,
            driftPct,
            timeSinceRebal,
            oorGraceExpired,
            bleed.bleed,
            bleed.reason,
          );
          if (exitDecision) return exitDecision;
          // Runner chase-up / relist-above then bid-ask flip-up (flag-gated):
          // reposition lanes run AFTER every exit gate above and are blocked
          // while the mark is stale (capacity-style re-qualifies on recovery).
          const reposition = yield* maybeRunnerRepositionOrFlip(pos, isRunnerPosition, bonusStage);
          if (reposition) return reposition;
          // Redistribution (in-range) before range-moving rebalance:
          // while price is still inside the range, fixing the distribution
          // is strictly less invasive than moving the bounds.
          const redistributionDecision = maybeRedistributePosition(
            pos,
            isRunnerPosition,
            timeSinceRebal,
          );
          if (redistributionDecision) return redistributionDecision;
          const rebalanced = yield* maybePhase2GenericRebalance(
            pos,
            isRunnerPosition,
            timeSinceRebal,
            oorGraceExpired,
            driftPct,
            positionCenter,
          );
          if (rebalanced) return rebalanced;
          return decidePhase2Hold(pos, null);
        });
      }

      // ── Phase 2: REBALANCE / HOLD per surviving position ────────────────
      const decidedPositionIds = new Set(
        rawDecisions.map((d) => d.positionId).filter((id): id is string => id !== undefined),
      );
      const recoveryLookback = Math.max(2, config.oorRecoveryLookbackCycles);
      // F4: slice the history to the configured recovery lookback window.
      // The full ring buffer is sized to hold at least
      // max(volatilityLookbackSnapshots, oorRecoveryLookbackCycles); volatility
      // uses the full buffer while recovery slices to its own window.
      const recoveryBins =
        recentBins.length > recoveryLookback
          ? recentBins.slice(recentBins.length - recoveryLookback)
          : recentBins;
      const highVol = isHighVolatility(volatilityStddev, config.volatilityExitStddev);

      yield* runPhase2Evaluation();

      // Momentum-aware metrics for the weighted score: the momentum term reads
      // netDriftBins, which is only known after metrics construction, so it
      // rides on a derived copy (audit rows keep the original metrics).
      const momentumMetrics = { ...metrics, netDriftBins };
      // Prospective lane for ENTER-side gates (AX-L): branch precedence
      // classifier over facts already computed for this pool-cycle.
      const prospectiveLane = prospectiveLaneFor(
        poolAddress,
        hotLane !== null,
        isMarketRunner(poolAddress),
      );

      // Idle-redeploy capture helper (opt-in): the candidate conditions +
      // weighted-score gate, evaluated for a pool whose ENTER slot was skipped
      // by the per-pool position cap. Allocation and token-risk are NOT
      // checked here — dispatch from the pass is structurally impossible for
      // a pool AT the per-pool cap (risk gate 3a and allocation gate 2 re-run
      // and re-reject verbatim), so no gate they guard can be bypassed.
      const evaluateIdleRedeployCandidate = (): IdleRedeployCandidate | null => {
        if (!entryEligible || hotLane !== null) return null;
        // Idle redeploy is an add: blocked on a pool with a blind-marked position.
        if (poolHasStaleRead()) return null;
        if (
          passesMeasuredCandidateGates(
            hasMeasuredFees(metrics),
            feeIlRatio,
            laneThresholds[prospectiveLane].minFeeIlRatio,
            hasMeasuredVolume(metrics),
            volumeAuth,
            metrics.binUtilizationKnown,
            binUtilization,
            pool.tvlUsd,
            config.minPoolTvlUsd,
          )
        ) {
          const entryScore = weightedEntryScore(
            momentumMetrics,
            laneSignalWeights[prospectiveLane],
            resolveMomentumScoreArgs(
              config.entryMomentumReferenceBins,
              config.entryMomentumScoreWeight,
            ),
          );
          if (entryScore > config.weightedEntryScoreThreshold) {
            return {
              poolAddress,
              pool,
              metrics,
              entryScore,
              feeIlRatio,
              normalEntrySizeUsd: computeEntrySizeUsd({
                walletBalanceUsd,
                tvlUsd: pool.tvlUsd,
                maxSizeUsd: maxEntrySizeUsdFor(portfolioValueUsd),
                floorUsd: entrySizeFloorUsd,
                walletFraction: config.entrySizeWalletFraction,
                tvlFraction: config.entrySizeTvlFraction,
              }),
              volatilityStddev,
              netDriftBins,
              taAthProximity: poolTaSignal?.athProximity ?? null,
              taAtSupport: poolTaSignal?.atSupport ?? false,
              taDip: poolTaDip,
            };
          }
        }
        return null;
      };

      /** ENTER-slot pool eligibility: no same-cycle exit, cap headroom, managed pool. */
      function normalLaneEntryEligible(): boolean {
        return entryEligible && hotLane === null;
      }

      function checkEnterPoolEligibility(hotEntry: boolean): boolean {
        if (!hotEntry && !normalLaneEntryEligible()) return false;
        // A pool already exiting this cycle never re-enters in the same cycle;
        // the count cap (MAX_POSITIONS_PER_POOL) bounds stacked positions while
        // the allocation gate bounds their aggregate exposure.
        if (poolExitFired || poolPositions.length >= config.maxPositionsPerPool) return false;
        if (unresolvedPoolAddresses.has(poolAddress)) {
          logger.warn("Skipping ENTER for unresolved pool", { pool: poolAddress });
          return false;
        }
        // Stale-read add block: never stack new capital on a pool whose held
        // position's mark is blind (capacity-style skip — re-qualifies on
        // recovery; exits stay free).
        if (poolHasStaleRead()) return false;
        if (!isManagedPoolForEnter()) {
          logger.info("Skipping ENTER for unmanaged pool", { pool: poolAddress });
          return false;
        }
        return true;
      }

      // Fail-closed live-entry gate: until the first SUCCESSFUL chain wallet
      // read lands, the session seed (config.paperPortfolioUsd) is fiction
      // and must not size/authorize a live entry (e.g. during an RPC outage
      // at startup). EXIT is never gated here — capital protection is free.
      function checkEnterWalletReadGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        if (config.paperTrading || walletEverReadSuccessfully) return Effect.succeed(false);
        return Effect.gen(function* () {
          cycle.poolsDecided++;
          yield* audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId,
              poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning:
                "[wallet-read] No successful wallet balance read yet — live entries blocked until chain balance is known",
              metrics,
              riskResult: {
                approved: false,
                reason: "[wallet-read] No successful wallet balance read yet",
              },
              executed: false,
              paperTrading: config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      // Fail-closed live-entry gate: a failed wallet re-read or an unknown close
      // makes wallet-plus-position equity uncertain. Block further entries until
      // the next cycle reconciles chain state; capital-protection exits stay free.
      function checkEnterWalletRefreshGate(
        enterGateRejected: boolean,
      ): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        if (config.paperTrading || !liveEntriesBlockedRestOfCycle) return Effect.succeed(false);
        return Effect.gen(function* () {
          cycle.poolsDecided++;
          yield* audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId,
              poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning:
                "[wallet-refresh] Wallet state is uncertain after an earlier live attempt — further entries blocked until the next cycle keeps allocation caps honest",
              metrics,
              riskResult: {
                approved: false,
                reason: "[wallet-refresh] Wallet state is uncertain after an earlier live attempt",
              },
              executed: false,
              paperTrading: config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      // P2 entry backoff: a pool whose normal ENTER failed with an
      // insufficient-token-balance error retries on backoff, not immediately.
      function checkEnterBackoffGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        const entryBackoff = entryFailureBackoff.get(poolAddress);
        if (!(entryBackoff && entryBackoff.nextAttemptAt > Date.now()))
          return Effect.succeed(false);
        return Effect.gen(function* () {
          const retryAfterMs = entryBackoff.nextAttemptAt - Date.now();
          cycle.poolsDecided++;
          yield* audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId,
              poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: `[entry-backoff] entry funding condition; retry in ${Math.ceil(retryAfterMs / 60_000)} minutes`,
              metrics,
              riskResult: {
                approved: false,
                reason: "Entry suppressed after entry funding condition",
              },
              executed: false,
              paperTrading: config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* memory
            .upsert({
              category: "warning",
              content: `Entry suppressed for ${poolAddress} after entry funding condition; retry in ${Math.ceil(retryAfterMs / 60_000)} minutes.`,
              poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      // F7: pool cooldown check — skip ENTER if this pool is on cooldown.
      function checkEnterCooldownGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        return Effect.gen(function* () {
          const cooldown = yield* db
            .getPoolCooldown(poolAddress)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (cooldown && Date.now() < cooldown.cooldownUntil) {
            const remainingH = ((cooldown.cooldownUntil - Date.now()) / 3_600_000).toFixed(1);
            console.info(
              `[cooldown-gate] Skipping ENTER ${poolAddress} — on cooldown for ${remainingH}h (reason: ${cooldown.reason})`,
            );
            yield* memory
              .upsert({
                category: "warning",
                content: `Pool cooldown blocked ENTER on ${poolAddress}: ${cooldown.reason} (cooldown for ${remainingH}h more)`,
                poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId,
                poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: `[cooldown-gate] ${cooldown.reason} — cooldown active for ${remainingH}h`,
                metrics,
                riskResult: { approved: false, reason: `[cooldown-gate] ${cooldown.reason}` },
                executed: false,
                paperTrading: config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return true;
          }
          return false;
        });
      }

      // Churn circuit breaker (CHURN_MAX_ENTRIES_PER_POOL_PER_DAY): cap
      // same-pool re-entries per UTC day BEFORE losses accumulate. Exits are
      // never restricted; hot-window positions are exempt. Fail-open when
      // the cap is 0 or history is unreadable.
      function checkEnterChurnGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        if (launchScanPools.has(poolAddress) || (config.churnMaxEntriesPerPoolPerDay ?? 0) <= 0) {
          return Effect.succeed(false);
        }
        return Effect.gen(function* () {
          // AX-PERF: today's closed-entry count from SQL (one pool, one day)
          // instead of materializing the whole closed ledger per ENTER check.
          // The guard only counts entries opened today, so closed rows are
          // represented by their count at today's day-start.
          const dayStartMs = utcDayStart(Date.now());
          const closedTodayCount = yield* db
            .countPoolClosedEntriesOpenedOnDay(poolAddress, dayStartMs)
            .pipe(Effect.catch(() => Effect.succeed(0)));
          // Count BOTH closed rows and currently-open tracked positions on
          // this pool — an ENTER made earlier today that is still open must
          // consume the daily budget too.
          const churnHistory: Array<ChurnEntry> = Array.from({ length: closedTodayCount }, () => ({
            openedAt: dayStartMs,
            closed: true,
          }));
          for (const p of trackedPositions.values()) {
            if (p.poolAddress === poolAddress && p.positionMode !== "hot-window") {
              churnHistory.push({ openedAt: p.timestamp, closed: false });
            }
          }
          const churnVerdict = evaluateChurnGuard({
            history: churnHistory,
            maxEntriesPerPoolPerDay: config.churnMaxEntriesPerPoolPerDay ?? 0,
            nowMs: Date.now(),
          });
          if (!churnVerdict.blocked) return false;
          console.info(
            `[churn-guard] Skipping ENTER ${poolAddress} — ${churnVerdict.todayCount} entries today >= cap ${config.churnMaxEntriesPerPoolPerDay}`,
          );
          yield* memory
            .upsert({
              category: "warning",
              content: `Churn guard blocked ENTER on ${poolAddress}: ${churnVerdict.todayCount} entries today >= daily cap ${config.churnMaxEntriesPerPoolPerDay}`,
              poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId,
              poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: `[churn-guard] ${churnVerdict.todayCount} entries today >= cap ${config.churnMaxEntriesPerPoolPerDay} — re-entry rationed`,
              metrics,
              riskResult: {
                approved: false,
                reason: `[churn-guard] daily cap ${config.churnMaxEntriesPerPoolPerDay}`,
              },
              executed: false,
              paperTrading: config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      // Token-level execution-failure breaker (Robinhood rule 12): a
      // genuine live EXIT failure on ANY pool armed `token_block:<mint>`
      // for its legs — new deployment into a blocked token is rejected
      // here, before every specialized ENTER branch. Fail-closed on a set
      // block; fail-open on metadata read errors.
      function checkEnterTokenBlockGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        return Effect.gen(function* () {
          const blockedToken = yield* findBlockedToken(pool);
          if (blockedToken === null) return false;
          cycle.poolsDecided++;
          const reason =
            blockedToken.kind === "rug"
              ? `[token-block] token ${blockedToken.mint} under rug/drain block — ENTER rejected (prior catastrophic loss on a pool holding this leg)`
              : `[token-block] token ${blockedToken.mint} under execution-failure block — ENTER rejected (failed EXIT route on a pool holding this leg)`;
          yield* audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId,
              poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: reason,
              metrics,
              riskResult: { approved: false, reason },
              executed: false,
              paperTrading: config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          const blockKindLabel =
            blockedToken.kind === "rug" ? "rug/drain block" : "execution-failure block";
          yield* memory
            .upsert({
              category: "warning",
              content: `Entry blocked for ${poolAddress}: leg token ${blockedToken.mint} is under a ${blockKindLabel}.`,
              poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      // [wash-forensics] launch ENTER gate — egregious wash evidence
      // rejects before capital enters a honeypot's volume. Advisory by
      // default; null (fetch failed, switch off, no sample) fails open.
      // Runs BEFORE every specialized ENTER branch, only for launch pools.
      function checkEnterWashGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        const washEvidence = washEvidenceByPool.get(poolAddress);
        if (
          config.launchWashForensicsEnabled !== true ||
          config.launchScanEnabled !== true ||
          config.launchExecutionEnabled !== true ||
          !launchScanPools.has(poolAddress) ||
          washEvidence === undefined ||
          !washEvidence.suspicious
        ) {
          return Effect.succeed(false);
        }
        return Effect.gen(function* () {
          yield* audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId,
              poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: `[wash-forensics] ${washEvidence.reason}`,
              metrics,
              riskResult: {
                approved: false,
                reason: `[wash-forensics] ${washEvidence.reason}`,
              },
              executed: false,
              paperTrading: config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      // ── ENTER slot: one per pool per cycle, under the per-pool cap ──────
      // A pool already exiting this cycle never re-enters in the same cycle;
      // the count cap (MAX_POSITIONS_PER_POOL) bounds stacked positions while
      // the allocation gate bounds their aggregate exposure.
      // The hot lane uses its own fee/depth admission, but must share wallet,
      // cooldown and token failure guards before it can reach execution.
      function removeRawEnterDecisions(): void {
        for (let i = rawDecisions.length - 1; i >= 0; i--) {
          if (rawDecisions[i]?.action === "ENTER") rawDecisions.splice(i, 1);
        }
      }

      function gateHotWindowEntry(): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          // Research isolation: hot-window entries never mix into the SOL
          // deep-bid research book.
          if (solBidResearch) {
            removeRawEnterDecisions();
            return;
          }
          if (!hotLane?.some((decision) => decision.action === "ENTER")) return;
          let rejected = !checkEnterPoolEligibility(true);
          rejected = yield* checkEnterWalletReadGate(rejected);
          rejected = yield* checkEnterTokenBlockGate(rejected);
          rejected = yield* checkEnterWalletRefreshGate(rejected);
          rejected = yield* checkEnterBackoffGate(rejected);
          rejected = yield* checkEnterCooldownGate(rejected);
          rejected = yield* checkEnterWashGate(rejected);
          if (rejected) removeRawEnterDecisions();
        });
      }
      yield* gateHotWindowEntry();

      let enterGateRejected = safetyRejected || !checkEnterPoolEligibility(false);
      enterGateRejected = yield* checkEnterWalletReadGate(enterGateRejected);
      enterGateRejected = yield* checkEnterTokenBlockGate(enterGateRejected);
      enterGateRejected = yield* checkEnterWalletRefreshGate(enterGateRejected);
      enterGateRejected = yield* checkEnterBackoffGate(enterGateRejected);
      enterGateRejected = yield* checkEnterCooldownGate(enterGateRejected);
      enterGateRejected = yield* checkEnterChurnGate(enterGateRejected);
      enterGateRejected = yield* checkEnterWashGate(enterGateRejected);
      enterGateRejected = yield* evaluateFallenAngelEnter(enterGateRejected);

      // ── Fallen-angel ENTER (Wave 19) ───────────────────────────────
      // A pool that cleared the fallen-angel gate enters on the MEAN-REVERSION
      // thesis: the fee-harvesting quality gates below do not apply — a deeply
      // drawn-down token has thin fee/IL by construction. Allocation,
      // token-risk and the risk tail still run verbatim. The decision
      // carries the FA lifecycle (ladder + invalidation) so execution
      // stamps the position row.
      function evaluateFallenAngelEnter(enterGateRejected: boolean): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        return Effect.gen(function* () {
          const faSignal = fallenAngelSignals.get(poolAddress);
          const openFaPositions = Array.from(trackedPositions.values()).filter(
            (p) => p.positionMode === "fallen-angel",
          ).length;
          const faMaxPositions = config.fallenAngelMaxPositions ?? 2;
          if (
            config.fallenAngelEnabled !== true ||
            solBidResearch ||
            faSignal === undefined ||
            openFaPositions >= faMaxPositions
          ) {
            return false;
          }
          const faLadder = resolveFallenAngelLadder(
            pool.currentPrice,
            config.fallenAngelTpRungs,
            config.fallenAngelTpFractions,
            config.fallenAngelInvalidationStopPct,
          );
          const faProposedSizeUsd = computeEntrySizeUsd({
            walletBalanceUsd,
            tvlUsd: pool.tvlUsd,
            maxSizeUsd: maxEntrySizeUsdFor(portfolioValueUsd),
            floorUsd: entrySizeFloorUsd,
            walletFraction: config.entrySizeWalletFraction,
            tvlFraction: config.entrySizeTvlFraction,
          });
          if (faProposedSizeUsd < entrySizeFloorUsd) {
            yield* audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId,
                poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: `[entry-size] FA proposed size $${faProposedSizeUsd.toFixed(2)} below $${entrySizeFloorUsd} floor`,
                metrics,
                riskResult: {
                  approved: false,
                  reason: `[entry-size] FA proposed $${faProposedSizeUsd.toFixed(2)} < floor $${entrySizeFloorUsd}`,
                },
                executed: false,
                paperTrading: config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return true;
          }
          const faAllocation = evaluatePerPoolAllocation({
            proposedDepositUsd: faProposedSizeUsd,
            portfolioValueUsd,
            openPositions,
            maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
            maxOpenPositions: config.maxOpenPositions,
            poolAddress,
            maxPositionsPerPool: config.maxPositionsPerPool,
          });
          if (!faAllocation.approved) {
            console.info(
              `[fa-alloc-gate] Skipping FA ENTER ${poolAddress} — ${faAllocation.reason}`,
            );
            yield* audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId,
                poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: `[fa-alloc-gate] ${faAllocation.reason}`,
                metrics,
                riskResult: { approved: false, reason: `[fa-alloc-gate] ${faAllocation.reason}` },
                executed: false,
                paperTrading: config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return true;
          }
          if (faLadder === null) return false;
          rawDecisions.push({
            action: "ENTER",
            poolAddress,
            confidence: 0.75,
            reasoning: `Fallen-angel: ${faSignal.assetMint} down ${(faSignal.drawdownPct * 100).toFixed(0)}% from ATH, RugCheck-clean, TVL $${pool.tvlUsd.toFixed(0)}`,
            positionSizeUsd: faAllocation.adjustedDepositUsd,
            positionMode: "fallen-angel",
            tpLadderJson: serializeTpLadder(faLadder.ladder) ?? undefined,
            invalidationStopPrice: faLadder.invalidationPrice,
          });
          // Consume the ENTER slot: the FA branch already pushed the
          // decision, so the quality gates below must not run and push a
          // duplicate ENTER for the same pool this cycle.
          return true;
        });
      }

      // Runner-drift / regime / drift / fee-IL quality gates for ENTER.
      function checkEnterQualityGates(enterGateRejected: boolean): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        return Effect.gen(function* () {
          // [runner-drift-gate] a drift-exempt market-runner candidate that is
          // itself a sustained decliner is rejected with an explicit audit row.
          // The runner lane's dip-ladder premise is buying the shakeout WITHIN
          // a healthy rising pool, not buying a pool already bleeding for
          // hours. This mirrors the normal-lane drift gate's signal so the
          // rejection is attributable instead of the pool silently falling
          // through to the generic gate.
          function checkRunnerDriftGate(): Effect.Effect<boolean, never> {
            return Effect.gen(function* () {
              // AX-X falling knife: drift UNKNOWN (cold bin ring) but the
              // known ~24h snapshot change is a hard drop on a non-major
              // pool — the fail-open cold-start path must not admit a pool
              // already proven to be bleeding over the last day.
              const knownKnife = isKnownFallingKnife({
                driftKnown: recentBins.length >= 2,
                changePct: known24hPriceChangePct,
                hasNonMajorLeg: poolHasNonMajorLeg,
              });
              if (
                !runnerDriftGateRejects({
                  runnerCandidate: isMarketRunnerCandidate(poolAddress),
                  netDriftBins,
                  runnerMinDriftBins: config.marketScanRunnerMinDriftBins,
                  knownKnife,
                })
              ) {
                return false;
              }
              const knifeReason =
                known24hPriceChangePct !== null
                  ? `known 24h change ${(known24hPriceChangePct * 100).toFixed(1)}%`
                  : "unknown";
              console.info(
                `[runner-drift-gate] Rejecting runner ENTER ${poolAddress} — net drift ${netDriftBins} bins (floor ${config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS}), ${knifeReason}`,
              );
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: `[runner-drift-gate] runner net drift ${netDriftBins} bins below ${config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS} — sustained decliner, not a dip${knownKnife ? `; drift unknown but ${knifeReason} on a non-major pool (falling knife)` : ""}`,
                  metrics,
                  riskResult: {
                    approved: false,
                    reason: `[runner-drift-gate] drift ${netDriftBins} < ${config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS}`,
                  },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            });
          }

          if (yield* checkRunnerDriftGate()) return true;

          // [regime-gate] herding ENTER damper — ORCA's crash signature:
          // scanned pools moving in lockstep (high pairwise correlation /
          // edge density) marks systemic stress, exactly when rugs cluster
          // and freshly opened LP positions bleed. Blocks NEW entries for
          // THIS cycle only, every lane (a rotation executed under herding
          // churns capital twice inside the danger window); EXIT/REBALANCE
          // are untouched. Fail-open: unknown regime never blocks.
          function checkRegimeEnterGate(): Effect.Effect<boolean, never> {
            return Effect.gen(function* () {
              if (!cycleHerdingBlock) return false;
              console.info(
                `[regime-gate] Blocking ENTER ${poolAddress} — cross-pool herding above threshold`,
              );
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning:
                    "[regime-gate] cross-pool herding above threshold — systemic-stress window, no new capital",
                  metrics,
                  riskResult: {
                    approved: false,
                    reason: "[regime-gate] herding",
                  },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            });
          }

          if (yield* checkRegimeEnterGate()) return true;

          // [ta-gate] bear-lane ENTER damper (ta-signals.ts): a known
          // extended top (Bollinger %B>=1 + Supertrend down) or broken Fib
          // support rejects the entry before capital commits. Normal lane
          // only — runner/launch dip premises are exempt (their own drift
          // floors bind). Fail-open on cold/junk history. On pass with
          // support proximity, stash the dip plan (support-spot shift or
          // low-volume limit proxy) for the ENTER push below.
          function checkTaEnterGate(): Effect.Effect<boolean, never> {
            return Effect.gen(function* () {
              if (config.taGateEnabled === false) return false;
              if (isMarketRunner(poolAddress) || launchScanPools.has(poolAddress)) {
                return false;
              }
              poolTaSignal = yield* loadTaSignal();
              if (isTaEnterBlocked(true, poolTaSignal)) {
                const s = poolTaSignal!;
                console.info(
                  `[ta-gate] Rejecting ENTER ${poolAddress} — extendedTop=${s.extendedTop} brokenSupport=${s.brokenSupport}`,
                );
                yield* audit
                  .recordDecision({
                    timestamp: Date.now(),
                    cycleId,
                    poolAddress,
                    action: "ENTER",
                    confidence: 0,
                    reasoning: `[ta-gate] ${s.extendedTop ? "extended top (Bollinger %B>=1, Supertrend down)" : "broken support (below deepest Fib level)"} — chasing the top / falling through support, no entry`,
                    metrics,
                    riskResult: {
                      approved: false,
                      reason: `[ta-gate] extendedTop=${s.extendedTop} brokenSupport=${s.brokenSupport}`,
                    },
                    executed: false,
                    paperTrading: config.paperTrading,
                  })
                  .pipe(Effect.catch(() => Effect.void));
                return true;
              }
              if (poolTaSignal !== null) {
                poolTaDip = resolveTaEntryDip({
                  signal: poolTaSignal,
                  currentPrice: pool.currentPrice,
                  turnover: pool.tvlUsd > 0 ? pool.volume24hUsd / pool.tvlUsd : null,
                  binStep: pool.binStep,
                  halfWidthBins: rangeHalfWidth,
                  config: {
                    limitProxyEnabled: config.taLimitProxyEnabled !== false,
                    limitDipPct: config.taLimitDipPct ?? 0.03,
                    maxTurnover: config.taLimitProxyMaxTurnover ?? 0.1,
                  },
                });
              }
              return false;
            });
          }

          if (yield* checkTaEnterGate()) return true;

          // [drift-gate] negative-drift ENTER rejection — a pool trending DOWN
          // hard (net active-bin drift below MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS
          // over the recent-bin window) is not a momentum entry; reject BEFORE
          // the candidate conditions so a falling pool cannot clear the
          // fee/IL quality gates on fees earned before the slide. EXEMPT:
          // market-runner entries — the dip-ladder fills ON dips by design —
          // BUT the runner lane now enforces its own drift floor in
          // `isMarketRunnerPool` (MARKET_SCAN_RUNNER_MIN_DRIFT_BINS), so a
          // runner below that floor is never admitted here and falls through
          // to this gate. Launch-lane entries (young pools have no bin history
          // to drift) stay exempt; fallen-angel consumed the slot above — its
          // thesis IS post-drawdown entry. Applies to the NORMAL/market lane only.
          function checkDriftEnterGate(): Effect.Effect<boolean, never> {
            return Effect.gen(function* () {
              if (!(
                !isMarketRunner(poolAddress) &&
                !launchScanPools.has(poolAddress) &&
                driftGateRejected(
                  netDriftBins,
                  config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
                )
              )) {
                return false;
              }
              console.info(
                `[drift-gate] Rejecting ENTER ${poolAddress} — net drift ${netDriftBins} bins < ${config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS}`,
              );
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: `[drift-gate] net drift ${netDriftBins} bins below ${config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS} — falling price, no momentum entry`,
                  metrics,
                  riskResult: {
                    approved: false,
                    reason: `[drift-gate] drift ${netDriftBins} < ${config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS}`,
                  },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            });
          }

          if (yield* checkDriftEnterGate()) return true;

          // [fee-il-gate] hard ENTER floor — expected fees must beat IL. Active
          // only when IL protection is enabled. feeIlRatio is never null
          // (0-20, strategy-service.ts) so the numeric compare is fail-closed
          // on 0 for REAL stats; a pool whose fees cannot cover estimated IL
          // never enters. FULL PRINCIPLE — modeled/fabricated fee/IL is EXCLUDED
          // from EVERY ENTER gate when feeIlRatioKnown=false (datapi-only).
          function checkFeeIlEnterGate(): Effect.Effect<boolean, never> {
            return Effect.gen(function* () {
              if (!(
                config.ilProtectionEnabled === true &&
                hasMeasuredFees(metrics) &&
                feeIlRatio < config.minFeeIlRatio
              )) {
                return false;
              }
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: `[fee-il-gate] Fee/IL ratio ${feeIlRatio.toFixed(2)} below minimum ${config.minFeeIlRatio} — would-be conf ${resolveNormalEntryConfidence(momentumMetrics, config.entryMomentumReferenceBins, config.entryMomentumConfBoost).toFixed(2)}`,
                  metrics,
                  riskResult: {
                    approved: false,
                    reason: `[fee-il-gate] Fee/IL ${feeIlRatio.toFixed(2)} < ${config.minFeeIlRatio}`,
                  },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            });
          }

          if (yield* checkFeeIlEnterGate()) return true;
          return false;
        });
      }

      // (quality gates moved above; dispatch continues below)
      enterGateRejected = yield* checkEnterQualityGates(enterGateRejected);

      // Modeled/fabricated fee/IL (feeIlRatioKnown=false — gecko's binStep
      // base-rate model, or heuristic) never gates the candidate in EITHER
      // direction: the Data API exposes per-pool baseFeePct, so the generic
      // model can OVERSTATE a pool's base fee and the modeled ratio can
      // OVERSTATE economics — a modeled number gets no vote here. The fee/IL
      // conjunct is therefore conditional (true when the ratio is unknown) and
      // the pool is admitted on the MEASURED conditions only — real volume
      // authenticity, on-chain bin utilization, and TVL. This matches the
      // [fee-il-gate] floor and the weightedEntryScore fee term above/below,
      // which also skip the modeled ratio. A heuristic pool still cannot enter:
      // it fails volumeAuthenticityKnown below.
      // Measured-candidate + weighted-score gate: admitted on MEASURED conditions only.
      function evaluateEnterCandidate(enterGateRejected: boolean): Effect.Effect<
        {
          readonly rejected: boolean;
          readonly qualified: boolean;
          readonly entryScore: number | null;
        },
        never
      > {
        if (enterGateRejected)
          return Effect.succeed({ rejected: true, qualified: false, entryScore: null });
        function recordWeightedScoreRejection(entryScore: number): Effect.Effect<void, never> {
          return Effect.gen(function* () {
            yield* audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId,
                poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: `[weighted-score] score ${entryScore.toFixed(3)} <= threshold ${config.weightedEntryScoreThreshold} (would-be conf ${resolveNormalEntryConfidence(momentumMetrics, config.entryMomentumReferenceBins, config.entryMomentumConfBoost).toFixed(2)})`,
                metrics,
                riskResult: {
                  approved: false,
                  reason: `[weighted-score] ${entryScore.toFixed(3)} <= ${config.weightedEntryScoreThreshold}`,
                },
                executed: false,
                paperTrading: config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
          });
        }

        return Effect.gen(function* () {
          if (
            passesMeasuredCandidateGates(
              hasMeasuredFees(metrics),
              feeIlRatio,
              laneThresholds[prospectiveLane].minFeeIlRatio,
              hasMeasuredVolume(metrics),
              volumeAuth,
              metrics.binUtilizationKnown,
              binUtilization,
              pool.tvlUsd,
              config.minPoolTvlUsd,
            )
          ) {
            const entryScore = weightedEntryScore(
              momentumMetrics,
              laneSignalWeights[prospectiveLane],
              resolveMomentumScoreArgs(
                config.entryMomentumReferenceBins,
                config.entryMomentumScoreWeight,
              ),
            );
            if (entryScore <= config.weightedEntryScoreThreshold) {
              yield* recordWeightedScoreRejection(entryScore);
              return { rejected: true, qualified: false, entryScore: null };
            }
            return { rejected: false, qualified: true, entryScore };
          }
          return { rejected: false, qualified: false, entryScore: null };
        });
      }

      const enterCandidate = yield* evaluateEnterCandidate(enterGateRejected);
      enterGateRejected = enterCandidate.rejected;
      if (enterCandidate.qualified) {
        // ── Launch ENTER (Launch Mode v2) ─────────────────────────────
        // Moved intact from the ENTER slot; motivates in code comments below.
        // Rotation (market-runner lane only): the portfolio is full and a much
        // hotter runner is available — exit the LOWEST-APR held position so the
        // freed slot admits the runner next cycle. Fire-and-forget: the ENTER
        // is still consumed this cycle.
        function maybeRotateForRunnerLaunch(portfolioFull: boolean): Effect.Effect<void, never> {
          if (!portfolioFull) return Effect.void;
          return Effect.gen(function* () {
            if (
              portfolioFull &&
              config.marketScanRotationEnabled === true &&
              isMarketRunner(poolAddress)
            ) {
              const rotationCosts = resolveRotationCosts(
                config.feeCaptureHarvestCostUsd,
                config.feeCaptureConversionCostPct,
                config.minYieldExitAgeMs,
              );
              const runnerPoolExposureUsd = Array.from(trackedPositions.values())
                .filter((p) => p.poolAddress === poolAddress)
                .reduce((sum, p) => sum + p.currentValueUsd, 0);
              const runnerSizeUsd = resolveRotationRunnerSizeUsd({
                walletBalanceUsd,
                poolTvlUsd: pool.tvlUsd,
                maxSizeUsd: config.launchPositionMaxSizeUsd,
                portfolioValueUsd,
                poolExposureUsd: runnerPoolExposureUsd,
                maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
                walletFraction: config.entrySizeWalletFraction,
                tvlFraction: config.entrySizeTvlFraction,
              });
              if (!(runnerSizeUsd > 0)) return;
              const harvestCostUsd = rotationCosts.harvestCostUsd;
              const conversionCostPct = rotationCosts.conversionCostPct;
              const shareFor = (sizeUsd: number, tvlUsd: number): number =>
                tvlUsd > 0 && sizeUsd > 0 ? Math.min(sizeUsd / tvlUsd, 1) : 0;

              // Select the incumbent by the same NET fee APR used in the
              // superiority comparison. Gross pool APR can pick the wrong
              // position when fixed harvest costs make a small position's
              // net return worse than a larger position with a higher headline
              // APR. Only Data-API-measured incumbent APRs are eligible.
              const incumbentNetAprs = incumbentNetAprByPositionId(
                trackedPositions.values(),
                poolAddress,
                poolFeeAprByAddress,
                harvestCostUsd,
                conversionCostPct,
                (incumbent) => {
                  const realized = resolvePositionRealizedTimeInRangePct(incumbent.positionId);
                  if (realized !== null) return realized;
                  const series = binHistory.get(incumbent.poolAddress) ?? [];
                  const halfWidth = Math.max(
                    1,
                    Math.floor((incumbent.upperBinId - incumbent.lowerBinId) / 2),
                  );
                  return resolveEmpiricalTimeInRangePct(series, halfWidth);
                },
              );
              const worst = lowestAprHeldPosition(
                Array.from(trackedPositions.values(), (p) => ({
                  positionId: p.positionId,
                  poolAddress: p.poolAddress,
                  openedAt: p.timestamp,
                })),
                poolFeeAprByAddress,
                poolAddress, // never rotate out of the candidate runner
                // Economic-exit maturity gate: a minutes-old entry is
                // never a rotation target (same MIN_YIELD_EXIT_AGE_MS
                // class as the yield-regression exit).
                {
                  minAgeMs: rotationCosts.minAgeMs,
                  nowMs: Date.now(),
                  selectionScoreByPositionId: incumbentNetAprs,
                },
              );
              if (worst) {
                // G3 net-fee comparison: candidate and incumbent both use
                // pool TVL, one proportional capture share, conversion cost
                // and harvest cost. The selection above and this comparison
                // now share exactly the same units.
                const rotationBand = resolveRunnerBandGeometry(config, pool.binStep);
                const runnerTimeInRangePct = resolveEmpiricalTimeInRangePct(
                  recentBins,
                  rotationBand.ok ? rotationBand.halfWidthBins : rangeHalfWidth,
                );
                const runnerNetApr = runnerNetAprPct({
                  grossAprPct: poolFeeAprPct,
                  poolTvlUsd: pool.tvlUsd,
                  shareEstimate: shareFor(runnerSizeUsd, pool.tvlUsd),
                  harvestCostUsd,
                  conversionCostPct,
                  positionSizeUsd: runnerSizeUsd,
                  timeInRangePct: runnerTimeInRangePct,
                });
                const incumbentNetApr = worst.feeAprPct;
                const rotationAprMult = resolveRotationAprMult(
                  runnerAprOutlier,
                  config.marketScanRotationAprMult,
                );
                if (
                  shouldRotate(
                    runnerNetApr,
                    {
                      positionId: worst.positionId,
                      poolAddress: worst.poolAddress,
                      feeAprPct: incumbentNetApr,
                      tvlUsd: worst.tvlUsd,
                    },
                    rotationAprMult,
                  )
                ) {
                  rawDecisions.push({
                    action: "EXIT",
                    poolAddress: worst.poolAddress,
                    positionId: worst.positionId,
                    confidence: 1,
                    reasoning: taggedExitReason(
                      "rotation",
                      `runner net ${runnerNetApr.toFixed(0)}% APR >= ${(rotationAprMult ?? DEFAULT_ROTATION_APR_MULT).toFixed(0)}x held net ${incumbentNetApr.toFixed(0)}%`,
                    ),
                  });
                  // G2 rotation arm (TTL): the EXIT executes only while
                  // the arm is fresh and the runner still qualifies —
                  // cancel-and-preserve when the challenger evaporates.
                  yield* db
                    .setMetadata(
                      `rotarm:${worst.poolAddress}`,
                      JSON.stringify({
                        runner: poolAddress,
                        at: Date.now(),
                        apr: poolFeeAprPct,
                        timeInRangePct: runnerTimeInRangePct,
                      }),
                    )
                    .pipe(Effect.catch(() => Effect.void));
                }
              }
            }
          });
        }

        // Launch gates: drift floor + cap (with rotation) for the drift-exempt lane.
        function checkLaunchGates(
          isLaunchPool: boolean,
          openLaunchPositions: number,
          launchMaxOpenPositions: number,
        ): Effect.Effect<boolean, never> {
          if (!isLaunchPool) return Effect.succeed(false);
          return Effect.gen(function* () {
            const totalOpenPositions = trackedPositions.size;
            const portfolioFull = totalOpenPositions >= (config.maxOpenPositions ?? 3);
            // [launch-drift-gate] a launch/runner candidate that is itself
            // a sustained decliner is rejected with an explicit audit row —
            // the same drift floor the normal lane enforces, applied to the
            // drift-exempt launch lane. A young pool can absolutely already
            // be bleeding for hours (the 2026-08 5A15QU field incident: a
            // 24h-old pool at −20 bins tripped the daily drawdown pause),
            // and the launch timebox is not a momentum filter. Unknown
            // drift (cold start, <2 bin snapshots) fails OPEN — a young
            // pool with no history cannot prove a decline — EXCEPT the AX-X
            // falling-knife case: unknown drift but a known ~24h snapshot
            // drop beyond the floor on a non-major pool still rejects.
            function checkLaunchDriftGate(): Effect.Effect<boolean, never> {
              return Effect.gen(function* () {
                // AX-X falling knife (same narrow rule as the runner gate):
                // unknown bin drift + known ~24h drop beyond the floor on a
                // non-major pool rejects even though drift alone fails open.
                const knownKnife = isKnownFallingKnife({
                  driftKnown: recentBins.length >= 2,
                  changePct: known24hPriceChangePct,
                  hasNonMajorLeg: poolHasNonMajorLeg,
                });
                const driftBreached =
                  netDriftBins <
                  (config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS);
                if (!(config.launchScanEnabled === true && (driftBreached || knownKnife))) {
                  return false;
                }
                const knifeReason =
                  known24hPriceChangePct !== null
                    ? `known 24h change ${(known24hPriceChangePct * 100).toFixed(1)}%`
                    : "unknown";
                console.info(
                  `[launch-drift-gate] Rejecting launch ENTER ${poolAddress} — net drift ${netDriftBins} bins (floor ${config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS}), ${knifeReason}`,
                );
                yield* audit
                  .recordDecision({
                    timestamp: Date.now(),
                    cycleId,
                    poolAddress,
                    action: "ENTER",
                    confidence: 0,
                    reasoning: `[launch-drift-gate] launch net drift ${netDriftBins} bins below ${config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS} — sustained decliner, not a dip${knownKnife ? `; drift unknown but ${knifeReason} on a non-major pool (falling knife)` : ""}`,
                    metrics,
                    riskResult: {
                      approved: false,
                      reason: `[launch-drift-gate] drift ${netDriftBins} < ${config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS}`,
                    },
                    executed: false,
                    paperTrading: config.paperTrading,
                  })
                  .pipe(Effect.catch(() => Effect.void));
                return true;
              });
            }

            if (yield* checkLaunchDriftGate()) return true;
            if (openLaunchPositions >= launchMaxOpenPositions || portfolioFull) {
              // Two triggers share this branch: the launch cap being full,
              // or the portfolio-wide cap being full. The audit row below
              // names WHICH one fired — a bare "0 launch positions >= 2"
              // line when the real trigger was portfolio-full sent the
              // 2026-08-21 forensics down the wrong path.
              const launchCapFull = openLaunchPositions >= launchMaxOpenPositions;
              // Rotation (market-runner lane only): the portfolio is full
              // and a much hotter runner is available — exit the LOWEST-
              // APR held position so the freed slot admits the runner next
              // cycle. This is the "hold high-yield INSTEAD of flat
              // majors" mechanism: rotating existing exposure, never
              // adding. The exit is deterministic (confidence 1) and the
              // ENTER is still consumed this cycle (no exit-and-reenter in
              // one pass).
              yield* maybeRotateForRunnerLaunch(portfolioFull);
              // Launch cap full: reject the ENTER for this pool — it must
              // NOT fall through to the normal lane, which would size it
              // with the uncapped normal entry sizing.
              const launchBlockReason = launchCapFull
                ? `${openLaunchPositions} launch positions >= cap ${launchMaxOpenPositions}`
                : `portfolio full ${totalOpenPositions}/${config.maxOpenPositions ?? 3}`;
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: `[launch-cap] ${launchBlockReason} — no launch slot`,
                  metrics,
                  riskResult: {
                    approved: false,
                    reason: `[launch-cap] ${launchBlockReason}`,
                  },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            }
            return false;
          });
        }

        // Launch dispatch: sizing + allocation + net-gate + token-risk + ENTER push.
        function recordSolBidResearchEntryReject(
          reason: string,
        ): Effect.Effect<{ readonly rejected: true; readonly tag: string }, never> {
          return Effect.gen(function* () {
            console.info(reason, { pool: poolAddress });
            yield* audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId,
                poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: reason,
                metrics,
                riskResult: { approved: false, reason },
                executed: false,
                paperTrading: config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return { rejected: true, tag: "" } as const;
          });
        }

        function resolveSolBidResearchEntryGate(): Effect.Effect<
          { readonly rejected: boolean; readonly tag: string },
          never
        > {
          if (!solBidResearch) return Effect.succeed({ rejected: false, tag: "" });
          if (pool.tokenY !== SOL_MINT) {
            return recordSolBidResearchEntryReject(
              `[sol-bid-research] ENTER skipped — quote leg ${pool.tokenYSymbol} (${pool.tokenY}) is not SOL; the deep-bid lane is SOL-quoted only`,
            );
          }
          const band = resolveRunnerBandGeometry(config, pool.binStep);
          if (!band.ok) {
            return recordSolBidResearchEntryReject(
              `[sol-bid-research] ENTER skipped — ${band.reason}`,
            );
          }
          const researchBand = band.researchBand;
          if (researchBand === null) return Effect.succeed({ rejected: false, tag: "" });
          const depthPct = (
            (config.solBidResearchDepthPct ?? SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT) * 100
          ).toFixed(0);
          const feasibility = researchBand.onchainFeasible ? "" : " live-infeasible>70";
          return Effect.succeed({
            rejected: false,
            tag: ` [sol-bid-research depth=${depthPct}% width=${researchBand.binCount} bins${feasibility}]`,
          });
        }

        function dispatchLaunchEnter(): Effect.Effect<boolean, never> {
          return Effect.gen(function* () {
            const solBidGate = yield* resolveSolBidResearchEntryGate();
            if (solBidGate.rejected) return true;
            const solBidReasonTag = solBidGate.tag;
            const rawLaunchSizeUsd = launchEntrySizeUsd({
              walletUsd: walletBalanceUsd,
              poolTvlUsd: pool.tvlUsd,
              maxSizeUsd: config.launchPositionMaxSizeUsd ?? 100,
              walletFraction: config.entrySizeWalletFraction,
              tvlFraction: config.entrySizeTvlFraction,
            });
            // [mint-authority-cap] AX-R: a runner entry exempted past the
            // renounce gate (live mint authority on a non-trusted leg) is
            // size-capped; a zero cap rejects rather than clamping to a
            // zero-size entry. Non-exempt pools are untouched. Null = the
            // rejection was audited and the slot is consumed.
            function checkMintAuthorityCap(
              rawSizeUsd: number,
            ): Effect.Effect<{ sizeUsd: number; tag: string } | null, never> {
              return Effect.gen(function* () {
                const capUsd = config.marketScanMintAuthorityRunnerMaxSizeUsd ?? 25;
                const mintCap = applyMintAuthorityRunnerCap(
                  rawSizeUsd,
                  mintAuthorityRunnerExempt,
                  capUsd,
                );
                if (mintCap.rejected) {
                  console.info(
                    `[mint-authority-cap] Rejecting mint-authority-exempt runner ENTER ${poolAddress} — cap is ${capUsd} (0 disables the exemption)`,
                  );
                  yield* audit
                    .recordDecision({
                      timestamp: Date.now(),
                      cycleId,
                      poolAddress,
                      action: "ENTER",
                      confidence: 0,
                      reasoning:
                        "[mint-authority-cap] Mint-authority-exempt runner entry rejected — MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD is 0",
                      metrics,
                      riskResult: {
                        approved: false,
                        reason:
                          "[mint-authority-cap] cap 0 disables the mint-authority runner exemption",
                      },
                      executed: false,
                      paperTrading: config.paperTrading,
                    })
                    .pipe(Effect.catch(() => Effect.void));
                  return null;
                }
                if (mintCap.clamped) {
                  console.info(
                    `[mint-authority-cap] Clamping mint-authority-exempt runner entry ${poolAddress} $${rawSizeUsd.toFixed(0)} -> $${mintCap.sizeUsd.toFixed(0)}`,
                  );
                }
                return {
                  sizeUsd: mintCap.sizeUsd,
                  tag: mintCap.clamped ? " [mint-authority-cap]" : "",
                };
              });
            }

            const mintCapResult = yield* checkMintAuthorityCap(rawLaunchSizeUsd);
            if (mintCapResult === null) return true;
            const launchSizeUsd = mintCapResult.sizeUsd;
            if (launchSizeUsd <= 0) {
              // Degenerate sizing (zero TVL or wallet) — no entry.
              // Consume the slot so the normal lane cannot substitute
              // its own sizing for a launch-gated pool.
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: "[launch-size] Launch entry size rounds to zero",
                  metrics,
                  riskResult: {
                    approved: false,
                    reason: "[launch-size] Launch entry size rounds to zero",
                  },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            } else {
              const launchAllocation = evaluatePerPoolAllocation({
                proposedDepositUsd: launchSizeUsd,
                portfolioValueUsd,
                openPositions,
                maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
                maxOpenPositions: config.maxOpenPositions,
                poolAddress,
                maxPositionsPerPool: config.maxPositionsPerPool,
              });
              if (!launchAllocation.approved) {
                console.info(
                  `[launch-alloc-gate] Skipping launch ENTER ${poolAddress} — ${launchAllocation.reason}`,
                );
                yield* audit
                  .recordDecision({
                    timestamp: Date.now(),
                    cycleId,
                    poolAddress,
                    action: "ENTER",
                    confidence: 0,
                    reasoning: `[launch-alloc-gate] ${launchAllocation.reason}`,
                    metrics,
                    riskResult: {
                      approved: false,
                      reason: `[launch-alloc-gate] ${launchAllocation.reason}`,
                    },
                    executed: false,
                    paperTrading: config.paperTrading,
                  })
                  .pipe(Effect.catch(() => Effect.void));
                return true;
              } else {
                // [entry-net-gate] ENTER-side feasibility for the
                // runner/hot lane: a candidate must clear its net-daily
                // yield floor AFTER churn/IL/swap cost BEFORE entering —
                // otherwise we spend an entry+exit round-trip to discover
                // the pool doesn't pay for its own churn (the deep-but-slow
                // pool thrash). This is the mirror of the [net-bleed] EXIT
                // guard: measured fees only (runner pools are datapi-only
                // via `statsSource === "datapi"`); fails open does not
                // block when the fees are unmeasured or the runner lane is
                // off, so legacy/non-runner entries are unaffected.
                function checkLaunchEntryNetGate(
                  launchSizeUsd: number,
                ): Effect.Effect<boolean, never> {
                  return Effect.gen(function* () {
                    if (!(
                      config.marketScanRunnerEnabled === true &&
                      hasMeasuredFees(metrics) &&
                      launchSizeUsd > 0
                    )) {
                      return false;
                    }
                    const entryStableDailyFees =
                      resolveEnterDailyFeesUsd(
                        datapiStats,
                        pool.tvlUsd,
                        pool.statsSource,
                        pool.fees24hUsd,
                      ) ?? pool.fees24hUsd;
                    const entryTimeInRangePct = resolveEmpiricalTimeInRangePct(
                      recentBins,
                      rangeHalfWidth,
                    );
                    const entryNetPct = computePositionNetDailyPct(
                      entryStableDailyFees,
                      pool.tvlUsd,
                      launchSizeUsd,
                      rangeHalfWidth,
                      pool.binStep,
                      volatilityStddev,
                      config.runnerSwapCostPct,
                      config.feeCaptureHarvestCostUsd,
                      config.feeCaptureConversionCostPct,
                      config.scanIntervalMs,
                      entryTimeInRangePct,
                    );
                    if (entryNetPct >= (config.runnerNetFloorPct ?? 1)) return false;
                    yield* audit
                      .recordDecision({
                        timestamp: Date.now(),
                        cycleId,
                        poolAddress,
                        action: "ENTER",
                        confidence: 0,
                        reasoning: `[entry-net-gate] runner net ${entryNetPct.toFixed(2)}%/day < floor ${config.runnerNetFloorPct ?? 1}%/day after churn/IL/swap/conversion cost — entering would not be economical`,
                        metrics,
                        riskResult: {
                          approved: false,
                          reason: `[entry-net-gate] net ${entryNetPct.toFixed(2)}%/day < ${config.runnerNetFloorPct ?? 1}%/day`,
                        },
                        executed: false,
                        paperTrading: config.paperTrading,
                      })
                      .pipe(Effect.catch(() => Effect.void));
                    return true;
                  });
                }

                // Evaluate the net-yield floor against the FINAL launch size:
                // allocation headroom plus the global MAX_ENTRY_SIZE_PCT cap
                // applied in the shared execution tail. Fixed harvest costs
                // make a percentage-scaled-down entry less economical than
                // the pre-cap proposal, so gating on the uncapped size could
                // admit a negative-net-yield entry.
                const finalLaunchSizeUsd = applyEntryPercentageCeiling(
                  launchAllocation.adjustedDepositUsd,
                  portfolioValueUsd,
                  config.maxEntrySizePct,
                );
                if (yield* checkLaunchEntryNetGate(finalLaunchSizeUsd)) return true;

                // [token-risk] launch ENTER gate — the same advisory overlay
                // as the normal lane: blocks when either leg carries a hard
                // risk signal; unknown/disabled/failed signals never block.
                function checkLaunchTokenRisk(): Effect.Effect<boolean, never> {
                  return Effect.gen(function* () {
                    if (!tokenRiskScreeningEnabled(config)) return false;
                    const launchRisk = yield* Effect.promise(() =>
                      consultTokenRisks([pool.tokenX, pool.tokenY], config),
                    );
                    const launchRiskReasons = [
                      resolveLegRiskReason(launchRisk, pool.tokenX, pool.tokenXSymbol),
                      resolveLegRiskReason(launchRisk, pool.tokenY, pool.tokenYSymbol),
                    ].filter((reason): reason is string => reason !== null);
                    if (launchRiskReasons.length === 0) return false;
                    yield* audit
                      .recordDecision({
                        timestamp: Date.now(),
                        cycleId,
                        poolAddress,
                        action: "ENTER",
                        confidence: 0,
                        reasoning: `[token-risk] ${launchRiskReasons.join("; ")} — launch ENTER blocked`,
                        metrics,
                        riskResult: {
                          approved: false,
                          reason: `[token-risk] ${launchRiskReasons.join("; ")}`,
                        },
                        executed: false,
                        paperTrading: config.paperTrading,
                      })
                      .pipe(Effect.catch(() => Effect.void));
                    return true;
                  });
                }

                if (yield* checkLaunchTokenRisk()) return true;
                rawDecisions.push({
                  action: "ENTER",
                  poolAddress,
                  // Static formula (confBoost 0 — launch keeps no momentum
                  // vote), but provenance-aware: launch pools are datapi in
                  // practice, yet a modeled ratio must never vote here.
                  confidence: entryConfidenceForMetrics(metrics, { confBoost: 0 }),
                  reasoning: `Launch: launch-gated hot pool — time-boxed entry, $${finalLaunchSizeUsd.toFixed(0)}${mintCapResult.tag}${solBidReasonTag}`,
                  positionSizeUsd: finalLaunchSizeUsd,
                  positionMode: "launch",
                  // Lane-local deposit shape (LAUNCH_ENTRY_STRATEGY_TYPE,
                  // defaulting to the global ENTRY_STRATEGY_TYPE): the
                  // execution tail honors per-decision specs, so launch
                  // runners can run a different curve than the normal lane
                  // in the same process. Research lane forces flat spot.
                  entryStrategySpec: solBidResearch
                    ? "spot"
                    : resolveEntryStrategySpec(
                        config.launchEntryStrategyType ?? config.entryStrategyType,
                        volatilityStddev,
                        config.volatilityExitStddev,
                        netDriftBins,
                      ),
                });
                // Consume the ENTER slot: the launch branch pushed the
                // decision, so the normal ENTER below must not duplicate.
                return true;
              }
            }
          });
        }

        // ── Normal ENTER ─────────────────────────────────────────
        // Standard fee-harvesting entry: allocation, idle-redeploy capture,
        // token-risk overlay, take-profit ladder, ENTER push.
        // Idle-redeploy capture: a fully-vetted pool stays deployable for the
        // redeploy pass (second position or risk-tail rejection). Launch pools
        // are EXCLUDED — the redeploy pass emits STANDARD decisions.
        function redeployLegsTokenRiskClean(): Effect.Effect<boolean, never> {
          return Effect.gen(function* () {
            if (!tokenRiskScreeningEnabled(config)) return true;
            const redeployLegRisks = yield* Effect.promise(() =>
              consultTokenRisks([pool.tokenX, pool.tokenY], config),
            );
            for (const legMint of [pool.tokenX, pool.tokenY]) {
              const legSignal = redeployLegRisks.get(legMint);
              if (
                legSignal !== undefined &&
                (legSignal.isSus ||
                  legSignal.goPlusHardRisk != null ||
                  legSignal.organicScoreLabel === "low")
              ) {
                return false;
              }
            }
            return true;
          });
        }

        function captureIdleRedeployCandidate(
          normalEntrySizeUsd: number,
        ): Effect.Effect<void, never> {
          if (!config.idleRedeployEnabled) return Effect.void;
          return Effect.gen(function* () {
            const redeployTokenRiskClean = yield* redeployLegsTokenRiskClean();
            if (redeployTokenRiskClean && !isLaunchPool) {
              // Launch pools are EXCLUDED from the idle-redeploy queue:
              // the redeploy pass emits a STANDARD decision (no
              // positionMode: "launch"), so a redeploy entry would carry
              // neither the launch timebox/decay/drawdown protection
              // nor the runner dip shape. The launch lane's own ENTER
              // branch owns launch entries.
              idleRedeployCandidates.push({
                poolAddress,
                pool,
                metrics,
                entryScore: enterCandidate.entryScore ?? 0,
                feeIlRatio,
                normalEntrySizeUsd,
                volatilityStddev,
                netDriftBins,
                taAthProximity: poolTaSignal?.athProximity ?? null,
                taAtSupport: poolTaSignal?.atSupport ?? false,
                taDip: poolTaDip,
              });
            }
          });
        }

        function parseTpRearmStamp(raw: string | null): number | null {
          if (raw === null || raw === "") return null;
          const parsed = Number(raw);
          return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
        }

        function loadTpRearmPlan(): Effect.Effect<ReturnType<typeof planTpRearm>, never> {
          if (config.tpRearmEnabled !== true) return Effect.succeed(null);
          return Effect.gen(function* () {
            const raw = yield* db
              .getMetadata(`tp_rearm:${poolAddress}`)
              .pipe(Effect.catch(() => Effect.succeed(null)));
            return planTpRearm({
              rearmAtMs: parseTpRearmStamp(raw),
              nowMs: Date.now(),
              windowMs: numberOrDefault(config.tpRearmWindowMs, 3_600_000),
              binStep: pool.binStep,
              dipPct: numberOrDefault(config.tpRearmDipPct, 0.03),
              halfWidthBins: rangeHalfWidth,
            });
          });
        }

        function evaluateNormalEnter(enterGateRejected: boolean): Effect.Effect<boolean, never> {
          if (enterGateRejected) return Effect.succeed(true);
          // Paper-only SOL deep-bid research profile: only the research
          // launch/runner lane may open positions; the normal lane stays
          // silent so the isolated research book never mixes strategies.
          if (solBidResearch) return Effect.succeed(true);
          let tpRearmPlan: ReturnType<typeof planTpRearm> = null;
          // Final normal ENTER push (sized + vetted): builds the decision in
          // statements so TA shape/dip fields attach only when present.
          function pushNormalEnterDecision(args: {
            readonly positionSizeUsd: number;
            readonly halved: boolean;
            readonly stress: number;
            readonly tpLadder: ReturnType<typeof resolveNormalEnterTpLadder>;
            readonly supportRangePlan: SupportRangePlan | null;
          }): void {
            const supportRangePlan = args.supportRangePlan;
            const baseReasoning = args.halved
              ? `Strong pool: Fee/IL ${feeIlRatio.toFixed(2)}, auth ${volumeAuth.toFixed(2)}, TVL ${pool.tvlUsd.toFixed(0)} [systemOne-stress-halve stress=${args.stress.toFixed(2)}]`
              : `Strong pool: Fee/IL ${feeIlRatio.toFixed(2)}, auth ${volumeAuth.toFixed(2)}, TVL ${pool.tvlUsd.toFixed(0)}`;
            const reasoning =
              baseReasoning +
              normalEntryRangeReasonSuffix(supportRangePlan, poolTaDip, tpRearmPlan);
            const decision: AgentDecision = {
              action: "ENTER",
              poolAddress,
              // Momentum boost: positive drift earns up to
              // ENTRY_MOMENTUM_CONF_BOOST on the static base confidence
              // (negative → 0), still capped at 0.85. Runner/launch lanes
              // keep the static formula — this is the normal lane only.
              // momentumMetrics (netDriftBins stamped): computeMetrics never
              // stamps drift, so raw metrics would silently zero the boost.
              confidence: resolveNormalEntryConfidence(
                momentumMetrics,
                config.entryMomentumReferenceBins,
                config.entryMomentumConfBoost,
              ),
              reasoning,
              positionSizeUsd: args.positionSizeUsd,
              ...resolveTpLadderSpread(args.tpLadder),
            };
            if (poolTaSignal !== null && config.entryStrategyType === "auto") {
              decision.entryStrategySpec = resolveEntryStrategySpec(
                config.entryStrategyType,
                volatilityStddev,
                config.volatilityExitStddev,
                netDriftBins,
                poolTaSignal,
                config.taAthBidaskThreshold,
              );
            }
            applyNormalEntryRangeFields(decision, supportRangePlan, poolTaDip, tpRearmPlan);
            rawDecisions.push(decision);
          }

          function normalEntrySizeUsdForSlots(remainingSlots: number): number {
            if (config.entrySizingMode !== "slot-aware") {
              return computeEntrySizeUsd({
                walletBalanceUsd,
                tvlUsd: pool.tvlUsd,
                maxSizeUsd: maxEntrySizeUsdFor(portfolioValueUsd),
                floorUsd: entrySizeFloorUsd,
                walletFraction: config.entrySizeWalletFraction,
                tvlFraction: config.entrySizeTvlFraction,
              });
            }
            const currentPoolExposureUsd = openPositions
              .filter((p) => p.poolAddress === poolAddress)
              .reduce((sum, p) => sum + p.currentValueUsd, 0);
            const gasReserveUsd = config.paperTrading
              ? 0
              : (Number(solGasReserveLamports) / 1e9) *
                effectiveSolPriceUsd(entrySolPriceUsd, config.solPriceUsd);
            return computeSlotAwareEntrySizeUsd({
              walletBalanceUsd,
              gasReserveUsd,
              remainingSlots,
              minTicketUsd: minEntrySizeUsdFor(portfolioValueUsd),
              maxEntryUsd: maxEntrySizeUsdFor(portfolioValueUsd),
              maxPoolAllocationUsd: Math.max(
                0,
                portfolioValueUsd * config.maxPerPoolAllocationPct - currentPoolExposureUsd,
              ),
              poolTvlUsd: pool.tvlUsd,
              tvlFraction: config.entrySizeTvlFraction,
            });
          }

          function proposedNormalEntrySizeUsd(): number {
            return normalEntrySizeUsdForSlots(
              Math.max(0, (config.maxOpenPositions ?? 3) - trackedPositions.size),
            );
          }

          function proposedNormalRotationSizeUsd(): number {
            // The incumbent EXIT frees exactly one slot, so a globally-full book
            // sizes the replacement against that freed slot (slot-aware mode
            // returns 0 when remainingSlots = 0 and would otherwise block rotation).
            return normalEntrySizeUsdForSlots(
              Math.max(1, (config.maxOpenPositions ?? 3) - trackedPositions.size + 1),
            );
          }

          function timeInRangePctForPosition(position: PositionRecord): number {
            const realized = resolvePositionRealizedTimeInRangePct(position.positionId);
            if (realized !== null) return realized;
            const series = binHistory.get(position.poolAddress) ?? [];
            const halfWidth = Math.max(
              1,
              Math.floor((position.upperBinId - position.lowerBinId) / 2),
            );
            return resolveEmpiricalTimeInRangePct(series, halfWidth);
          }

          interface NormalRotationVetting {
            readonly vetted: boolean;
            readonly candidateTimeInRangePct: number;
          }

          // Normal-lane challenger vetting (expected-profit + token-risk gates).
          function normalCandidateRotationVetted(
            sizeUsd: number,
          ): Effect.Effect<NormalRotationVetting, never> {
            return Effect.gen(function* () {
              const dailyFeesUsd = resolveEnterDailyFeesUsd(
                datapiStats,
                pool.tvlUsd,
                pool.statsSource,
                pool.fees24hUsd,
              );
              if (dailyFeesUsd == null) return { vetted: false, candidateTimeInRangePct: 0 };
              const supportRangePlan = yield* resolveSupportRangePlanForPool();
              const expectedProfitHalfWidthBins = expectedProfitRangeHalfWidth(
                supportRangePlan,
                rangeHalfWidth,
              );
              const candidateTimeInRangePct = resolveEmpiricalTimeInRangePct(
                recentBins,
                expectedProfitHalfWidthBins,
              );
              const expected = expectedEnterProfitUsd({
                dailyFeesUsd,
                positionSizeUsd: sizeUsd,
                poolTvlUsd: pool.tvlUsd,
                rangeHalfWidthBins: expectedProfitHalfWidthBins,
                binStep: pool.binStep,
                volatilityStddev,
                holdingDays: resolveExpectedProfitHoldingDays(config),
                swapCostPct: config.runnerSwapCostPct,
                harvestCostUsd: config.feeCaptureHarvestCostUsd,
                conversionCostPct: config.feeCaptureConversionCostPct,
                txCostUsd: config.harvestTxCostUsdEst,
                timeInRangePct: candidateTimeInRangePct,
              });
              if (expected == null || expected <= microSol.expectedProfitMinNetUsd) {
                return { vetted: false, candidateTimeInRangePct };
              }
              if (!tokenRiskScreeningEnabled(config)) {
                return { vetted: true, candidateTimeInRangePct };
              }
              const enterRisk = yield* Effect.promise(() =>
                consultTokenRisks([pool.tokenX, pool.tokenY], config),
              );
              const riskReasons = [
                resolveLegRiskReason(enterRisk, pool.tokenX, pool.tokenXSymbol),
                resolveLegRiskReason(enterRisk, pool.tokenY, pool.tokenYSymbol),
              ].filter((reason): reason is string => reason !== null);
              return { vetted: riskReasons.length === 0, candidateTimeInRangePct };
            });
          }

          // Which normal holder to evict and whether the candidate clears the
          // configured NET-APR multiple; null when no rotation should fire.
          function resolveNormalRotationPlan(
            proposedSizeUsd: number,
            candidateTimeInRangePct: number,
          ) {
            const normalIncumbents = Array.from(trackedPositions.values()).filter(
              (position) => !position.positionMode,
            );
            if (normalIncumbents.length === 0) return null;
            const candidatePoolExposureUsd = Array.from(trackedPositions.values())
              .filter((position) => position.poolAddress === poolAddress)
              .reduce((sum, position) => sum + Math.max(position.currentValueUsd, 0), 0);
            const perPoolHeadroomUsd = Math.max(
              portfolioValueUsd * config.maxPerPoolAllocationPct - candidatePoolExposureUsd,
              0,
            );
            const candidateSizeUsd = Math.min(proposedSizeUsd, perPoolHeadroomUsd);
            if (!(candidateSizeUsd > 0)) return null;
            const rotationCosts = resolveRotationCosts(
              config.feeCaptureHarvestCostUsd,
              config.feeCaptureConversionCostPct,
              config.minYieldExitAgeMs,
            );
            const incumbentNetAprs = incumbentNetAprByPositionId(
              trackedPositions.values(),
              poolAddress,
              poolFeeAprByAddress,
              rotationCosts.harvestCostUsd,
              rotationCosts.conversionCostPct,
              timeInRangePctForPosition,
            );
            const worst = lowestAprHeldPosition(
              normalIncumbents.map((position) => ({
                positionId: position.positionId,
                poolAddress: position.poolAddress,
                openedAt: position.timestamp,
              })),
              poolFeeAprByAddress,
              poolAddress,
              {
                minAgeMs: rotationCosts.minAgeMs,
                nowMs: Date.now(),
                selectionScoreByPositionId: incumbentNetAprs,
              },
            );
            if (!worst) return null;
            const shareEstimate = pool.tvlUsd > 0 ? Math.min(candidateSizeUsd / pool.tvlUsd, 1) : 0;
            const candidateNetApr = runnerNetAprPct({
              grossAprPct: poolFeeAprPct,
              poolTvlUsd: pool.tvlUsd,
              shareEstimate,
              harvestCostUsd: rotationCosts.harvestCostUsd,
              conversionCostPct: rotationCosts.conversionCostPct,
              positionSizeUsd: candidateSizeUsd,
              timeInRangePct: candidateTimeInRangePct,
            });
            const rotationAprMult = config.normalLaneRotationAprMult ?? 3;
            const worstTarget = {
              positionId: worst.positionId,
              poolAddress: worst.poolAddress,
              feeAprPct: worst.feeAprPct,
              tvlUsd: worst.tvlUsd,
            };
            if (!shouldRotate(candidateNetApr, worstTarget, rotationAprMult)) return null;
            return {
              worst,
              candidateSizeUsd,
              candidateNetApr,
              candidateTimeInRangePct,
              rotationAprMult,
              rotationCosts,
              requiredNetAprPct: worst.feeAprPct * rotationAprMult,
            };
          }

          function maybeRotateForNormalCandidate(
            portfolioFull: boolean,
            proposedSizeUsd: number,
          ): Effect.Effect<void, never> {
            if (
              !portfolioFull ||
              config.normalLaneRotationEnabled !== true ||
              pool.statsSource !== "datapi" ||
              !(poolFeeAprPct > 0)
            ) {
              return Effect.void;
            }
            return Effect.gen(function* () {
              // Rotation is a full replacement decision: vet the candidate with
              // the same final normal-lane gates (expected profit + token risk)
              // before evicting a real position.
              const vetting = yield* normalCandidateRotationVetted(proposedSizeUsd);
              if (!vetting.vetted) return;
              const plan = resolveNormalRotationPlan(
                proposedSizeUsd,
                vetting.candidateTimeInRangePct,
              );
              if (plan === null) return;
              rawDecisions.push({
                action: "EXIT",
                poolAddress: plan.worst.poolAddress,
                positionId: plan.worst.positionId,
                confidence: 1,
                reasoning: taggedExitReason(
                  "rotation",
                  `normal candidate net ${plan.candidateNetApr.toFixed(0)}% APR >= ${plan.rotationAprMult.toFixed(0)}x held net ${plan.worst.feeAprPct.toFixed(0)}%`,
                ),
              });
              yield* db
                .setMetadata(
                  `rotarm:${plan.worst.poolAddress}`,
                  JSON.stringify({
                    runner: poolAddress,
                    at: Date.now(),
                    apr: poolFeeAprPct,
                    kind: "normal",
                    requiredNetAprPct: plan.requiredNetAprPct,
                    challengerSizeUsd: plan.candidateSizeUsd,
                    harvestCostUsd: plan.rotationCosts.harvestCostUsd,
                    conversionCostPct: plan.rotationCosts.conversionCostPct,
                    timeInRangePct: plan.candidateTimeInRangePct,
                  }),
                )
                .pipe(Effect.catch(() => Effect.void));
            });
          }

          function maybeRotateNormalAtLaneCap(): Effect.Effect<void, never> {
            if (config.normalLaneRotationEnabled !== true) return Effect.void;
            if (trackedPositions.size < (config.maxOpenPositions ?? 3)) return Effect.void;
            const rotationProposedSizeUsd = proposedNormalRotationSizeUsd();
            return maybeRotateForNormalCandidate(true, rotationProposedSizeUsd);
          }

          function maybeRotateNormalOnAllocationRejection(
            allocationReason: string,
            proposedSizeUsd: number,
          ): Effect.Effect<void, never> {
            if (config.normalLaneRotationEnabled !== true) return Effect.void;
            if (!allocationReason.startsWith("Max open positions reached")) return Effect.void;
            const rotationSizeUsd =
              proposedSizeUsd > 0 ? proposedSizeUsd : proposedNormalRotationSizeUsd();
            return maybeRotateForNormalCandidate(true, rotationSizeUsd);
          }

          function checkNormalRangeWidthGate(halfWidthBins: number): Effect.Effect<boolean, never> {
            return Effect.gen(function* () {
              const gate = rangeWidthGateCheck({
                binStep: pool.binStep,
                halfWidthBins,
                minRangeHalfWidthPct: config.minRangeHalfWidthPct,
              });
              if (gate.ok) return false;
              const reason =
                gate.reason ??
                `[range-width] resolved half-width ${halfWidthBins} bins below MIN_RANGE_HALF_WIDTH_PCT ${config.minRangeHalfWidthPct}% — ENTER skipped`;
              console.info(reason, { pool: poolAddress });
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: reason,
                  metrics,
                  riskResult: { approved: false, reason },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            });
          }

          function checkNormalLaneCap(): Effect.Effect<boolean, never> {
            return Effect.gen(function* () {
              // Normal-lane sub-cap (AX-I, Lean lane_cap_allows): reserves
              // global slots for launch/fallen-angel/hot lanes. 0 = unlimited.
              const normalLaneCap = config.normalLaneMaxOpenPositions ?? 0;
              if (normalLaneCap <= 0) return false;
              const openNormal = Array.from(trackedPositions.values()).filter(
                (p) => !p.positionMode,
              ).length;
              if (laneCapAllows(openNormal, normalLaneCap)) return false;
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: `[lane-cap] normal lane at cap ${normalLaneCap} (${openNormal} open) — NORMAL_LANE_MAX_OPEN_POSITIONS reached; launch/fallen-angel/hot lanes unaffected`,
                  metrics,
                  riskResult: {
                    approved: false,
                    reason: `[lane-cap] normal lane ${openNormal}/${normalLaneCap}`,
                  },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* maybeRotateNormalAtLaneCap();
              return true;
            });
          }

          return Effect.gen(function* () {
            tpRearmPlan = yield* loadTpRearmPlan();
            if (yield* checkNormalLaneCap()) return true;
            const proposedSizeUsd = proposedNormalEntrySizeUsd();
            // Dust-floor early skip: sizing returned below the entry floor
            // (wallet/TVL shares too small) — name THIS reason instead of
            // letting allocation mislabel it "proposed $0 rounds to zero",
            // and skip its warning-memory upsert (transient wallet state,
            // not a pattern). Audit row only.
            if (proposedSizeUsd < entrySizeFloorUsd) {
              // Slot-aware sizing returns 0 when the global open-position cap
              // is full; give normal-lane rotation its chance before treating
              // the zero size as a dust-floor skip.
              yield* maybeRotateNormalAtLaneCap();
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: `[entry-size] proposed size $${proposedSizeUsd.toFixed(2)} below $${entrySizeFloorUsd} floor — wallet/TVL shares cannot fund a dust entry`,
                  metrics,
                  riskResult: {
                    approved: false,
                    reason: `[entry-size] proposed $${proposedSizeUsd.toFixed(2)} < floor $${entrySizeFloorUsd}`,
                  },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            }

            // F5: per-pool allocation cap — aggregate across the pool's
            // positions so stacked exposure can't dominate the portfolio.
            const allocation = evaluatePerPoolAllocation({
              proposedDepositUsd: proposedSizeUsd,
              portfolioValueUsd,
              openPositions,
              maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
              maxOpenPositions: config.maxOpenPositions,
              poolAddress,
              maxPositionsPerPool: config.maxPositionsPerPool,
            });
            if (!allocation.approved) {
              console.info(`[alloc-gate] Skipping ENTER ${poolAddress} — ${allocation.reason}`);
              yield* memory
                .upsert({
                  category: "pattern",
                  content: `Allocation gate skipped ENTER on ${poolAddress}: ${allocation.reason}`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: `[alloc-gate] ${allocation.reason}`,
                  metrics,
                  riskResult: { approved: false, reason: `[alloc-gate] ${allocation.reason}` },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              // Normal-lane slot rotation: only when the block is the global
              // open-position cap (not a same-pool cap/headroom rejection), so
              // a better normal candidate can replace the worst normal
              // incumbent instead of being skipped. The candidate is vetted
              // inside the helper before any EXIT is emitted.
              yield* maybeRotateNormalOnAllocationRejection(allocation.reason, proposedSizeUsd);
              // Idle-redeploy capture: candidate conditions + score passed
              // but allocation has no headroom (typically MAX_OPEN_POSITIONS
              // reached — a slot can free mid-cycle when a LATER pool exits).
              // The redeploy pass does NOT re-run token-risk (pool screening
              // stands as decided in-pool), so the capture-time consult inside
              // captureIdleRedeployCandidate is the sole risk gate for redeploy
              // candidates — it stays. Capture early-returns when
              // IDLE_REDEPLOY_ENABLED is false (default), so alloc-gate skips
              // consult nothing unless redeploy is explicitly enabled.
              yield* captureIdleRedeployCandidate(proposedSizeUsd);
              return true;
            } else {
              // [token-risk] ENTER gate (Wave 18): Jupiter advisory overlay —
              // the FINAL ENTER gate. Runs only AFTER every local predicate and
              // the allocation cap have passed, so an allocation-dead pool (no
              // headroom, or MAX_OPEN_POSITIONS reached) never pays the Jupiter
              // round-trip — when Jupiter is down that was up to a 10s serial
              // timeout per allocation-dead pool per cycle. Blocks entry when
              // either leg carries a hard-risk signal — Jupiter isSus
              // (aggregated RugCheck+Blockaid) or a "low" organic score.
              // Advisory and fail-open: unknown, disabled or failed signals
              // never block entry. Audit-reason precedence: allocation
              // rejections log alloc-gate and consult nothing; token-risk
              // rejections only fire for candidates that survived every local
              // gate. Reuses the per-cycle token-risk cache, so a second
              // consult costs no network call when the screening seam already
              // fetched these mints.
              function checkNormalEnterTokenRisk(): Effect.Effect<boolean, never> {
                return Effect.gen(function* () {
                  if (!tokenRiskScreeningEnabled(config)) return false;
                  const enterRisk = yield* Effect.promise(() =>
                    consultTokenRisks([pool.tokenX, pool.tokenY], config),
                  );
                  const riskReasons = [
                    resolveLegRiskReason(enterRisk, pool.tokenX, pool.tokenXSymbol),
                    resolveLegRiskReason(enterRisk, pool.tokenY, pool.tokenYSymbol),
                  ].filter((reason): reason is string => reason !== null);
                  if (riskReasons.length === 0) return false;
                  yield* audit
                    .recordDecision({
                      timestamp: Date.now(),
                      cycleId,
                      poolAddress,
                      action: "ENTER",
                      confidence: 0,
                      reasoning: `[token-risk] ${riskReasons.join("; ")} — ENTER blocked`,
                      metrics,
                      riskResult: {
                        approved: false,
                        reason: `[token-risk] ${riskReasons.join("; ")}`,
                      },
                      executed: false,
                      paperTrading: config.paperTrading,
                    })
                    .pipe(Effect.catch(() => Effect.void));
                  return true;
                });
              }
              if (yield* checkNormalEnterTokenRisk()) return true;
              // Resolve the support-range geometry BEFORE expected-profit so
              // that gate prices the range that will actually be submitted
              // (wider/anchored bands dilute fee share and change churn math);
              // null plan keeps the symmetric rangeHalfWidth fallback.
              const supportRangePlan = yield* resolveSupportRangePlanForPool();
              const expectedProfitHalfWidthBins = expectedProfitRangeHalfWidth(
                supportRangePlan,
                rangeHalfWidth,
              );
              if (supportRangePlan !== null) {
                logger.info("[support-range] resolved asymmetric entry range", {
                  pool: poolAddress,
                  lowerBinId: supportRangePlan.lowerBinId,
                  upperBinId: supportRangePlan.upperBinId,
                  reason: supportRangePlan.reason,
                  targetLowerPct: supportRangePlan.targetLowerPct,
                  actualLowerDropPct: supportRangePlan.actualLowerDropPct,
                  actualUpperRisePct: supportRangePlan.actualUpperRisePct,
                  supportLevel: supportRangePlan.supportLevel,
                  supportSource: supportRangePlan.supportSource,
                  extendedPeak: supportRangePlan.extendedPeak,
                  widthClamped: supportRangePlan.widthClamped,
                  allocation: supportRangePlan.allocation,
                });
              }
              // Geometric total-width gate (MIN_RANGE_HALF_WIDTH_PCT): the
              // Meteora 70-bin single-position cap can truncate a requested
              // coverage floor on fine-binStep pools — skip audited instead
              // of silently entering an ultra-tight range.
              if (yield* checkNormalRangeWidthGate(expectedProfitHalfWidthBins)) return true;
              // [expected-profit] normal-lane ENTER must cover a full round
              // trip (entry + exit swaps and txs) over the intended holding
              // period out of STABLE fees — the minimum across Data API
              // fee/TVL windows, so a lone 24h spike never qualifies — after
              // the same churn/IL/harvest costs the runner lane charges.
              // Measured fees only; fail open when unmeasurable so heuristic
              // pools keep their existing gates.
              // A measured zero is rejectable (zero income never covers
              // costs); only unmeasurable fees fail open.
              function checkExpectedProfit(positionSizeUsd: number): Effect.Effect<boolean, never> {
                return Effect.gen(function* () {
                  if (!(positionSizeUsd > 0)) return false;
                  const dailyFeesUsd = resolveEnterDailyFeesUsd(
                    datapiStats,
                    pool.tvlUsd,
                    pool.statsSource,
                    pool.fees24hUsd,
                  );
                  if (dailyFeesUsd == null) return false;
                  // Intended holding period: no earlier than the first
                  // planned reshape (rebalance interval) or economic-exit
                  // maturity — whichever is later. Positions are built to
                  // hold days; a 4h-minimum hold can never amortize a trip.
                  // EXPECTED_PROFIT_HOLDING_MS overrides the proxy with a
                  // measured hold for paper A/B calibration: age-free exits
                  // (TA/trailing) close positions far earlier than the proxy
                  // assumes, and pricing 12h of fees for a 0.9h hold admits
                  // pools that mathematically cannot break even.
                  const holdingDays =
                    (config.expectedProfitHoldingMs != null && config.expectedProfitHoldingMs > 0
                      ? config.expectedProfitHoldingMs
                      : Math.max(
                          config.minYieldExitAgeMs ?? 43_200_000,
                          config.minRebalanceIntervalMs ?? 86_400_000,
                        )) / DAY_MS;
                  const expectedTimeInRangePct = resolveEmpiricalTimeInRangePct(
                    recentBins,
                    expectedProfitHalfWidthBins,
                  );
                  const expected = expectedEnterProfitUsd({
                    dailyFeesUsd,
                    positionSizeUsd,
                    poolTvlUsd: pool.tvlUsd,
                    rangeHalfWidthBins: expectedProfitHalfWidthBins,
                    binStep: pool.binStep,
                    volatilityStddev,
                    holdingDays,
                    swapCostPct: config.runnerSwapCostPct,
                    harvestCostUsd: config.feeCaptureHarvestCostUsd,
                    conversionCostPct: config.feeCaptureConversionCostPct,
                    txCostUsd: config.harvestTxCostUsdEst,
                    timeInRangePct: expectedTimeInRangePct,
                  });
                  if (expected == null || expected > microSol.expectedProfitMinNetUsd) {
                    return false;
                  }
                  yield* audit
                    .recordDecision({
                      timestamp: Date.now(),
                      cycleId,
                      poolAddress,
                      action: "ENTER",
                      confidence: 0,
                      reasoning: `[expected-profit] expected net $${expected.toFixed(2)} over ${(holdingDays * 24).toFixed(1)}h holding period (stable fees $${dailyFeesUsd.toFixed(2)}/day, size $${positionSizeUsd.toFixed(0)}) — fees do not cover entry/exit costs`,
                      metrics,
                      riskResult: {
                        approved: false,
                        reason: `[expected-profit] net $${expected.toFixed(2)} <= $0 over holding period`,
                      },
                      executed: false,
                      paperTrading: config.paperTrading,
                    })
                    .pipe(Effect.catch(() => Effect.void));
                  return true;
                });
              }

              // Paper-only SystemOne stress soft gate: halve (never veto) the normal
              // ENTER when stress >= threshold. Expected-profit runs on the
              // FULL size first (profit math must not see a halved size that
              // passes costs the full size would fail); the halve applies
              // after, floored at ENTRY_SIZE_FLOOR_USD. Flag-gated, paper
              // only, normal lane only; fail-open on !ok/null stress. A-tune→
              // B-validate: stress>=0.35 kept PF 3.53 vs base 1.74 (split B).
              // Fresh re-consult when the shadow verdict came from cache: the
              // halve is the ONLY behavioral consumer, so it alone gets
              // today's inputs (a stress crossing inside the TTL window flips
              // the halve exactly as a fresh shadow consult would). Fail-open:
              // a failed re-consult keeps the cached verdict, never blocks.
              const enterSize = yield* resolveNormalEnterSize({
                poolAddress,
                pool,
                metrics,
                volatilityStddev,
                netDriftBins,
                recentBinCount: recentBins.length,
                fullSizeUsd: allocation.adjustedDepositUsd,
                systemOneConsult,
                systemOneJudgments,
                paperTrading: config.paperTrading,
                halveEnabled: config.systemOneStressHalveEnabled,
                threshold: config.systemOneStressHalveThreshold ?? 0.35,
                cloudflareAccountId: config.cloudflareAccountId,
                cloudflareApiToken: config.cloudflareApiToken,
                systemOneTimeoutMs: config.systemOneTimeoutMs,
                minSizeUsd: entrySizeFloorUsd,
                checkExpectedProfit,
              });
              if (enterSize === null) return true;
              const positionSizeUsd = enterSize.positionSizeUsd;
              // Halved sizes carry the [systemone-stress-halve] reasoning tag below —
              // no separate log branch (keeps the generator under the
              // complexity gate; the audit record is the observability).
              // Normal-lane take-profit (winrate fix): when enabled, every
              // normal ENTER carries a single-rung TP ladder at
              // TAKE_PROFIT_PCT above entry; the invalidation leg uses the
              // existing trailing-stop pct (the normal lane's downside rule).
              const tpLadder = resolveNormalEnterTpLadder(
                pool.currentPrice,
                config.takeProfitEnabled,
                config.takeProfitPct,
                config.trailingStopPct,
              );
              pushNormalEnterDecision({
                positionSizeUsd,
                halved: enterSize.halved,
                stress: enterSize.stress,
                tpLadder,
                supportRangePlan,
              });
              // Idle-redeploy capture: the pool passed every in-slot gate
              // (conditions, score, allocation, token-risk), so it is a
              // fully-vetted candidate whether or not this ENTER executes
              // — a second position on the same pool (Wave 10) or a
              // risk-tail rejection both leave idle capital deployable.
              yield* captureIdleRedeployCandidate(positionSizeUsd);
            }
            return true;
          });
        }

        function evaluateLaunchEnter(
          enterGateRejected: boolean,
          isLaunchPool: boolean,
          openLaunchPositions: number,
          launchMaxOpenPositions: number,
        ): Effect.Effect<boolean, never> {
          if (enterGateRejected) return Effect.succeed(true);
          return Effect.gen(function* () {
            const gatesRejected = yield* checkLaunchGates(
              isLaunchPool,
              openLaunchPositions,
              launchMaxOpenPositions,
            );
            if (gatesRejected) return true;
            if (!isLaunchPool) return false;
            return yield* dispatchLaunchEnter();
          });
        }

        const openLaunchPositions = Array.from(trackedPositions.values()).filter(
          (p) => p.positionMode === "launch",
        ).length;
        const launchMaxOpenPositions = config.launchMaxOpenPositions ?? 3;
        const isLaunchPool =
          (config.launchScanEnabled === true &&
            config.launchExecutionEnabled === true &&
            launchScanPools.has(poolAddress)) ||
          isMarketRunner(poolAddress);
        enterGateRejected = yield* evaluateLaunchEnter(
          enterGateRejected,
          isLaunchPool,
          openLaunchPositions,
          launchMaxOpenPositions,
        );

        enterGateRejected = yield* evaluateNormalEnter(enterGateRejected);
      }

      yield* runIdleRedeploySite();

      // An empty hold needs no short-circuit: the tail below iterates
      // rawDecisions and yields [] when there is nothing to decide.
      yield* pushDefaultHold(enterGateRejected);

      // ── Per-decision tail: overlay → supervised → risk → execution → audit.
      // Decisions run sequentially so a queued proposal consumed by one
      // decision is gone for the next, and so executions mutate tracking in
      // a deterministic order (per-position decisions first, ENTER last).
      const finalDecisions: AgentDecision[] = [];
      const entryPrep = yield* EntryPrepService;

      // Resolve the deposit distribution for entries: a concrete configured
      // shape is used as-is; `auto` picks per pool from the recent volatility
      // regime (see recommendStrategy). `spot` is the default.
      const entryStrategySpec: EntryStrategySpec = resolveEntryStrategySpec(
        config.entryStrategyType,
        volatilityStddev,
        config.volatilityExitStddev,
        netDriftBins,
      );

      // Supervised proposal resolve: latest approved DB-queue proposal for
      // this pool (autonomous mode never consults proposals).
      function resolveQueuedProposal(now: number): Effect.Effect<AgentProposal | null, never> {
        return Effect.gen(function* () {
          if (config.agentProposalMode !== "supervised") return null;
          // SAFETY: the catch fallback is an empty list satisfying ReadonlyArray<AgentProposal>.
          const proposals = yield* db
            .listProposals({ poolAddress, statuses: ["approved"] })
            .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<AgentProposal>)));
          const found =
            findPendingProposal(proposals, poolAddress, config.agentProposalStaleMs, now) ?? null;
          return found !== null && cycleAppliedProposalIds.has(found.proposalId) ? null : found;
        });
      }

      // Proposal apply: validate an adopted proposal and apply its adjustment.
      function applyDecisionProposal(
        decision: AgentDecision,
        agentProposal: AgentProposal,
        now: number,
      ): Effect.Effect<
        {
          decision: AgentDecision;
          preApplyDecision: AgentDecision | undefined;
          proposalValidated: boolean;
          appliedAgentProposal: boolean;
          appliedQueuedProposalId: string | undefined;
        },
        never
      > {
        return Effect.gen(function* () {
          let current = decision;
          let preApplyDecision: AgentDecision | undefined;
          let proposalValidated = false;
          let appliedAgentProposal = false;
          let appliedQueuedProposalId: string | undefined;

          // Supervised commit: apply the validated adjustment.
          function commitProposalAdjustment(
            adjustedDecision: AgentDecision,
          ): Effect.Effect<void, never> {
            return Effect.gen(function* () {
              logger.info("Agent proposal applied", {
                pool: poolAddress,
                from: decision.action,
                to: adjustedDecision.action,
              });
              preApplyDecision = decision;
              const originalAction = decision.action;
              const deterministicReasoning = decision.reasoning;
              // Preserve the launch lane marker: an advisor that echoes or
              // resizes a launch ENTER must not silently drop positionMode
              // — the launch timebox/decay/drawdown exits key off it.
              current = preserveLaunchMarker(decision, adjustedDecision);
              current = preserveExitReasoning(
                originalAction,
                decision.action,
                deterministicReasoning,
                current,
              );
              // Proposal hard-floor (0.2.27): a proposal-applied ENTER must
              // not bypass the engine's deterministic hard rejections. The
              // harness (full/supervised) may only operate WITHIN the same
              // safety envelope the deterministic chain enforces — it can
              // downgrade, resize, or echo, but it cannot enter a pool the
              // engine would hard-reject (drift, fee/IL, launch drift).
              // Re-run the same predicates against the ADJUSTED decision;
              // any hit forces HOLD with an audited reason.
              if (decision.action === "ENTER") {
                const hardRejectReason =
                  feeIlHardFloorReason(
                    config.ilProtectionEnabled,
                    hasMeasuredFees(metrics),
                    feeIlRatio,
                    config.minFeeIlRatio,
                  ) ??
                  driftHardFloorReason(
                    launchScanPools.has(poolAddress),
                    isMarketRunner(poolAddress),
                    netDriftBins,
                    config.marketScanMaxNegativeDriftBins,
                  ) ??
                  launchDriftHardFloorReason(
                    config.launchScanEnabled,
                    netDriftBins,
                    config.marketScanRunnerMinDriftBins,
                  );
                if (hardRejectReason !== null) {
                  logger.warn("Agent proposal ENTER blocked by hard floor — forcing HOLD", {
                    pool: poolAddress,
                    reason: hardRejectReason,
                  });
                  yield* audit
                    .recordDecision({
                      timestamp: Date.now(),
                      cycleId,
                      poolAddress,
                      action: "HOLD",
                      confidence: 0,
                      reasoning: `[proposal-hard-floor] ${hardRejectReason} — agent-proposed ENTER overridden to HOLD`,
                      metrics,
                      riskResult: {
                        approved: false,
                        reason: `[proposal-hard-floor] ${hardRejectReason}`,
                      },
                      executed: false,
                      paperTrading: config.paperTrading,
                    })
                    .pipe(Effect.catch(() => Effect.void));
                  current = {
                    action: "HOLD",
                    poolAddress,
                    confidence: 0,
                    reasoning: `[proposal-hard-floor] ${hardRejectReason} — agent-proposed ENTER overridden to HOLD`,
                  };
                }
              }
              proposalValidated = true;
              if (
                decisionChangesExecutableBehavior(
                  preApplyDecision,
                  decision,
                  config.confidenceThreshold,
                )
              ) {
                appliedAgentProposal = true;
              }

              // Queued proposals are retained until execution succeeds (or
              // the applied decision is a non-executing HOLD) so a
              // transient failure can be retried on the next cycle.
              // Deterministic risk denials reject/drop the proposal earlier.
              // No-op echoes still set the id so the queue entry is consumed.
              appliedQueuedProposalId = agentProposal.proposalId;
              cycleAppliedProposalIds.add(agentProposal.proposalId);
            });
          }

          const proposalToEvaluate = buildProposalToEvaluate(
            agentProposal,
            decision.action,
            decision.confidence,
          );
          let validation = evaluateAgentProposal(
            proposalToEvaluate,
            {
              openPositions,
              portfolioValueUsd,
              recentPnlUsd,
              poolAddress,
              originalDecision: decision,
              activeBinId: pool.activeBinId,
            },
            config,
          );

          // Re-run deterministic capital-protection gates for agent REBALANCE
          // so advisors cannot skip min-interval / gas / recovery policy.
          // The gated position is the adjusted decision's target (inherited
          // from the deterministic decision by proposal validation).
          validation = yield* checkProposalRebalanceGates(validation, decision, now);

          function checkProposalRebalanceGates(
            validation: ReturnType<typeof evaluateAgentProposal>,
            decision: AgentDecision,
            now: number,
          ): Effect.Effect<ReturnType<typeof evaluateAgentProposal>, never> {
            return Effect.gen(function* () {
              const gatePos = resolveRebalanceGatePosition(
                validation.adjustedDecision?.positionId,
                decision.positionId,
                trackedPositions,
              );
              if (!(
                validation.valid &&
                validation.adjustedDecision?.action === "REBALANCE" &&
                gatePos !== undefined
              )) {
                return validation;
              }
              const positionCenter = (gatePos.lowerBinId + gatePos.upperBinId) / 2;
              const oorGraceExpired = gatePos.oorCycleCount >= config.oorGracePeriodCycles;
              const recoveryProb = estimateRecoveryProbability(
                recoveryBins,
                Math.abs(pool.activeBinId - positionCenter),
              );
              const positionSharePct = resolvePositionSharePct(
                pool.tvlUsd,
                gatePos.currentValueUsd,
              );
              const positionDailyFeesUsd = rebalanceDailyFeesUsd({
                paperTrading: config.paperTrading,
                feesMeasured: hasMeasuredFees(metrics),
                fees24hUsd: pool.fees24hUsd,
                positionSharePct,
              });
              const capitalGate = evaluateAgentRebalanceCapitalGates({
                now,
                lastRebalanceAt: positionRangeChangedOrOpenedAt(gatePos),
                minRebalanceIntervalMs: config.minRebalanceIntervalMs,
                oorGraceExpired,
                minIntervalFloorMs: config.rebalanceGraceFloorMs ?? 3_600_000,
                rebalanceGasCostSol: config.rebalanceGasCostSol,
                solPriceUsd: effectiveSolPriceUsd(entrySolPriceUsd, config.solPriceUsd),
                positionDailyFeesUsd,
                minDaysOfFeesPaidAhead: config.gasAwareMinDaysOfFeesPaidAhead,
                recoveryProbability: recoveryProb,
                oorRecoveryHoldThreshold: config.oorRecoveryHoldThreshold,
              });
              if (!capitalGate.approved) {
                return { valid: false, reason: capitalGate.reason };
              }
              return validation;
            });
          }

          function recordProposalRejection(reason: string | undefined): Effect.Effect<void, never> {
            return Effect.gen(function* () {
              logger.warn("Agent proposal rejected", {
                pool: poolAddress,
                reason,
              });
              yield* memory
                .upsert({
                  category: "warning",
                  content: `Agent proposal rejected for ${poolAddress}: ${reason}`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* db
                .setProposalStatus(agentProposal.proposalId, "rejected")
                .pipe(Effect.catch(() => Effect.void));
              yield* agentState
                .setAgentPolicy({ lastProposalAt: now })
                .pipe(Effect.catch(() => Effect.void));
            });
          }

          if (validation.valid && validation.adjustedDecision) {
            yield* commitProposalAdjustment(validation.adjustedDecision);
            yield* agentState
              .setAgentPolicy({ lastProposalAt: now })
              .pipe(Effect.catch(() => Effect.void));
          } else {
            yield* recordProposalRejection(validation.reason);
          }
          return {
            decision: current,
            preApplyDecision,
            proposalValidated,
            appliedAgentProposal,
            appliedQueuedProposalId,
          };
        });
      }

      // Supervised mode: hold ENTER/REBALANCE without an approved proposal.
      function checkSupervisedHold(
        decision: AgentDecision,
        appliedQueuedProposalId: string | undefined,
      ): Effect.Effect<AgentDecision, never> {
        return Effect.gen(function* () {
          let current = decision;
          if (
            shouldHoldForSupervisedApproval(
              config.agentProposalMode,
              appliedQueuedProposalId !== undefined,
              decision.action,
            )
          ) {
            logger.info("Supervised mode: holding decision pending approved proposal", {
              pool: poolAddress,
              action: decision.action,
            });
            current = {
              ...decision,
              action: "HOLD",
              reasoning: `Supervised mode: awaiting approved proposal (held ${decision.action}: ${decision.reasoning})`,
            };
          }
          return current;
        });
      }

      // Copy-signal boost: bounded advisory confidence boost (never EXIT).
      function applyCopySignalBoostStep(
        decision: AgentDecision,
      ): Effect.Effect<AgentDecision, never> {
        return Effect.gen(function* () {
          let current = decision;
          const copySignalResult =
            copySignalsOption._tag === "Some"
              ? yield* copySignalsOption.value.getBoost(poolAddress, Date.now())
              : { boost: 0, wallets: [], ignored: 0 };
          if (copySignalResult.boost > 0 && decision.action !== "EXIT") {
            current = applyCopySignalBoost(
              decision,
              copySignalResult,
              config.copySignalsMaxBoost ?? 0.05,
            );
            logger.info("Applied bounded copy-trading signal boost", {
              pool: poolAddress,
              boost: copySignalResult.boost,
              wallets: copySignalResult.wallets.length,
              ignored: copySignalResult.ignored,
              paperTrading: config.paperTrading,
            });
          }
          return current;
        });
      }

      // Risk evaluation: ctx + evaluate + resize + denial (denied skips execution).
      function evaluateDecisionRisk(
        decision: AgentDecision,
        pos: PositionRecord | undefined,
        _appliedAgentProposal: boolean,
        _preApplyDecision: AgentDecision | undefined,
        appliedQueuedProposalId: string | undefined,
      ): Effect.Effect<
        { decision: AgentDecision; riskResult: RiskResult; denied: boolean },
        Error
      > {
        return Effect.gen(function* () {
          // Risk evaluation. HOLD executes nothing, so risk gates are skipped for
          // it — every rejection used to write a 60-day warning memory, and those
          // warnings then suppressed the good-HOLD branch (hasRecentWarning),
          // feeding a self-sustaining spam loop that flooded vector memory.
          const riskCtx = {
            openPositions,
            portfolioValueUsd,
            recentPnlUsd,
            poolAddress: decision.poolAddress,
            activeBinId: pool.activeBinId,
            positionId: decision.positionId,
            rollingRealizedPnlHalted: cycle.rollingRealizedPnlHalted,
          };
          // Issue #148: the wallet safety pause is informational in shadow mode
          // (no-send by design) — it must never block a decision there.
          const pauseBlockReason = safetyPauseBlockReason(
            autonomousExecution?.mode,
            activeSafetyPause,
            decision.action,
          );
          const riskResult: RiskResult =
            pauseBlockReason === null
              ? decision.action === "HOLD"
                ? { approved: true, reason: "HOLD — no execution; risk gates skipped" }
                : risk.evaluate(decision, riskCtx)
              : { approved: false, reason: pauseBlockReason };

          // Apply risk-adjusted position size cap
          if (riskResult.adjustedSizeUsd && decision.action === "ENTER") {
            decision.positionSizeUsd = riskResult.adjustedSizeUsd;
            decision.reasoning += ` (size capped to $${riskResult.adjustedSizeUsd.toFixed(0)})`;
          }

          if (!riskResult.approved) {
            console.warn("Risk engine rejected", {
              reason: riskResult.reason,
              pool: poolAddress,
            });
            yield* alertSvc.sendAlert({
              type: "risk_rejection",
              severity: "warning",
              message: `Risk gate rejected ${decision.action} on ${pool.tokenXSymbol}/${pool.tokenYSymbol}: ${riskResult.reason}`,
              poolAddress: decision.poolAddress,
              ...(pos !== undefined ? { positionId: pos.positionId } : undefined),
              data: { action: decision.action, reason: riskResult.reason },
            });
            yield* audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId,
                poolAddress: decision.poolAddress,
                action: decision.action,
                confidence: decision.confidence,
                reasoning: decision.reasoning,
                metrics,
                riskResult,
                executed: false,
                paperTrading: config.paperTrading,
                positionId: targetPositionId(decision, pos),
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* memory
              .upsert({
                category: "warning",
                content: `Decision rejected: ${riskResult.reason}. Action: ${decision.action}`,
                poolAddress: decision.poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));

            // Deterministic risk denial: reject the applied queued proposal
            // so it is not re-selected next cycle. Transient execution
            // failures still retry via finalize.
            yield* recordAppliedProposalRiskDenial(db, appliedQueuedProposalId);
            finalDecisions.push(decision);
            const denied: boolean = true;
            return { decision, riskResult, denied };
          }
          return { decision, riskResult, denied: false };
        });
      }

      // ENTER execution prep: live wallet gate, strategy/range logs, SOL budget gate.
      // done=true means the decision was fully handled (pushed + audited); skip the rest.
      function prepareEnterExecution(
        decision: AgentDecision,
        appliedQueuedProposalId: string | undefined,
      ): Effect.Effect<{ done: boolean; reservedSolLamports?: bigint }, never> {
        return Effect.gen(function* () {
          function checkPaperValidationEnter(): Effect.Effect<{ done: boolean } | null, never> {
            return Effect.gen(function* () {
              if (config.paperTrading || decision.action !== "ENTER") return null;
              const paperDays = yield* readPaperDays;
              const validation = evaluatePaperValidation({
                paperTrading: false,
                paperDaysAccumulated: paperDays,
                minDays: config.paperValidationMinDays,
                enforce: config.paperValidationEnforce,
              });
              if (validation.warning) {
                console.warn(`[paper-validation] ${validation.warning}`);
              }
              if (validation.approved) return null;
              console.warn(
                `[paper-validation] Blocking live ENTER on ${poolAddress} — ${validation.reason}`,
              );
              yield* memory
                .upsert({
                  category: "warning",
                  content: `Paper validation gate blocked live ENTER on ${poolAddress}: ${validation.reason}`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));

              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: decision.action,
                  confidence: decision.confidence,
                  reasoning: `[paper-validation] ${validation.reason}`,
                  metrics,
                  riskResult: { approved: false, reason: validation.reason },
                  executed: false,
                  paperTrading: false,
                })
                .pipe(Effect.catch(() => Effect.void));
              finalDecisions.push(decision);
              return { done: true };
            });
          }

          // AX-X min-ticket expectancy guard: the FINAL size (post risk-cap,
          // post allocation — this tail is the shared choke point for the
          // normal, launch, hot-window, and fallen-angel ENTER lanes) is
          // skipped when positive-but-below MIN_ENTRY_SIZE_USD. Never raised
          // to meet the floor (that could breach the caps that sized it).
          // Capacity/policy skip, not a failure: audited + warning memory,
          // no entry-failure backoff; an applied queued proposal follows the
          // wallet-reserve contract (retained for retry next cycle).
          // Percentage ceiling is a GLOBAL ENTER cap: normal, launch,
          // hot-window, fallen-angel, and idle-redeploy all pass through here
          // (idle redeploy caps in its own final-size check). The static USD
          // ceiling remains conservative-lane-only.
          capEntrySizeToPercentageCeiling(decision, portfolioValueUsd, config.maxEntrySizePct);
          function checkMinTicketEnter(): Effect.Effect<{ done: boolean } | null, never> {
            return Effect.gen(function* () {
              if (decision.action !== "ENTER") return null;
              const minEntrySizeUsd = minEntrySizeUsdFor(portfolioValueUsd);
              if (!isBelowMinTicket(decision.positionSizeUsd, minEntrySizeUsd)) return null;
              const sizeUsd = decision.positionSizeUsd ?? 0;
              const capDetail = minTicketCapDetail(config, portfolioValueUsd);
              const reason = `[min-ticket] finalized entry size $${sizeUsd.toFixed(2)} below MIN_ENTRY_SIZE_USD $${minEntrySizeUsd} — ENTER skipped (sub-minimum tickets ran PF < 1 on-chain; size not raised)${capDetail}`;
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: decision.confidence,
                  reasoning: reason,
                  metrics,
                  riskResult: { approved: false, reason },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* memory
                .upsert({
                  category: "warning",
                  content: `Entry skipped for ${poolAddress}: ${reason}`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* finalizeAppliedProposal(db, appliedQueuedProposalId, false, decision.action);
              finalDecisions.push(decision);
              return { done: true };
            });
          }

          const minTicketGate = yield* checkMinTicketEnter();
          if (minTicketGate) return minTicketGate;

          const paperGate = yield* checkPaperValidationEnter();
          function checkPaperCashReserve(): Effect.Effect<{ done: boolean } | null, never> {
            return Effect.gen(function* () {
              if (
                !config.paperTrading ||
                decision.action !== "ENTER" ||
                decision.positionSizeUsd === undefined
              ) {
                return null;
              }
              const availableCashUsd = Math.max(paperCashUsd, 0);
              if (decision.positionSizeUsd <= availableCashUsd) return null;
              const reason = `[paper-cash] entry $${decision.positionSizeUsd.toFixed(2)} exceeds available paper cash $${availableCashUsd.toFixed(2)} — skipped`;
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: decision.confidence,
                  reasoning: reason,
                  metrics,
                  riskResult: { approved: false, reason },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* memory
                .upsert({
                  category: "warning",
                  content: `Entry skipped for ${poolAddress}: ${reason}`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* finalizeAppliedProposal(db, appliedQueuedProposalId, false, decision.action);
              finalDecisions.push(decision);
              return { done: true };
            });
          }

          const paperCashGate = yield* checkPaperCashReserve();
          if (paperCashGate) return paperCashGate;

          if (paperGate) return paperGate;

          function logEnterTelemetry(): void {
            if (decision.action === "ENTER" && config.entryStrategyType === "auto") {
              console.info(
                `[strategy-shape] auto resolved ${entryStrategySpec} for ${poolAddress}`,
                {
                  volatilityStddev,
                  netDriftBins,
                },
              );
            }
            if (decision.action === "ENTER" && config.volatilityAdaptiveRanges) {
              logger.info(`[adaptive-range] ${poolAddress} halfWidth=${rangeHalfWidth}`, {
                volatilityStddev,
                binStep: pool.binStep,
                configuredBaseHalfWidth: config.entryRangeHalfWidthBins,
              });
            }
          }

          logEnterTelemetry();

          // Issue #170: batch wallet-reserve gate. In SOL-funded (autonomous
          // canary/live) mode the entry spends native SOL for its legs, and
          // without a batch-level budget the first 1-2 swaps of a qualifying
          // batch drain the wallet and every later entry fails
          // INSUFFICIENT_BALANCE_AFTER_SWAP — arming the execution_failures
          // safety pause and pausing the whole agent. Gate each live ENTER
          // against the per-cycle SOL budget (free SOL = wallet SOL minus gas
          // reserve, refreshed after every live mutation): entries that do not
          // fit are SKIPPED as capacity-limited (audited, never counted as
          // execution failures), and the pool re-qualifies next cycle. Pools
          // are scanned in fee-APR-ranked order in market-scan mode, so the
          // budget funds the highest-APR qualifiers first.
          function checkEnterSolReserve(): Effect.Effect<
            { done: boolean; reservedSolLamports?: bigint } | null,
            never
          > {
            return Effect.gen(function* () {
              if (config.paperTrading || !solFundedEntryMode || decision.action !== "ENTER") {
                return null;
              }
              const entrySizeUsd = decision.positionSizeUsd;
              if (entrySizeUsd === undefined) return null;
              const neededLamports = estimateEntrySolLamports({
                positionSizeUsd: entrySizeUsd,
                solPriceUsd: entrySolPriceUsd,
                poolHasSolLeg: hasNativeSolLeg(pool),
                solFunded: true,
                minEntryLamports: solMinEntryLamports,
                wrapBufferLamports: solWrapBufferLamports,
              });
              if (entrySolBudgetKnown && neededLamports <= entrySolBudgetLamports) {
                // Budget is reserved by the execution tail AFTER the
                // exit-impact gate passes — a skipped entry must not consume
                // the rest of the cycle's SOL budget.
                return { done: false, reservedSolLamports: neededLamports };
              }
              const budgetHuman = entrySolBudgetKnown
                ? (Number(entrySolBudgetLamports) / 1e9).toFixed(4)
                : "unknown";
              // Capacity-limited, not a failure: shrink the entry to the free
              // SOL instead of skipping a qualifying pool (never below the $10
              // floor). Downstream risk/allocation caps re-run on the smaller
              // size, and the exact estimate is re-checked inside the fit.
              const resized = entrySolBudgetKnown
                ? resizeEnterToFreeSol({
                    desiredSizeUsd: entrySizeUsd,
                    freeSolLamports: entrySolBudgetLamports,
                    solPriceUsd: entrySolPriceUsd,
                    poolHasSolLeg: hasNativeSolLeg(pool),
                    minSizeUsd: minEntrySizeUsdFor(portfolioValueUsd),
                    minEntryLamports: solMinEntryLamports,
                    wrapBufferLamports: solWrapBufferLamports,
                  })
                : null;
              if (resized !== null) {
                decision.positionSizeUsd = resized.sizeUsd;
                logger.info("[wallet-reserve] entry resized to fit free SOL", {
                  pool: poolAddress,
                  desiredSizeUsd: entrySizeUsd,
                  resizedSizeUsd: resized.sizeUsd,
                  freeSol: budgetHuman,
                });
                return { done: false, reservedSolLamports: resized.lamports };
              }
              const neededHuman = (Number(neededLamports) / 1e9).toFixed(4);
              const reason = `[wallet-reserve] free SOL ${budgetHuman} < needed ${neededHuman} — entry skipped (capacity-limited, not an error)`;
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: decision.confidence,
                  reasoning: reason,
                  metrics,
                  riskResult: { approved: false, reason },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* memory
                .upsert({
                  category: "warning",
                  content: `Entry skipped for ${poolAddress}: free SOL ${budgetHuman} < needed ${neededHuman} — wallet cannot fund the batch; skipped without retry backoff.`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
              // An applied queued proposal follows the failed-execution
              // contract: retained (executed=false) for retry next cycle —
              // capacity may free up (EXIT, fee accrual, top-up).
              yield* finalizeAppliedProposal(db, appliedQueuedProposalId, false, decision.action);
              finalDecisions.push(decision);
              return { done: true };
            });
          }

          const solGate = yield* checkEnterSolReserve();
          if (solGate) return solGate;
          return { done: false };
        });
      }

      function commitReservedSolLamports(reserved: bigint | undefined): void {
        if (reserved !== undefined && reserved > 0n) entrySolBudgetLamports -= reserved;
      }

      function refundReservedSolLamportsOnSkip(
        reserved: bigint | undefined,
        executionSkipped: boolean,
      ): void {
        if (executionSkipped && reserved !== undefined && reserved > 0n) {
          entrySolBudgetLamports += reserved;
        }
      }

      // Decision execution: EXIT cooldown, signal snapshot, ENTER prep, dispatch.
      // done=true means the decision was fully handled; skip the rest.
      function executeDecisionTail(
        decision: AgentDecision,
        pos: PositionRecord | undefined,
        appliedQueuedProposalId: string | undefined,
      ): Effect.Effect<
        {
          done: boolean;
          executed: boolean;
          executionError: string | undefined;
          executionSkipped: boolean;
          movedLiveFunds: boolean;
          positionIds: readonly string[];
          targetPool: DecisionExecPool;
        },
        Error
      > {
        return Effect.gen(function* () {
          // EXIT cooldown: persist the post-exit re-entry cooldown ONLY after
          // a confirmed close. Arming on the mere decision let evaporated
          // EXITs (no tracked position, nothing closed, no tx) suppress
          // legitimate re-entries for hours — live-forensiced 2026-08: 27
          // ghost rotation EXITs armed churn-throttle cooldowns on an empty
          // pool. Failed exits re-arm on the retry cycle that actually closes.
          function resolveDecisionExitCooldown(): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              const pendingCooldown = yield* resolveExitCooldown(decision, pos);
              if (pendingCooldown) {
                yield* db.setPoolCooldown(pendingCooldown).pipe(Effect.catch(() => Effect.void));
              }
            });
          }

          const signalTimestamp = Date.now();
          const targetPool = yield* resolveDecisionExecPool(
            adapter,
            decision,
            pos,
            pool,
            poolAddress,
          );
          const targetPoolAddress = decision.poolAddress;
          const signalSnapshotId = yield* saveSignalSnapshotForDecision(db, {
            action: decision.action,
            poolAddress: targetPoolAddress,
            timestamp: signalTimestamp,
            metrics,
            tvlUsd: pool.tvlUsd,
            volatilityStddev,
            binStep: pool.binStep,
            confidence: decision.confidence,
            positionMode: decision.positionMode ?? null,
          });

          // Execute
          let executed = false;
          let executionError: string | undefined = undefined;
          let executionSkipped = false;
          let positionIds: readonly string[] = [];

          // F6: paper-trading validation gate — only blocks ENTER, runs only in live mode
          const enterPrep = yield* prepareEnterExecution(decision, appliedQueuedProposalId);
          if (enterPrep.done)
            return {
              done: true,
              executed: false,
              executionError: undefined,
              executionSkipped: false,
              movedLiveFunds: false,
              positionIds: [],
              targetPool,
            };

          const paperExitShouldGoLive = shouldPaperExitGoLive({
            paperTrading: config.paperTrading,
            action: decision.action,
            positionPubKey: pos?.positionPubKey,
            paperModeExitLive: config.paperModeExitLive,
          });

          // True when this decision ran through the live executor and therefore
          // may have moved funds wallet<->position; only then do we re-read the
          // wallet so later pools in the same cycle don't double-count capital.
          let movedLiveFunds = false;
          const dispatchDerived = resolveDispatchDerived();
          const autonomousCandidateId = dispatchDerived.autonomousCandidateId;
          const entryDipOffsetBins = dispatchDerived.entryDipOffsetBins;
          const entrySingleSidedSide = dispatchDerived.entrySingleSidedSide;
          const effectiveEntryHalfWidth = dispatchDerived.effectiveEntryHalfWidth;
          const entryRangeBounds = dispatchDerived.entryRangeBounds;

          // Hybrid live EXIT for a paper-tracked position.
          function runPaperExitLive(): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              console.warn(
                `[PAPER] PAPER_MODE_EXIT_LIVE is enabled — executing live EXIT for ${targetPoolAddress}`,
              );
              const liveResult = yield* executeLive(
                {
                  adapter,
                  strategy,
                  db,
                  revenueConfigSvc,
                  trackedPositions,
                  entryPrep,
                  solPriceUsd: config.solPriceUsd,
                  entryStrategySpec: decision.entryStrategySpec ?? entryStrategySpec,
                  entryRangeHalfWidth: effectiveEntryHalfWidth,
                  entryRangeBounds,
                  entryDipOffsetBins,
                  entrySingleSidedSide,
                  reconcileRequestedPools,
                  memory,
                  unpricedExitWarnedPools,
                  onEmptyReap: ({ markUsd, positionTimestampMs, positionId }) =>
                    correctDailyBaselineForEmptyReap({
                      markUsd,
                      positionTimestampMs,
                      positionId,
                    }),
                  ...runnerDispatchDeps(decision.poolAddress),
                  ...harvestDispatchDeps(),
                  ...liveCostDispatchDeps(),
                  ...rugDispatchDeps(),
                  ...(autonomousCandidateId !== undefined
                    ? { candidateId: autonomousCandidateId }
                    : undefined),
                  ...(autonomousExecution ? { autonomous: autonomousExecution } : undefined),
                },
                decision,
                targetPool,
                signalTimestamp,
                signalSnapshotId ?? undefined,
              );
              executed = liveResult.executed;
              executionError = liveResult.error;
              executionSkipped = liveResult.skipped === true;
              positionIds = liveResult.positionIds ?? [];
              movedLiveFunds = !executionSkipped;
            });
          }

          // Paper executor (no chain interaction).
          function runPaperExecution(): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              console.info("[PAPER] Would execute", {
                action: decision.action,
                pool: targetPoolAddress,
              });
              const paperResult = yield* executePaper(
                {
                  db,
                  trackedPositions,
                  strategy,
                  entryStrategySpec: decision.entryStrategySpec ?? entryStrategySpec,
                  entryRangeHalfWidth: effectiveEntryHalfWidth,
                  entryRangeBounds,
                  entryDipOffsetBins,
                  entrySingleSidedSide,
                  ladderEnabled: config.ladderEnabled ?? false,
                  ladderTightMult: config.ladderTightMult ?? 0.6,
                  ladderWideMult: config.ladderWideMult ?? 1.6,
                  maxOpenPositions: config.maxOpenPositions,
                  maxPositionsPerPool: config.maxPositionsPerPool,
                  ...runnerDispatchDeps(decision.poolAddress),
                  ...paperCostDispatchDeps(),
                  ...rugDispatchDeps(),
                },
                decision,
                targetPool,
                signalTimestamp,
                signalSnapshotId ?? undefined,
              );
              executed = paperResult.executed;
              executionError = paperResult.error;
              positionIds = paperResult.positionIds ?? [];
            });
          }

          // Live executor (chain interaction).
          function runLiveExecution(): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              const liveResult = yield* executeLive(
                {
                  adapter,
                  strategy,
                  db,
                  revenueConfigSvc,
                  trackedPositions,
                  entryPrep,
                  solPriceUsd: config.solPriceUsd,
                  entryStrategySpec: decision.entryStrategySpec ?? entryStrategySpec,
                  entryRangeHalfWidth: effectiveEntryHalfWidth,
                  entryRangeBounds,
                  entryDipOffsetBins,
                  entrySingleSidedSide,
                  reconcileRequestedPools,
                  memory,
                  unpricedExitWarnedPools,
                  onEmptyReap: ({ markUsd, positionTimestampMs, positionId }) =>
                    correctDailyBaselineForEmptyReap({
                      markUsd,
                      positionTimestampMs,
                      positionId,
                    }),
                  ...runnerDispatchDeps(decision.poolAddress),
                  ...harvestDispatchDeps(),
                  ...liveCostDispatchDeps(),
                  ...rugDispatchDeps(),
                  ...(autonomousCandidateId !== undefined
                    ? { candidateId: autonomousCandidateId }
                    : undefined),
                  ...(autonomousExecution ? { autonomous: autonomousExecution } : undefined),
                },
                decision,
                targetPool,
                signalTimestamp,
                signalSnapshotId ?? undefined,
              );
              executed = liveResult.executed;
              executionError = liveResult.error;
              executionSkipped = liveResult.skipped === true;
              positionIds = liveResult.positionIds ?? [];
              movedLiveFunds = !executionSkipped;
              if (liveResult.pendingVerification === true) {
                liveEntriesBlockedRestOfCycle = true;
              }
            });
          }

          // Dispatch derived values: candidate id + runner-lane entry shape.
          function researchRunnerLaunchEligible(): boolean {
            return (
              solBidResearchActive(config.solBidResearchEnabled, config.paperTrading) &&
              decision.positionMode === "launch" &&
              (launchScanPools.has(poolAddress) || isMarketRunner(poolAddress))
            );
          }

          function resolveRunnerEntryDipOffset(
            runnerLaunchEntry: boolean,
            runnerBand: RunnerBandGeometryResult | null,
          ): number {
            if (!runnerLaunchEntry) return decision.entryDipOffsetBins ?? 0;
            return runnerBand?.ok === true ? runnerBand.dipOffsetBins : 0;
          }
          function resolveRunnerEntrySingleSided(
            runnerLaunchEntry: boolean,
            entryDipOffsetBins: number,
          ): EntrySingleSidedSide | undefined {
            if (runnerLaunchEntry) return entryDipOffsetBins !== 0 ? "y" : undefined;
            const side = decision.entrySingleSidedSide;
            return side === "x" || side === "y" ? side : undefined;
          }
          function resolveRunnerEntryHalfWidth(
            runnerLaunchEntry: boolean,
            runnerBand: RunnerBandGeometryResult | null,
          ): number {
            return runnerLaunchEntry && runnerBand?.ok === true
              ? runnerBand.halfWidthBins
              : rangeHalfWidth;
          }
          function resolveDispatchDerived() {
            const autonomousCandidateId = autonomousExecution
              ? findEligibleAutonomousCandidateId(autonomousCandidates, poolAddress)
              : undefined;
            // Runner mode (Heart Attack): LAUNCH-lane ENTERs anchor the range
            // below the active bin (a below-market bid ladder that fills on
            // shakeouts) with a tight half-width band, clamped to the same
            // full-range cap as the normal entry. Zero offset when off or the
            // decision is not a launch entry — the conservative lane is unchanged.
            // Paper SOL deep-bid research: same lane, deep flat band geometry.
            const runnerLaunchEntry =
              isRunnerLaunchEntry(
                config.launchRunnerModeEnabled,
                decision.positionMode,
                launchScanPools.has(poolAddress),
                isMarketRunner(poolAddress),
              ) || researchRunnerLaunchEligible();
            const runnerBand = runnerLaunchEntry
              ? resolveRunnerBandGeometry(config, pool.binStep)
              : null;
            const entryDipOffsetBins = resolveRunnerEntryDipOffset(runnerLaunchEntry, runnerBand);
            const entrySingleSidedSide = resolveRunnerEntrySingleSided(
              runnerLaunchEntry,
              entryDipOffsetBins,
            );
            const effectiveEntryHalfWidth = resolveRunnerEntryHalfWidth(
              runnerLaunchEntry,
              runnerBand,
            );
            const supportRangePlan = decision.entrySupportRange;
            const supportRangeEligible =
              decision.positionMode === undefined &&
              config.supportRangeEnabled === true &&
              supportRangePlan !== undefined &&
              supportRangeBoundsUsable(
                supportRangePlan,
                pool.activeBinId,
                supportRangeMaxWidthBins(config.maxRebalanceRangeBins),
              );
            if (supportRangeEligible) {
              return {
                autonomousCandidateId,
                entryDipOffsetBins: 0,
                entrySingleSidedSide: undefined,
                effectiveEntryHalfWidth,
                entryRangeBounds: {
                  lowerBinId: supportRangePlan.lowerBinId,
                  upperBinId: supportRangePlan.upperBinId,
                },
              };
            }
            return {
              autonomousCandidateId,
              entryDipOffsetBins,
              entrySingleSidedSide,
              effectiveEntryHalfWidth,
              entryRangeBounds: undefined,
            };
          }

          // AX-X exit-impact probe: hot-window/runner-launch ENTERs only,
          // sized final (post risk-cap, post SOL resize), pre-execution.
          // The worst-case exit leg is quote-sold via Jupiter (never
          // submitted); impact above EXIT_IMPACT_MAX_PCT skips the entry
          // capacity-style (audited, no failure/backoff). Unavailable
          // quotes fail OPEN with a warn + reasoning audit note.
          function checkExitImpactGate(): Effect.Effect<{ done: boolean }, never> {
            return Effect.gen(function* () {
              if (decision.action !== "ENTER") return { done: false };
              if (config.exitImpactEnabled === false) return { done: false };
              if (config.autonomousTokenMode === "shadow") return { done: false };
              const probe = resolveExitImpactProbe({
                lane: decision.positionMode,
                normalLaneEnabled: config.exitImpactNormalLaneEnabled === true,
                positionSizeUsd: decision.positionSizeUsd,
                singleSided: entrySingleSidedSide !== undefined,
                solFundedQuoteDeposit: solFundedEntryMode && hasNativeSolLeg(pool),
                tokenXMint: pool.tokenX,
                tokenYMint: pool.tokenY,
                tokenXPriceUsd: pool.tokenXPriceUsd,
                tokenYPriceUsd: pool.tokenYPriceUsd,
                majorMints: new Set([SOL_MINT, ...(config.stablecoinMints ?? [])]),
              });
              if (probe === null) return { done: false };
              const outcome = yield* probeExitImpactQuote(
                {
                  quoteSwap: adapter.quoteSwap,
                  getTokenDecimals: adapter.getTokenDecimals,
                  maxSwapSlippageBps: config.maxSwapSlippageBps,
                },
                probe,
                config.exitImpactMaxPct,
              );
              if (outcome.status === "unavailable") {
                logger.warn("[exit-impact] probe unavailable — proceeding fail-open", {
                  pool: poolAddress,
                  lane: decision.positionMode,
                  reason: outcome.reason,
                });
                decision.reasoning += ` [exit-impact unavailable: ${outcome.reason} — proceeded fail-open]`;
                return { done: false };
              }
              if (outcome.status === "within") return { done: false };
              const maxPct = config.exitImpactMaxPct ?? 0.05;
              const reason = `[exit-impact] quoted exit impact ${(outcome.impactPct * 100).toFixed(1)}% exceeds EXIT_IMPACT_MAX_PCT ${(maxPct * 100).toFixed(1)}% (sell $${probe.sellAmountUsd.toFixed(2)} ${probe.sellMint.slice(0, 4)}… quoted $${outcome.quotedOutputUsd.toFixed(2)}) — ENTER skipped (exit leg cannot be sold near spot)`;
              yield* audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId,
                  poolAddress,
                  action: "ENTER",
                  confidence: decision.confidence,
                  reasoning: reason,
                  metrics,
                  riskResult: { approved: false, reason },
                  executed: false,
                  paperTrading: config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* memory
                .upsert({
                  category: "warning",
                  content: `Entry skipped for ${poolAddress}: ${reason}`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* finalizeAppliedProposal(db, appliedQueuedProposalId, false, decision.action);
              finalDecisions.push(decision);
              return { done: true };
            });
          }

          function dispatchDecisionExecution(): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              if (paperExitShouldGoLive) {
                yield* runPaperExitLive();
              } else if (config.paperTrading) {
                yield* runPaperExecution();
              } else if (config.autonomousTokenMode === "shadow" && decision.action !== "HOLD") {
                executionSkipped = true;
              } else {
                yield* runLiveExecution();
              }
            });
          }

          const exitImpactGate = yield* checkExitImpactGate();
          if (exitImpactGate.done)
            return {
              done: true,
              executed: false,
              executionError: undefined,
              executionSkipped: false,
              movedLiveFunds: false,
              positionIds: [],
              targetPool,
            };

          // The SOL estimate was only reserved during ENTER prep; commit it
          // now that every pre-dispatch skip (including exit-impact) passed.
          const reservedSolLamports = enterPrep.reservedSolLamports;
          commitReservedSolLamports(reservedSolLamports);
          yield* dispatchDecisionExecution();
          clearRebalanceRangeStatsCache(
            decision,
            pos,
            executed,
            executionError,
            positionRangeStatsCache,
          );
          refundReservedSolLamportsOnSkip(reservedSolLamports, executionSkipped);
          if (decision.action === "EXIT" && executed && executionError === undefined) {
            yield* resolveDecisionExitCooldown();
          }
          return {
            done: false,
            executed,
            executionError,
            executionSkipped,
            movedLiveFunds,
            positionIds,
            targetPool,
          };
        });
      }

      // Post-execution wallet refresh (live mutations only).
      function refreshPostExecutionWallet(
        decision: AgentDecision,
        movedLiveFunds: boolean,
      ): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          // After any live ENTER/EXIT attempt, funds may have moved even when the
          // result is unknown. Re-read the wallet so later pools do not combine a
          // stale balance with updated or pending exposure. The adapter invalidates
          // its balance caches on every exit attempt. A REBALANCE with a top-up
          // spends fresh wallet capital (scale-in), so it must refresh too.
          // Paper cycles never refresh from chain — gated on !paperTrading so a
          // hybrid live EXIT (PAPER_MODE_EXIT_LIVE) cannot replace the paper
          // portfolio with real chain funds mid-cycle and size later paper pools
          // against an unrelated wallet balance.
          if (!config.paperTrading && shouldRefreshWalletAfter(decision, movedLiveFunds)) {
            const refreshed = yield* readCoherentLiveWalletValuation().pipe(
              Effect.map((value) => ({ ...value, measured: true as const })),
              Effect.catch(() => {
                // An ENTER/scale-in failure may have deployed capital while the
                // stale balance still counts it; block further entries so later
                // pools cannot double-count and breach the allocation cap. An
                // EXIT only returns cash, so an EXIT-origin failure leaves the
                // cycle-top balance conservative (never overstates capacity);
                // an unknown close is blocked separately by its pending marker.
                if (walletRefreshFailureBlocksEntries(decision)) {
                  liveEntriesBlockedRestOfCycle = true;
                  logger.warn(
                    "Wallet balance refresh failed after a live capital deployment — blocking further entries this cycle",
                    { pool: poolAddress },
                  );
                } else {
                  logger.warn(
                    "Wallet re-read after live execution failed; keeping cycle-top balance",
                    {
                      pool: poolAddress,
                    },
                  );
                }
                return Effect.succeed({
                  walletBalanceUsd: lastWalletBalanceUsd,
                  solPriceUsd: null,
                  measured: false as const,
                });
              }),
            );
            applyRefreshedWalletValuation(refreshed);
          }

          // Issue #170: refresh the batch SOL budget from chain after ANY live
          // ENTER/EXIT attempt — executed entries consumed SOL (committed below),
          // a failed ENTER may still have landed a partial prep swap, and an
          // EXIT may have returned SOL. The adapter invalidates balance caches
          // after mutating txs, so this is one fresh read when funds moved and a
          // cache hit otherwise. A failed read fails closed: budget 0 blocks
          // further SOL-funded entries this cycle rather than over-committing.
          if (!config.paperTrading && solFundedEntryMode && movedLiveFunds) {
            entrySolBudgetLamports = yield* adapter.getNativeSolBalance().pipe(
              Effect.map((lamports) => freeEntrySolLamports(lamports, solGasReserveLamports)),
              Effect.catch(() => Effect.succeed(0n)),
            );
            entrySolBudgetKnown = true;
          }
        });
      }

      // Post-execution candidate + audit record.
      function recordPostExecutionAudit(
        decision: AgentDecision,
        executed: boolean,
        executionError: string | undefined,
        executionSkipped: boolean,
        targetPool: DecisionExecPool,
      ): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          function confirmEnteredCandidate(): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              if (!(executed && decision.action === "ENTER" && autonomousExecution)) return;
              const candidate = [...autonomousCandidates.values()].find(
                (item) => item.poolAddress === poolAddress && item.state === "eligible",
              );
              if (!candidate) return;
              const enteredCandidate = transitionCandidate(
                candidate,
                { kind: "entry_confirmed", occurredAt: Date.now() },
                {
                  minHealthyScans: config.candidateMinHealthyScans,
                  minObservationMs: config.candidateMinObservationMs,
                },
              );
              setBoundedMap(
                autonomousCandidates,
                enteredCandidate.id,
                enteredCandidate,
                MAX_CANDIDATE_CACHE_ENTRIES,
              );
              yield* db.saveTokenCandidate(enteredCandidate).pipe(Effect.catch(() => Effect.void));
            });
          }

          yield* confirmEnteredCandidate();
          // Token-level execution-failure breaker (Robinhood rule 12): arm
          // `token_block:<mint>` for both legs after a genuine live EXIT failure.
          function armTokenFailureBlock(): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              if (decision.action !== "EXIT" || config.paperTrading) return;
              const expiresAt = Date.now() + (config.tokenFailureBlockMs ?? 3_600_000);
              const mints = [targetPool.tokenX, targetPool.tokenY].filter(
                (mint): mint is string => mint !== undefined && mint !== "",
              );
              for (const mint of mints) {
                yield* db.setMetadata(`token_block:${mint}`, String(expiresAt)).pipe(
                  Effect.catch((err) =>
                    Effect.sync(() =>
                      logger.warn("Failed to record token execution-failure block", {
                        pool: decision.poolAddress,
                        mint,
                        error: String(err),
                      }),
                    ),
                  ),
                );
              }
            });
          }

          if (decision.action !== "HOLD" && !executionSkipped) {
            if (executed) {
              cycle.poolsExecuted++;
              recordExecutionOutcome(true);
              if (decision.action === "ENTER") sessionEntriesExecuted++;
              else if (decision.action === "EXIT") sessionExitsExecuted++;
            } else if (
              // Issue #170: in SOL-funded mode, an ENTER failing on a funding
              // condition (insufficient token balance after swap / insufficient
              // SOL / insufficient USDC) is a wallet-capacity outcome, not an
              // execution error — the batch wallet-reserve gate prevents the
              // over-commitment that used to cause it, and what remains is a
              // race or a small-wallet reality. It must NOT arm the
              // execution_failures safety pause (which paused the whole agent
              // for hours on a $54 wallet) and is not counted as a pool failure.
              // The entry-failure backoff still arms below, so the pool is not
              // retried for 30min-6h. Scoped to solFundedEntryMode: in plain
              // live (USDC-funded) mode the batch gate does not run, so funding
              // failures there keep their pause-breaker teeth.
              !isCapacityExecutionFailure(decision.action, solFundedEntryMode, executionError)
            ) {
              cycle.poolsFailed++;
              recordExecutionOutcome(false);
              // Token-level execution-failure breaker (Robinhood rule 12): a
              // genuine live EXIT failure means the route OUT of this pool's
              // legs is broken — block new deployment into ANY pool holding
              // either leg for the configured window (see findBlockedToken on
              // the ENTER gates). Stores the block EXPIRY so the failure window
              // and the rug window can differ per key. Paper skips and
              // risk/capacity outcomes never reach this branch; only the same
              // classification that arms the execution_failures pause. A
              // metadata write failure fails open (warn) — never breaks a cycle.
              yield* armTokenFailureBlock();
            }
          }
        });
      }

      // Post-execution bookkeeping: EXIT settle, backoff, candidates.
      function updatePostExecutionBookkeeping(
        decision: AgentDecision,
        executed: boolean,
        executionError: string | undefined,
        pos: PositionRecord | undefined,
        appliedQueuedProposalId: string | undefined,
        riskResult: RiskResult,
        positionIds: readonly string[],
        targetPool: DecisionExecPool,
      ): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          function coolExitCandidate(): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              if (!(executed && decision.action === "EXIT")) return;
              const targetPoolAddress = decision.poolAddress;
              const candidate = [...autonomousCandidates.values()].find(
                (item) => item.poolAddress === targetPoolAddress && item.state === "entered",
              );
              if (candidate) {
                const coolingCandidate = transitionCandidate(
                  candidate,
                  {
                    kind: "cooldown_started",
                    occurredAt: Date.now(),
                    cooldownUntil: Date.now() + config.oorCooldownMs,
                  },
                  {
                    minHealthyScans: config.candidateMinHealthyScans,
                    minObservationMs: config.candidateMinObservationMs,
                  },
                );
                setBoundedMap(
                  autonomousCandidates,
                  coolingCandidate.id,
                  coolingCandidate,
                  MAX_CANDIDATE_CACHE_ENTRIES,
                );
                yield* db
                  .saveTokenCandidate(coolingCandidate)
                  .pipe(Effect.catch(() => Effect.void));
              }
              // Follow-up 3655404926: record every executed EXIT (deterministic or
              // agent-adjusted) so the redeploy pass cannot re-enter this pool the
              // same cycle once the freed slot re-passes the position-count checks.
              executedExitPools.add(targetPoolAddress);
              yield* alertSvc.sendAlert({
                type: "exit_executed",
                severity: "critical",
                message: `EXIT executed on ${targetPool.tokenXSymbol}/${targetPool.tokenYSymbol}: ${decision.reasoning}`,
                poolAddress: targetPoolAddress,
                ...(pos !== undefined ? { positionId: pos.positionId } : undefined),
                data: { reasoning: decision.reasoning, paperTrading: config.paperTrading },
              });
            });
          }

          yield* coolExitCandidate();
          function syncEntryPostExecution(): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              if (decision.action === "ENTER" && isEntryFundingConditionError(executionError)) {
                const backoff = nextEntryFailureBackoff(entryFailureBackoff.get(poolAddress));
                setBoundedMap(entryFailureBackoff, poolAddress, backoff, MAX_ENTRY_BACKOFF_ENTRIES);
                logger.warn("Entry suppressed after entry funding condition", {
                  pool: poolAddress,
                  retryAfterMs: backoff.nextAttemptAt - Date.now(),
                  failures: backoff.failures,
                });
                return;
              }
              if (!(decision.action === "ENTER" && executed)) return;
              entryFailureBackoff.delete(poolAddress);
              if (decision.positionMode === "hot-window") {
                const tripKey = `hot_trips:${hotWindowDayKey(Date.now())}`;
                const previousTrips = yield* db
                  .getMetadata(tripKey)
                  .pipe(Effect.catch(() => Effect.succeed(null)));
                yield* db
                  .setMetadata(tripKey, String((Number(previousTrips) || 0) + 1))
                  .pipe(Effect.catch(() => Effect.void));
              }
              // Follow-up 3655404934: the candidate captured this pool's normal entry
              // size BEFORE the overlay; `full` mode can enlarge and execute it. Sync
              // the FINAL executed size (post-overlay, post-risk-cap) back onto the
              // candidate so the redeploy widened-size guard compares against the
              // position really opened, not a stale pre-overlay figure.
              const executedSizeUsd = decision.positionSizeUsd;
              if (executedSizeUsd === undefined) return;
              const redeployCandidate = idleRedeployCandidates.find(
                (c) => c.poolAddress === poolAddress,
              );
              if (redeployCandidate) redeployCandidate.normalEntrySizeUsd = executedSizeUsd;
            });
          }

          yield* syncEntryPostExecution();

          // Risk-rejected paths reject/drop the proposal before this point.
          // Paper-validation-blocked and failed executions retain for retry.
          yield* finalizeAppliedProposal(db, appliedQueuedProposalId, executed, decision.action);

          // Audit after execution. Ladder ENTERs emit one row per created position.
          for (const positionId of finalAuditPositionIds(decision, pos, positionIds)) {
            yield* audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId,
                poolAddress: decision.poolAddress,
                action: decision.action,
                confidence: decision.confidence,
                reasoning: decision.reasoning,
                metrics,
                riskResult,
                executed,
                error: executionError,
                paperTrading: config.paperTrading,
                positionId,
              })
              .pipe(Effect.catch(() => Effect.void));
          }

          // Threshold evolution: increment counter on EXIT, try evolve at interval
          if (decision.action === "EXIT" && executed) {
            yield* incrementEvolutionCount.pipe(Effect.catch(() => Effect.void));
            yield* tryEvolveThresholds.pipe(Effect.catch(() => Effect.void));
          }
        });
      }

      // Decision pre-risk: supervised proposal apply + copy-signal boost.
      function runDecisionPreRisk(
        decision: AgentDecision,
        _pos: PositionRecord | undefined,
        _hasOpenPosition: boolean,
      ): Effect.Effect<
        {
          decision: AgentDecision;
          appliedQueuedProposalId: string | undefined;
          appliedAgentProposal: boolean;
          proposalValidated: boolean;
          preApplyDecision: AgentDecision | undefined;
        },
        Error
      > {
        return Effect.gen(function* () {
          let appliedQueuedProposalId: string | undefined;
          let appliedAgentProposal = false;
          let proposalValidated = false;
          let preApplyDecision: AgentDecision | undefined;
          if (config.agentProposalMode === "supervised") {
            const now = Date.now();
            const agentProposal = yield* resolveQueuedProposal(now);
            if (agentProposal) {
              const applied = yield* applyDecisionProposal(decision, agentProposal, now);
              decision = applied.decision;
              preApplyDecision = applied.preApplyDecision;
              proposalValidated = applied.proposalValidated;
              appliedAgentProposal = applied.appliedAgentProposal;
              appliedQueuedProposalId = applied.appliedQueuedProposalId;
            }
          }

          // Supervised mode gates execution on human approval: without an applied
          // approved proposal, ENTER/REBALANCE decisions are held until one is
          // available. Deterministic EXITs are exempt — they are safety actions
          // the engine keeps final authority over.
          decision = yield* checkSupervisedHold(decision, appliedQueuedProposalId);

          decision = yield* applyCopySignalBoostStep(decision);
          return {
            decision,
            appliedQueuedProposalId,
            appliedAgentProposal,
            proposalValidated,
            preApplyDecision,
          };
        });
      }

      // Daily drawdown: rollover reset + safety-pause arm/resolve.
      function evaluateDailyDrawdown(): Effect.Effect<{ dailyDrawdownPct: number }, Error> {
        return Effect.gen(function* () {
          const dayRolledOver = dailyBaselineDay !== dayKey;
          if (dayRolledOver) {
            dailyBaselineDay = dayKey;
            dailyBaselineEquityUsd = portfolioValueUsd - realizedTodayUsd;
            // SOL twin seed, mirroring the USD seed exactly:
            // baselineSol = equitySol(now) − Σ realized_pnl_sol(closed today).
            // Unknown price or unavailable SOL realized sum → SOL baseline
            // unknown today (persisted as the empty sentinel); never seeded
            // mid-day later, which would understate the day's drawdown.
            const solPriceForSeed = effectiveSolPriceForEquity();
            const equitySolAtSeed = usdToSol(portfolioValueUsd, solPriceForSeed);
            let realizedTodaySol: number | null = null;
            if (equitySolAtSeed !== null && db.getDailyRealizedPnlSumSol !== undefined) {
              realizedTodaySol = yield* db
                .getDailyRealizedPnlSumSol(dayStart)
                .pipe(Effect.catch(() => Effect.succeed<number | null>(null)));
            }
            dailyBaselineEquitySol =
              equitySolAtSeed !== null && realizedTodaySol !== null
                ? equitySolAtSeed - realizedTodaySol
                : null;
            dailyBaselineSolPriceUsd = dailyBaselineEquitySol !== null ? solPriceForSeed : null;
            dailyBaselineSeedContributions = buildDailySeedContributions(dayKey);
            yield* queueDailyBaselinePersist(dailyBaselineSeedContributions);
          } else {
            yield* flushPendingDailyBaselineWrite();
          }
          dailyDrawdownPct = computeDailyDrawdownPct(dailyBaselineEquityUsd, portfolioValueUsd);
          dailyDrawdownPctSol = drawdownPct(
            dailyBaselineEquitySol,
            usdToSol(portfolioValueUsd, effectiveSolPriceForEquity()),
          );
          // Issue #148: a latched daily_drawdown pause must not outlive the
          // condition that raised it. The daily baseline re-seeds on rollover but
          // the pause itself only cleared via `prism resume` — auto-resolve it
          // mode-aware so a fresh-day baseline (or a recovered drawdown) does not
          // leave the agent silently paused. The trigger block below re-arms it
          // when the recomputed drawdown still breaches the threshold.
          function resolveDailyDrawdownPause(dayRolledOver: boolean): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              if (
                autonomousExecution &&
                activeSafetyPause !== null &&
                activeSafetyPause.resolvedAt === null &&
                activeSafetyPause.reason === "daily_drawdown" &&
                shouldAutoResolveDailyDrawdownPause({
                  mode: autonomousExecution.mode,
                  dailyDrawdownPct,
                  maxDailyDrawdownPct: config.maxDailyDrawdownPct,
                  dayRolledOver,
                  solDailyDrawdownPct: dailyDrawdownPctSol,
                  maxSolDailyDrawdownPct: config.maxSolDailyDrawdownPct,
                  solDailyDrawdownEnabled: config.solDailyDrawdownEnabled,
                })
              ) {
                activeSafetyPause = { ...activeSafetyPause, resolvedAt: Date.now() };
                yield* db.saveSafetyPause(activeSafetyPause).pipe(Effect.catch(() => Effect.void));
              }
            });
          }

          function armDailyDrawdownPause(): Effect.Effect<void, Error> {
            return Effect.gen(function* () {
              const usdBreached =
                config.maxDailyDrawdownPct > 0 && dailyDrawdownPct >= config.maxDailyDrawdownPct;
              const solBreached = solDailyDrawdownBreached({
                enabled: config.solDailyDrawdownEnabled,
                drawdownPctSol: dailyDrawdownPctSol,
                maxDrawdownPctSol: config.maxSolDailyDrawdownPct,
              });
              if (!(
                autonomousExecution &&
                activeSafetyPause?.resolvedAt !== null &&
                (usdBreached || solBreached)
              )) {
                return;
              }
              activeSafetyPause = {
                walletAddress: autonomousExecution.walletAddress,
                agentInstanceId: autonomousExecution.agentInstanceId,
                reason: "daily_drawdown",
                triggeredAt: Date.now(),
                resolvedAt: null,
              };
              yield* db.saveSafetyPause(activeSafetyPause).pipe(Effect.catch(() => Effect.void));
            });
          }

          yield* resolveDailyDrawdownPause(dayRolledOver);
          yield* armDailyDrawdownPause();
          return { dailyDrawdownPct };
        });
      }

      // Idle-redeploy site: capture a vetted-but-capped pool + dispatch the pass.
      function runIdleRedeploySite(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          // Research isolation: idle redeploy is a normal-lane path; the
          // SOL deep-bid research book only holds research lane positions.
          if (solBidResearch) return;
          // Idle-redeploy capture: the per-pool position cap skipped the ENTER
          // slot entirely. A pool that still passes the candidate conditions +
          // score keeps the pass's ranking honest; dispatch is structurally
          // impossible this cycle (the cap did not move — allocation gate and risk
          // gate 3a re-run and re-reject verbatim), so no skipped gate can bite.
          if (
            !isRedeployCaptureSite(
              config.idleRedeployEnabled,
              poolExitFired,
              poolPositions.length,
              config.maxPositionsPerPool,
              unresolvedPoolAddresses.has(poolAddress),
              approvedPoolAddresses.includes(poolAddress) || marketScanPools.has(poolAddress),
            )
          ) {
            return;
          }
          // isLaunchPool is scoped to the ENTER branch above — recompute the
          // launch-lane membership for this capture site.
          const redeployPoolIsLaunch = isRedeployLaunchPool(
            config.launchScanEnabled,
            config.launchExecutionEnabled,
            launchScanPools.has(poolAddress),
          );
          const redeployCandidate = evaluateIdleRedeployCandidate();
          if (redeployCandidate && !redeployPoolIsLaunch) {
            idleRedeployCandidates.push(redeployCandidate);
          }
        });
      }

      // Pool entry gates: stats, safety screen, metrics, hot-lane, quality.
      // halt is non-null when evaluation must stop for this pool.
      function runPoolEntryGates() {
        // oxlint-disable-next-line complexity -- ordered gate chain with pre-RPC fast reject.
        return Effect.gen(function* () {
          // BR20: gate-before-RPC fast reject for positionless pools with
          // fresh measured Data-API stats. Deterministic Data-API-only
          // rejections (blacklist verdict / TVL strictly below every enabled
          // lane's floor) return the exact same outcome as the full pipeline
          // without issuing getPoolState/getBinArray (or any pool RPC).
          const hasHeldPosition = positionsForPool(trackedPositions, poolAddress).length > 0;
          let preResolvedDatapi:
            | { readonly stats: MeteoraPoolStats | null; readonly observedAtMs: number | null }
            | undefined;
          if (!hasHeldPosition) {
            const preResolved = yield* resolveDatapiStats(poolAddress);
            preResolvedDatapi = preResolved;
            const measured = preResolved.stats;
            if (measured !== null) {
              const blacklistReason =
                measured.isBlacklisted === false
                  ? null
                  : measured.isBlacklisted === true
                    ? "Meteora Data API flags pool as blacklisted"
                    : "Meteora Data API blacklist flag is missing or invalid";
              if (blacklistReason !== null) {
                if (measured.isBlacklisted === true && preResolved.observedAtMs === null) {
                  yield* rejectCandidatesForPool(poolAddress, blacklistReason);
                }
                logger.warn("Pool rejected by safety screening", {
                  pool: poolAddress,
                  reason: blacklistReason,
                });
                yield* audit
                  .recordDecision({
                    timestamp: Date.now(),
                    cycleId,
                    poolAddress,
                    action: "HOLD",
                    confidence: 0,
                    reasoning: `[safety] ${blacklistReason}`,
                    riskResult: { approved: false, reason: `[safety] ${blacklistReason}` },
                    executed: false,
                    paperTrading: config.paperTrading,
                  })
                  .pipe(Effect.catch(() => Effect.void));
                yield* memory
                  .upsert({
                    category: "warning",
                    content: `Safety screening rejected ${poolAddress}: ${blacklistReason}`,
                    poolAddress,
                  })
                  .pipe(Effect.catch(() => Effect.void));
                const halt: AgentDecision[] = [];
                return { halt, safetyRejected: true };
              }
              const tvlFloor = lowestEnabledLaneTvlFloorUsd();
              if (
                measured.isBlacklisted === false &&
                Number.isFinite(measured.tvlUsd) &&
                measured.tvlUsd < tvlFloor
              ) {
                logger.debug("Pool rejected pre-RPC by Data API TVL floor", {
                  pool: poolAddress,
                  tvlUsd: measured.tvlUsd,
                  tvlFloor,
                });
                const halt: AgentDecision[] = [];
                return { halt, safetyRejected: false };
              }
            }
          }
          const stats = yield* resolvePoolStats(poolAddress, preResolvedDatapi);
          const {
            pool,
            datapiStats,
            datapiStatsObservedAtMs,
            poolFeeAprPct,
            runnerAprOutlier,
            runnerConsecutiveCount,
            rawPoolTvlUsd,
          } = stats;
          // Safety screening records a rejected ENTER gate but does not stop
          // management of an already-held position. A positive blacklist,
          // freeze, transfer-tax or mint-authority signal must block new
          // capital; the existing position still needs its protective exits.
          // It runs BEFORE the bins fetch: a rejected pool with no held
          // positions needs no bins, snapshot, or metrics (saves 1-2 Solana
          // RPC per rejected pool). Screen inputs (mints, datapi flags,
          // cached authorities) cost ~0 RPC steady-state.
          const safetyScreen = yield* screenPoolSafety(
            poolAddress,
            cycleId,
            pool,
            datapiStats,
            poolFeeAprPct,
            runnerConsecutiveCount,
            runnerAprOutlier,
            datapiStatsObservedAtMs !== null,
          );
          const safetyRejected = safetyScreen.rejections !== null;
          const mintAuthorityRunnerExempt = safetyScreen.mintAuthorityRunnerExempt;
          if (isSafetyBinsSkippable(trackedPositions, poolAddress, safetyRejected)) {
            const halt: AgentDecision[] = [];
            return { halt, safetyRejected };
          }
          const binArray = yield* adapter.getBinArray(poolAddress);
          const admittedPools = runnerAdmittedPoolSet();
          const isMarketRunner = (addr: string): boolean =>
            !runnerAprOutlier &&
            isMarketRunnerPool({
              enabled: config.marketScanRunnerEnabled === true,
              admittedPools,
              poolAddress: addr,
              statsSource: pool.statsSource,
              feeAprPct: poolFeeAprPct,
              runnerMinFeeApr: config.marketScanRunnerMinFeeApr,
              netDriftBins,
              runnerMinDriftBins: config.marketScanRunnerMinDriftBins,
            }) &&
            runnerConsecutiveCount >= (config.marketScanRunnerConfirmCycles ?? 2);
          const isMarketRunnerCandidate = (addr: string): boolean =>
            !runnerAprOutlier &&
            isMarketRunnerAprQualified({
              enabled: config.marketScanRunnerEnabled === true,
              admittedPools,
              poolAddress: addr,
              statsSource: pool.statsSource,
              feeAprPct: poolFeeAprPct,
              runnerMinFeeApr: config.marketScanRunnerMinFeeApr,
            }) &&
            runnerConsecutiveCount >= (config.marketScanRunnerConfirmCycles ?? 2);

          const snap = yield* capturePoolSnapshot(poolAddress, pool, binArray);
          const { previousSnapshot, previousSnapshots, w15Signals } = snap;
          const known24hPriceChangePct = windowPriceChangePct(
            previousSnapshots,
            previousSnapshot,
            pool.currentPrice,
            pool.timestamp,
          );
          const metrics = strategy.computeMetrics(
            pool,
            binArray,
            previousSnapshot?.tvlUsd ?? 0,
            snapshotPriceDrift(previousSnapshots, previousSnapshot),
          );

          if (
            !hasMeasuredVolume(metrics) ||
            !metrics.binUtilizationKnown ||
            !hasMeasuredFees(metrics)
          ) {
            logger.warn("Metric data unavailable — skipping the affected gates for this pool", {
              pool: poolAddress,
              volumeAuthenticityKnown: hasMeasuredVolume(metrics),
              binUtilizationKnown: metrics.binUtilizationKnown,
              feeIlRatioKnown: hasMeasuredFees(metrics),
            });
          }

          yield* logToxicGapShadow();

          // Hot-window decisions are evaluated after range/value refresh below.
          // Keep the quality record alive for the lane even when the normal
          // entry pre-filter fails; the final ENTER gate still sees
          // `entryEligible=false`.
          const quality = yield* gatePoolQuality(
            poolAddress,
            pool,
            metrics,
            config.hotWindowEnabled === true && !safetyRejected,
            prospectiveLaneFor(
              poolAddress,
              config.hotWindowEnabled === true && !safetyRejected,
              // Prospective only (threshold selection): the full runner
              // classification incl. drift/confirm runs at branch dispatch.
              // isMarketRunner cannot be invoked here — it captures
              // netDriftBins, initialized later in evaluatePool (TDZ).
              isMarketRunnerPool({
                enabled: config.marketScanRunnerEnabled === true,
                admittedPools,
                poolAddress,
                statsSource: pool.statsSource,
                feeAprPct: poolFeeAprPct,
                runnerMinFeeApr: config.marketScanRunnerMinFeeApr,
                netDriftBins: 0,
                runnerMinDriftBins: config.marketScanRunnerMinDriftBins,
              }),
            ),
          );
          if (!quality) {
            const halt: AgentDecision[] = [];
            return { halt, safetyRejected };
          }
          return {
            halt: null,
            safetyRejected,
            metrics,
            quality,
            pool,
            binArray,
            datapiStats,
            datapiStatsObservedAtMs,
            poolFeeAprPct,
            runnerAprOutlier,
            isMarketRunner,
            isMarketRunnerCandidate,
            w15Signals,
            mintAuthorityRunnerExempt,
            known24hPriceChangePct,
            previousSnapshot,
            rawPoolTvlUsd,
          };
        });
      }

      /**
       * Launch lifecycle dispatch for the research lane: an unfilled SOL deep
       * bid only reprices upward (chase-up) — never exit/cancel on pool-fee
       * decay before the bid fills. Once filled, the ex-ante launch lifecycle
       * owns the exhaustion exit and its 1h-fee peak starts at the fill cycle
       * (no lookahead, no stale pre-fill peak).
       */
      function evaluateLaunchLifecycleForPosition(
        pos: PositionRecord,
      ): Effect.Effect<LifecycleExit | null, never> {
        if (!(solBidResearch && pos.positionMode === "launch")) {
          return Effect.succeed(evaluateLaunchExit(pos, measureLaunchFees1h(pos)));
        }
        return Effect.gen(function* () {
          const filled = yield* paperSolBidFilled(pos);
          if (!filled) return null;
          return evaluateLaunchExit(pos, measureLaunchFees1h(pos));
        });
      }

      // Phase 1: per-position EXIT evaluation.
      function runPhase1ExitEvaluation(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          for (const pos of poolPositions) {
            // Stale-read hard limit: reads have failed past the forced-exit
            // threshold — exit at confidence 1 (the exit path re-reads fresh
            // chain state; EXIT is never gated on approval or mark quality).
            // Runs BEFORE the hot-window skip (hot-window marks are read on
            // chain too) and avoids duplicating an EXIT the hot lane already
            // emitted for this position this cycle.
            if (staleForcedExitIds.has(pos.positionId)) {
              const alreadyExiting = rawDecisions.some(
                (decision) => decision.action === "EXIT" && decision.positionId === pos.positionId,
              );
              if (!alreadyExiting) {
                rawDecisions.push(
                  conf1PositionExit(
                    pos,
                    staleReadForcedExitReasoning(staleSinceMsByPosition.get(pos.positionId) ?? 0),
                  ),
                );
                poolExitFired = true;
              }
              continue;
            }
            if (hotLane !== null && pos.positionMode === "hot-window") continue;
            const ilDominance = computeIlDominance(pos);
            const faLifecycle = evaluateFallenAngelExit(pos);
            const launchLifecycle = yield* evaluateLaunchLifecycleForPosition(pos);
            const tpTargetLifecycle = evaluateTpTargetExit(pos);
            const supportRangeLifecycle = yield* resolveSupportRangeLifecycleExitForPosition(pos);
            const bonusStage = yield* resolveBonusStageForPosition(pos);
            if (bonusStage !== null) bonusStageByPosition.set(pos.positionId, bonusStage);
            const decision = yield* decidePositionExit(
              pos,
              faLifecycle,
              launchLifecycle,
              tpTargetLifecycle,
              ilDominance,
              bonusStage,
              supportRangeLifecycle,
            );
            if (decision) {
              rawDecisions.push(decision);
              if (decision.action === "EXIT") poolExitFired = true;
            }
          }
        });
      }

      // Phase 2: runner net-bleed/vol evaluation per undecided position.
      function runPhase2Evaluation(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          for (const pos of poolPositions) {
            if (hotLane !== null && pos.positionMode === "hot-window") continue;
            if (decidedPositionIds.has(pos.positionId)) continue;
            const decision = yield* decidePhase2Position(pos);
            if (decision) {
              rawDecisions.push(decision);
              if (decision.action === "EXIT") poolExitFired = true;
            }
          }
        });
      }

      // Default HOLD: no decision produced anything — hold (or stop when gated).
      function pushDefaultHold(
        enterGateRejected: boolean,
      ): Effect.Effect<{ empty: boolean }, never> {
        return Effect.gen(function* () {
          if (rawDecisions.length === 0 && !enterGateRejected) {
            const stalePos = poolPositions.find((p) => stalePositionIds.has(p.positionId));
            rawDecisions.push({
              action: "HOLD",
              poolAddress,
              confidence: 0.5,
              reasoning:
                stalePos !== undefined
                  ? staleReadHoldReasoning(staleSinceMsByPosition.get(stalePos.positionId) ?? 0)
                  : `No strong signal. Fee/IL: ${feeIlRatio.toFixed(2)}`,
            });
          }
          if (rawDecisions.length === 0) {
            // An ENTER gate rejected with nothing else to do — mirror the legacy
            // early-return (the rejection was already audited by the gate).
            return { empty: true };
          }
          return { empty: false };
        });
      }

      yield* processDecisionTail(
        rawDecisions,
        poolAddress,
        trackedPositions,
        finalDecisions,
        runDecisionPreRisk,
        evaluateDecisionRisk,
        executeDecisionTail,
        refreshPostExecutionWallet,
        recordPostExecutionAudit,
        updatePostExecutionBookkeeping,
      );
      // Stored drawdown must reflect post-execution equity: an empty-reap
      // baseline correction or a live close can change both baseline and
      // portfolio after the pre-dispatch computation, and the cycle-tail
      // pause check reads dailyDrawdownPct.
      const postOpenPositions = Array.from(trackedPositions.values()).map(toRiskPosition);
      const postWalletBalanceUsd = config.paperTrading
        ? Math.max(paperCashUsd, 0)
        : lastWalletBalanceUsd;
      const postPortfolioValueUsd = resolveRedeployPortfolioValueUsd(
        config.paperTrading,
        adapter.hasWallet(),
        paperCashUsd,
        postWalletBalanceUsd,
        postOpenPositions,
      );
      dailyDrawdownPct = computeDailyDrawdownPct(dailyBaselineEquityUsd, postPortfolioValueUsd);
      dailyDrawdownPctSol = drawdownPct(
        dailyBaselineEquitySol,
        usdToSol(postPortfolioValueUsd, effectiveSolPriceForEquity()),
      );
      return finalDecisions;
    });

  // ─── Periodic fee claiming ─────────────────────────────────────────────────

  // Negative claim-poll cache, PROGRAM-scoped (must outlive one claimAllFees
  // pass or stamps never suppress the next cycle's poll — the original
  // placement inside the gen recreated it every call and never worked).
  const claimPollNextAtMs = new Map<string, number>();

  const claimAllFees = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Prune stamps for closed/re-keyed positions (leak guard).
      for (const stampedId of claimPollNextAtMs.keys()) {
        if (!trackedPositions.has(stampedId)) claimPollNextAtMs.delete(stampedId);
      }
      const revenueConfigResult = yield* revenueConfigSvc.getConfig();
      const platformFeeRate = revenueConfigResult.platformFeeRate;
      const revenueShareEnabled = revenueConfigResult.revenueShareEnabled;
      const revenueShareOperatorPct = revenueConfigResult.revenueShareOperatorPct;
      const tier = revenueConfigResult.tier;

      // Non-null claimFees outcome shared by the per-position claim helpers.
      type ClaimFeesResult = Exclude<Effect.Success<ReturnType<typeof adapter.claimFees>>, null>;

      // Negative claim-poll cache (map is program-scoped, above): a
      // harvest-gate skip or a zero-fee claim result used to retry EVERY
      // scan forever — 3 position fetches per position per scan (rewards
      // read, gate read, claim read) for zero economic output. Stamp the
      // next poll instead: at most hourly, or at the configured claim
      // interval when that is shorter. In-memory only (a restart costs one
      // extra poll round); a successful claim clears the stamp. Fees never
      // expire while polling is suppressed — they keep accruing on-chain
      // and sweep at exit regardless.
      const claimPollDelayMs =
        config.feeClaimIntervalMs > 0 ? Math.min(config.feeClaimIntervalMs, 3_600_000) : 0;
      const stampClaimPoll = (positionId: string): Effect.Effect<void, never> =>
        Effect.sync(() => {
          if (claimPollDelayMs > 0) {
            claimPollNextAtMs.set(positionId, Date.now() + claimPollDelayMs);
          }
        });
      const claimPollDue = (positionId: string): boolean =>
        Date.now() >= (claimPollNextAtMs.get(positionId) ?? 0);
      // LM farm rewards ride the same periodic cadence as swap-fee claims.
      // Extracted so the per-position claim flow stays readable.
      function settlePositionRewards(pos: PositionRecord): Effect.Effect<void, never> {
        // oxlint-disable-next-line complexity -- rent-floor gate + claim result bookkeeping.
        return Effect.gen(function* () {
          const poolAddress = pos.poolAddress;
          if (!pos.positionPubKey || !config.farmRewardsEnabled) return;
          const readRewards = adapter.getClaimableRewardsUsd;
          if (readRewards !== undefined) {
            const rewardRead = yield* readRewards(poolAddress, pos.positionPubKey).pipe(
              Effect.map((usd) => ({ ok: true as const, usd })),
              Effect.catch(() => Effect.succeed({ ok: false as const, usd: null })),
            );
            const floor = evaluateRewardClaimRentFloor(
              rewardRead.ok ? rewardRead.usd : null,
              effectiveSolPriceUsd(entrySolPriceUsd, config.solPriceUsd),
              config.harvestTxCostUsdEst ?? 0.001,
            );
            if (!floor.approved) {
              logger.info(floor.reason, {
                pool: poolAddress,
                position: pos.positionId,
                pendingRewardsUsd: rewardRead.ok ? rewardRead.usd : null,
                floorUsd: Number.isFinite(floor.floorUsd) ? floor.floorUsd : null,
              });
              return;
            }
          }
          const rewardResult = yield* adapter
            .claimRewards(poolAddress, pos.positionPubKey)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (rewardResult && !rewardResult.skipped && rewardResult.rewards.length > 0) {
            const rewardSummary = summarizeRewardClaim(rewardResult.rewards);
            console.info("Farm rewards claimed", {
              pool: poolAddress,
              rewards: rewardResult.rewards,
              totalUsd: rewardSummary.totalUsd,
              txSignatures: rewardResult.txSignatures,
            });
            pos.cumulativeRewardsClaimedUsd += rewardSummary.totalUsd;
            // Re-arm the shared claim gate: lastFeeClaimAt means "last
            // on-chain claim of either kind" — a successful reward claim is
            // a real claim tx, so the position waits one full interval
            // before the next claim pass even when swap fees are zero
            // (their claim path never updates the timestamp on a zero
            // result, which would otherwise re-fire every scan cycle).
            pos.lastFeeClaimAt = Date.now();
            yield* persist(`savePosition ${pos.positionId}`, db.savePosition(pos));
            yield* db
              .savePositionEvent({
                id: randomUUID(),
                poolAddress,
                positionPubKey: pos.positionPubKey,
                positionId: pos.positionId,
                event: "CLAIM",
                valueUsd: rewardSummary.totalUsd > 0 ? rewardSummary.totalUsd : null,
                feesUsd: null,
                price: null,
                metadata: buildRewardClaimMetadata({
                  txSignatures: rewardResult.txSignatures,
                  rewards: rewardResult.rewards,
                }),
                createdAt: Date.now(),
              })
              .pipe(Effect.catch(() => Effect.void));
            if (rewardSummary.unpricedCount > 0) {
              yield* memory
                .upsert({
                  category: "warning",
                  content: `Claimed ${rewardSummary.unpricedCount} farm reward(s) for ${poolAddress} without USD pricing — raw amounts recorded in position_events.`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
            }
          }
        });
      }

      // G4 economic harvest gate (rule: never spend $0.80 to realize $1.00).
      // Returns proceed=false when the on-chain claim must be skipped this
      // cycle, plus the pending USD figure (when a reader exists) so the
      // compound pre-check can reuse the same read without another RPC call.
      interface HarvestGateCheck {
        readonly proceed: boolean;
        readonly pendingUsd: number | null;
        readonly hasPendingReader: boolean;
      }
      function checkHarvestGate(pos: PositionRecord): Effect.Effect<HarvestGateCheck, never> {
        const poolAddress = pos.poolAddress;
        const positionPubKey = pos.positionPubKey;
        if (!positionPubKey) {
          return Effect.succeed({ proceed: true, pendingUsd: null, hasPendingReader: false });
        }
        const getClaimableFeesUsd = adapter.getClaimableFeesUsd;
        if (!getClaimableFeesUsd) {
          return Effect.succeed({ proceed: true, pendingUsd: null, hasPendingReader: false });
        }
        return Effect.gen(function* () {
          const read = yield* getClaimableFeesUsd(poolAddress, positionPubKey).pipe(
            Effect.map((netUsd) => ({ ok: true as const, netUsd })),
            Effect.catch(() => Effect.succeed({ ok: false as const, netUsd: null })),
          );
          if (!read.ok) {
            console.warn(
              `[harvest-gate] claim skipped on ${poolAddress} (${pos.positionId}): pending read failed — claim skipped this cycle (poll backs off ≤1h; exit sweep still credits)`,
            );
            return { proceed: false, pendingUsd: null, hasPendingReader: true };
          }
          const gate = evaluateHarvestGate(read.netUsd, config);
          if (!gate.approved) {
            console.warn(
              `[harvest-gate] claim skipped on ${poolAddress} (${pos.positionId}): ${gate.reason}`,
            );
            return { proceed: false, pendingUsd: read.netUsd, hasPendingReader: true };
          }
          return { proceed: true, pendingUsd: read.netUsd, hasPendingReader: true };
        });
      }

      // One position's full claim cycle: rewards, harvest gate, swap-fee
      // claim, optional accumulation destination, optional auto-compound.
      function claimPositionFees(pos: PositionRecord): Effect.Effect<void, never> {
        const feeDestination = config.feeDestination ?? "compound";
        const autoCompoundMode =
          config.autoCompoundFees === true &&
          config.paperTrading === false &&
          feeDestination === "compound";
        function compoundRebalanceGasCostUsd(): number {
          return (
            config.rebalanceGasCostSol * effectiveSolPriceUsd(entrySolPriceUsd, config.solPriceUsd)
          );
        }
        function compoundHeadroomUsdFor(): number {
          const poolExposureUsd = Array.from(trackedPositions.values())
            .filter((tracked) => tracked.poolAddress === pos.poolAddress)
            .reduce((sum, tracked) => sum + Math.max(tracked.currentValueUsd, 0), 0);
          const openPositionsForHeadroom = Array.from(trackedPositions.values()).map(
            toRiskPosition,
          );
          const portfolioValueUsd = resolveRedeployPortfolioValueUsd(
            config.paperTrading === true,
            adapter.hasWallet(),
            paperCashUsd,
            lastWalletBalanceUsd,
            openPositionsForHeadroom,
          );
          return compoundAllocationHeadroomUsd({
            portfolioValueUsd,
            maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
            poolExposureUsd,
          });
        }
        interface CompoundPrecheckDecision {
          readonly proceed: boolean;
          readonly reason: string;
        }
        function compoundPrecheck(
          pendingUsd: number | null,
          hasPendingReader: boolean,
          headroomUsd: number,
        ): CompoundPrecheckDecision {
          if (!autoCompoundMode) return { proceed: true, reason: "" };
          if (pos.outOfRangeSince !== null) {
            return {
              proceed: false,
              reason: "position out of range — fees stay pending until in range or exit sweep",
            };
          }
          if (pos.valueMarkKnown === false) {
            return { proceed: false, reason: "position mark unknown/stale — compounding skipped" };
          }
          if (headroomUsd <= 0) {
            return {
              proceed: false,
              reason: "per-pool allocation headroom exhausted — fees stay pending",
            };
          }
          if (hasPendingReader && pendingUsd != null) {
            const targetUsd = resolveCompoundTargetUsd({
              netFeesUsd: pendingUsd,
              headroomUsd,
            });
            const gate = evaluateCompoundGate({
              netFeesUsd: targetUsd,
              minCompoundFeesUsd: config.minCompoundFeesUsd,
              compoundGasBufferUsd: config.compoundGasBufferUsd,
              rebalanceGasCostUsd: compoundRebalanceGasCostUsd(),
            });
            if (!gate.approved) {
              return { proceed: false, reason: gate.reason };
            }
          }
          return { proceed: true, reason: "" };
        }
        interface CompoundClaimCheck {
          readonly skip: boolean;
          readonly headroomUsd: number;
        }
        function maybeSkipCompoundClaim(
          harvest: HarvestGateCheck,
        ): Effect.Effect<CompoundClaimCheck, never> {
          return Effect.gen(function* () {
            if (!autoCompoundMode) return { skip: false, headroomUsd: 0 };
            const headroomUsd = compoundHeadroomUsdFor();
            const precheck = compoundPrecheck(
              harvest.pendingUsd,
              harvest.hasPendingReader,
              headroomUsd,
            );
            if (precheck.proceed) return { skip: false, headroomUsd };
            console.info(
              `[compound-wait] swap-fee claim skipped on ${pos.poolAddress} (${pos.positionId}) — ${precheck.reason}`,
            );
            yield* stampClaimPoll(pos.positionId);
            return { skip: true, headroomUsd };
          });
        }
        // Fire-and-forget platform-fee report; a delivery failure never blocks the cycle.
        function reportCollectedFees(
          poolAddress: string,
          result: ClaimFeesResult,
        ): Effect.Effect<void, never> {
          if (!hasPlatformFeeSplit(result)) return Effect.void;
          return Effect.forkChild(
            adapter
              .reportFeeCollection({
                poolAddress,
                ...(pos.positionPubKey != null && { positionPubkey: pos.positionPubKey }),
                feeX: result.feeX,
                feeY: result.feeY,
                platformFeeX: result.platformFeeX,
                platformFeeY: result.platformFeeY,
                tier,
                txSignature: result.txSignature,
                ...(result.feeTransferTxSignature != null && {
                  feeTransferTxSignature: result.feeTransferTxSignature,
                }),
                ...(result.operatorFeeX != null && {
                  operatorFeeX: result.operatorFeeX,
                }),
                ...(result.operatorFeeY != null && {
                  operatorFeeY: result.operatorFeeY,
                }),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.sync(() =>
                    console.error("reportFeeCollection failed", { cause: String(cause) }),
                  ),
                ),
              ),
          ).pipe(Effect.asVoid);
        }

        function convertClaimedFees(
          poolAddress: string,
          result: ClaimFeesResult,
          feeDestination: "accumulate-quote" | "accumulate-sol",
          bookedNetFeesUsd: number,
        ): Effect.Effect<void, never> {
          return Effect.gen(function* () {
            const liveConversion = adapter.convertClaimedFees
              ? adapter
                  .convertClaimedFees(poolAddress, feeDestination, result.netFeeX, result.netFeeY)
                  .pipe(Effect.catch(() => Effect.succeed(null)))
              : Effect.succeed(null);
            const conversion = config.paperTrading
              ? Effect.succeed({
                  destination: feeDestination,
                  outputAtomic: 0n,
                  outputUsd: null,
                  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                  txSignatures: [] as ReadonlyArray<string>,
                })
              : liveConversion;
            const converted = yield* conversion;
            if (converted) {
              // Book the conversion shortfall: fees were credited to
              // cumulativeFeesClaimedUsd at their pre-swap mint value, but
              // the swap keeps slippage + Jupiter fees. Without this debit
              // the loss vanishes from realized PnL entirely (at $5 sizes
              // one conversion can cost more than the claim). Paper mode
              // reports outputUsd null → no adjustment (no tx happened).
              const shortfallUsd =
                converted.outputUsd != null &&
                Number.isFinite(converted.outputUsd) &&
                Number.isFinite(bookedNetFeesUsd)
                  ? Math.max(0, bookedNetFeesUsd - converted.outputUsd)
                  : 0;
              if (shortfallUsd > 0) {
                pos.cumulativeFeesClaimedUsd = Math.max(
                  0,
                  pos.cumulativeFeesClaimedUsd - shortfallUsd,
                );
                yield* persist(`savePosition ${pos.positionId}`, db.savePosition(pos));
              }
              yield* db
                .savePositionEvent({
                  id: randomUUID(),
                  poolAddress,
                  positionPubKey: pos.positionPubKey,
                  positionId: pos.positionId,
                  event: "CLAIM",
                  valueUsd: converted.outputUsd,
                  feesUsd: null,
                  price: null,
                  metadata: {
                    kind: "fee_accumulation",
                    destination: converted.destination,
                    outputAtomic: converted.outputAtomic.toString(),
                    txSignatures: converted.txSignatures,
                    conversionShortfallUsd: shortfallUsd,
                  },
                  createdAt: Date.now(),
                })
                .pipe(Effect.catch(() => Effect.void));
            }
          });
        }

        // F3: fee compounding — if AUTO_COMPOUND_FEES is on and the net
        // fees cleared the cost threshold, redeposit them into the same range.
        // The top-up is capped at the remaining per-pool allocation headroom;
        // any fees beyond the cap stay in the wallet (already credited).
        function compoundPositionFees(
          poolAddress: string,
          netFeesUsd: number,
          netFeeX: number,
          netFeeY: number,
          headroomUsd: number,
        ): Effect.Effect<void, never> {
          return Effect.gen(function* () {
            const positionPubKey = pos.positionPubKey;
            if (!positionPubKey || !autoCompoundMode) return;
            const compoundUsd = resolveCompoundTargetUsd({ netFeesUsd, headroomUsd });
            const compoundGate = evaluateCompoundGate({
              netFeesUsd: compoundUsd,
              minCompoundFeesUsd: config.minCompoundFeesUsd,
              compoundGasBufferUsd: config.compoundGasBufferUsd,
              rebalanceGasCostUsd: compoundRebalanceGasCostUsd(),
            });
            if (!compoundGate.approved) {
              console.warn(
                `[compound] skipped for ${poolAddress} (${pos.positionId}): ${compoundGate.reason}`,
              );
              return;
            }
            const scale = netFeesUsd > 0 ? compoundUsd / netFeesUsd : 0;
            console.info(
              `[compound] Redeeming ${compoundUsd.toFixed(2)} of ${netFeesUsd.toFixed(2)} fees back into ${poolAddress} — ${compoundGate.reason}`,
            );
            // Atomic rebalance into the same range with the just-claimed
            // net fees as top-up, so the claimed fees become new liquidity
            // in the preserved position (no close+reopen).
            const topUp = {
              amountXAtomic: BigInt(Math.max(Math.floor(netFeeX * scale), 0)),
              amountYAtomic: BigInt(Math.max(Math.floor(netFeeY * scale), 0)),
            };
            const compoundResult =
              topUp.amountXAtomic === 0n && topUp.amountYAtomic === 0n
                ? null
                : yield* adapter
                    .rebalancePosition(
                      poolAddress,
                      positionPubKey,
                      pos.lowerBinId,
                      pos.upperBinId,
                      topUp,
                      preservedEntryDistribution(pos),
                    )
                    .pipe(
                      Effect.tap((r) =>
                        Effect.sync(() =>
                          console.info("Compound rebalance succeeded", {
                            pool: poolAddress,
                            position: r.positionPubKey,
                          }),
                        ),
                      ),
                      Effect.catch((err) => {
                        console.warn("Compound rebalance failed", {
                          pool: poolAddress,
                          err: err instanceof Error ? err.message : String(err),
                        });
                        return Effect.succeed(null);
                      }),
                    );
            if (compoundResult) {
              if (compoundResult.positionPubKey !== pos.positionId) {
                // Defensive re-key (same contract as the atomic rebalance
                // path): the identity and its row move with the pubkey.
                trackedPositions.delete(pos.positionId);
                yield* persist(
                  `deletePosition ${pos.positionId}`,
                  db.deletePosition(pos.positionId),
                );
                pos.positionId = compoundResult.positionPubKey;
                trackedPositions.set(pos.positionId, pos);
              }
              pos.positionPubKey = compoundResult.positionPubKey;
              pos.lastRebalanceAt = Date.now();
              // Compounded fees become new cost basis; currentValue/highest
              // adjust in lockstep so PnL and the trailing stop stay honest
              // (see applyCompoundToCostBasis in engine/pnl.ts). Only the
              // compounded portion joins basis; the uncapped remainder stays
              // credited to cumulative fees.
              const compounded = applyCompoundToCostBasis({
                depositedUsd: pos.depositedUsd,
                currentValueUsd: pos.currentValueUsd,
                highestValueUsd: pos.highestValueUsd,
                compoundedFeesUsd: compoundUsd,
              });
              pos.depositedUsd = compounded.depositedUsd;
              pos.currentValueUsd = compounded.currentValueUsd;
              pos.highestValueUsd = compounded.highestValueUsd;
              yield* persist(`savePosition ${pos.positionId}`, db.savePosition(pos));
              yield* db
                .savePositionEvent({
                  id: randomUUID(),
                  poolAddress,
                  positionPubKey: pos.positionPubKey,
                  positionId: pos.positionId,
                  event: "COMPOUND",
                  valueUsd: compoundUsd,
                  feesUsd: null,
                  price: null,
                  metadata: {
                    savingsUsd: compoundGate.savingsUsd,
                    compoundedFeesUsd: compoundUsd,
                    deferredFeesUsd: Math.max(netFeesUsd - compoundUsd, 0),
                    headroomUsd,
                    txSignatures: compoundResult.txSignatures,
                  },
                  createdAt: Date.now(),
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* memory
                .upsert({
                  category: "pattern",
                  content: `Auto-compounded $${compoundUsd.toFixed(2)} fees into ${poolAddress} (savings $${compoundGate.savingsUsd.toFixed(2)})`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
            }
          });
        }

        return Effect.gen(function* () {
          const poolAddress = pos.poolAddress;
          if (
            pos.positionPubKey &&
            isClaimIntervalElapsed(pos.lastFeeClaimAt, Date.now(), config.feeClaimIntervalMs) &&
            claimPollDue(pos.positionId)
          ) {
            // Harvest gate BEFORE reward settlement: a reward claim re-arms
            // lastFeeClaimAt=now, which would make the ≤1h poll stamp moot
            // (next eligibility = max(interval, poll) = 24h default) and
            // delay the fee claim a full interval whenever rewards claimed.
            const harvest = yield* checkHarvestGate(pos);
            if (!harvest.proceed) {
              yield* stampClaimPoll(pos.positionId);
              return;
            }
            yield* settlePositionRewards(pos);
            // Auto-compound pre-check: skip the swap-fee claim entirely while
            // the fees are too small to compound (or the position is out of
            // range / at its per-pool cap) so they stay pending in the
            // position instead of being swept to the wallet on every interval.
            const compoundCheck = yield* maybeSkipCompoundClaim(harvest);
            if (compoundCheck.skip) return;
            const result = yield* adapter
              .claimFees(
                poolAddress,
                pos.positionPubKey,
                platformFeeRate,
                revenueShareEnabled,
                revenueShareOperatorPct,
                revenueConfigResult.feeWalletAddress,
              )
              .pipe(
                Effect.tap((r) =>
                  Effect.sync(() =>
                    console.info("Fees claimed", {
                      pool: poolAddress,
                      tier,
                      feeX: r.feeX,
                      feeY: r.feeY,
                      platformFeeX: r.platformFeeX,
                      platformFeeY: r.platformFeeY,
                      netFeeX: r.netFeeX,
                      netFeeY: r.netFeeY,
                      tx: r.txSignature,
                    }),
                  ),
                ),
                Effect.catch(() => Effect.succeed(null)),
              );
            if (!hasClaimableFees(result)) {
              yield* stampClaimPoll(pos.positionId);
              return;
            }
            claimPollNextAtMs.delete(pos.positionId);
            // Unknown or non-finite USD stays NULL in the fee ledger and is
            // treated as zero only for gates that require a numeric input.
            const netFeesUsd = finiteClaimFeesUsd(result.netFeesUsd);
            const netFeesUsdForGates = netFeesUsd ?? 0;
            yield* db
              .saveFeeClaim(buildFeeClaimRow(poolAddress, pos.positionPubKey, result))
              .pipe(Effect.catch(() => Effect.void));
            pos.lastFeeClaimAt = Date.now();
            pos.cumulativeFeesClaimedUsd += netFeesUsdForGates;
            yield* persist(`savePosition ${pos.positionId}`, db.savePosition(pos));

            yield* db
              .savePositionEvent({
                id: randomUUID(),
                poolAddress,
                positionPubKey: pos.positionPubKey,
                positionId: pos.positionId,
                event: "CLAIM",
                valueUsd: null,
                feesUsd: netFeesUsd,
                price: null,
                metadata: {
                  txSignature: result.txSignature,
                  feeTransferTxSignature: result.feeTransferTxSignature ?? null,
                },
                createdAt: Date.now(),
              })
              .pipe(Effect.catch(() => Effect.void));

            yield* reportCollectedFees(poolAddress, result);
            yield* alertSvc.recordFeeClaim(poolAddress, netFeesUsdForGates);
            if (feeDestination !== "compound") {
              yield* convertClaimedFees(poolAddress, result, feeDestination, netFeesUsdForGates);
              return;
            }
            yield* compoundPositionFees(
              poolAddress,
              netFeesUsdForGates,
              result.netFeeX,
              result.netFeeY,
              compoundCheck.headroomUsd,
            );
          }
        });
      }

      for (const pos of trackedPositions.values()) {
        if (pos.closePendingVerificationAt != null) continue;
        yield* claimPositionFees(pos);
      }
    });

  // ─── Run initial cycle and schedule ────────────────────────────────────────

  yield* memory.initialize().pipe(Effect.catch(() => Effect.void));

  let shuttingDown = false;
  // Lifecycle-owned Orca paper refresh: polls at the Orca interval regardless
  // of the Meteora scan cadence. The callback still enforces both config gates,
  // the in-flight guard, and the refresh interval; shutdown interrupts the loop.
  const orcaPaperRefreshFiber = yield* forkOrcaPaperRefreshLoop({
    enabled: config.orcaPaperEnabled === true,
    paperTrading: config.paperTrading === true,
    intervalMs: config.orcaPaperRefreshIntervalMs,
    isShuttingDown: () => shuttingDown,
    refresh: (nowMs) => scheduleOrcaPaperRefresh(nowMs),
  });

  // Run first cycle
  yield* runScanCycle();

  // ─── TX-history backfill (AX-X, opt-in) ────────────────────────────────────
  // Fire-and-forget beside reconcile: a due sweep is forked as a child fiber
  // and never blocks the scan cycle; failures are logged fail-open with the
  // watermark retained (the sweep itself reports failed/partial, never throws
  // on the happy path — the catch-all is belt-and-braces).
  let lastTxHistorySweepAtMs = 0;
  let txHistorySweepInFlight = false;
  const txHistoryDb: TxHistoryDb = {
    getPosition: (id) => Effect.runPromise(db.getPosition(id)),
    getMetadata: (key) => Effect.runPromise(db.getMetadata(key)),
    setMetadata: (key, value) => Effect.runPromise(db.setMetadata(key, value)),
    savePosition: (pos) => Effect.runPromise(db.savePosition(pos)),
    savePositionEvent: (event) => Effect.runPromise(db.savePositionEvent(event)),
  };
  const txHistorySweepDue = (
    sweepConfig: {
      readonly enabled: boolean;
      readonly lookbackDays: number;
      readonly intervalMs: number;
      readonly maxSigsPerSweep: number;
    },
    nowMs: number,
  ): boolean =>
    !txHistorySweepInFlight &&
    shouldRunTxHistorySweep(
      sweepConfig,
      config.paperTrading === true,
      lastTxHistorySweepAtMs,
      nowMs,
    );
  const maybeScheduleTxHistoryBackfill = (scanSetPools: ReadonlySet<string>) =>
    Effect.gen(function* () {
      const sweepConfig = {
        enabled: config.txHistoryReconcileEnabled === true,
        lookbackDays: config.txHistoryLookbackDays ?? 30,
        intervalMs: config.txHistoryIntervalMs ?? 3_600_000,
        maxSigsPerSweep: config.txHistoryMaxSigsPerSweep ?? 5000,
      };
      const nowMs = Date.now();
      if (!txHistorySweepDue(sweepConfig, nowMs)) return;
      lastTxHistorySweepAtMs = nowMs;
      // Dedicated TX-history pool (defaults to the adapter's URLs when
      // TX_HISTORY_RPC_URL/TX_HISTORY_RPC_FALLBACK_URL are unset/empty). An
      // exhausted leg parks and fails over to another leg instead of wedging
      // every sweep, and the sweep paces its own JSON-RPC calls so keyless
      // public endpoints never burst or compete with adapter wallet reads.
      // Enhanced transactions stay optional — with no Helius host/key on any
      // tx-history leg the sweep runs the keyless standard-RPC scan.
      const txHistoryRpcUrls = parseRpcPoolUrls(
        config.txHistoryRpcUrl ?? config.solanaRpcUrl,
        config.txHistoryRpcFallbackUrl ?? config.solanaRpcFallbackUrl,
      );
      const chain = createHttpTxHistoryChain({
        rpcUrls: txHistoryRpcUrls,
        rpcMinIntervalMs:
          config.txHistoryRpcMinIntervalMs ?? DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS,
        walletAddress: adapter.getWalletAddress() ?? undefined,
        enhancedHost:
          txHistoryRpcUrls
            .map((url) => resolveHeliusEnhancedHost(url))
            .find((host) => host !== null) ?? null,
        heliusApiKey: config.heliusApiKey,
        resolvePool: async (poolAddress) => {
          const pool = await Effect.runPromise(
            adapter.getPoolState(poolAddress).pipe(Effect.catch(() => Effect.succeed(null))),
          );
          return pool === null
            ? null
            : {
                tokenX: pool.tokenX,
                tokenY: pool.tokenY,
                tokenXSymbol: pool.tokenXSymbol,
                tokenYSymbol: pool.tokenYSymbol,
                activeBinId: pool.activeBinId,
              };
        },
      });
      const sweep = Effect.tryPromise(() =>
        runTxHistorySweep({
          config: sweepConfig,
          walletAddress: adapter.getWalletAddress(),
          paperTrading: config.paperTrading === true,
          adoptExternalPositions: config.reconcileAdoptExternalPositions !== false,
          scanSetPools,
          db: txHistoryDb,
          chain,
        }),
      ).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            logger.info("Tx-history backfill sweep finished", { ...result });
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            logger.warn("Tx-history backfill sweep failed (fail-open)", { error: String(cause) });
          }),
        ),
      );
      txHistorySweepInFlight = true;
      yield* Effect.forkChild(
        sweep.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              txHistorySweepInFlight = false;
            }),
          ),
        ),
      );
    });

  const runScheduledCycle = Effect.gen(function* () {
    if (shuttingDown) return;
    if (reconcileRequestedPools.size > 0) {
      logger.warn("Reconciling pools flagged by failed atomic rebalances", {
        pools: [...reconcileRequestedPools],
      });
    }
    const reconcilePools = [
      ...new Set([
        ...approvedPoolAddresses,
        ...marketScanPools,
        ...autonomousCandidatePoolAddresses,
        ...reconcileRequestedPools,
      ]),
    ];
    const reconcileResult = yield* reconcilePositions(
      adapter,
      db,
      memory,
      trackedPositions,
      reconcilePools,
      config.reconcileAdoptExternalPositions !== false,
      // Paper books never adopt chain positions (see initial reconcile).
      config.paperTrading === true,
    );
    reconcileRequestedPools.clear();
    refreshPoolsToScan(reconcileResult);
    yield* maybeScheduleTxHistoryBackfill(new Set(reconcilePools));
    yield* claimAllFees();
    yield* checkForAutoUpdate(config, db);
    yield* runScanCycle();
  }).pipe(
    Effect.catch((err) =>
      Effect.sync(() => {
        console.error("Cycle error:", err);
      }),
    ),
  );

  // Start-time pacing: the next cycle is scheduled from the PREVIOUS
  // cycle's start, not its completion. Sleep-then-cycle drifted the
  // effective cadence to interval+duration (120s nominal → 261s actual on
  // the box: −54% cycles/day, and every cycle-counted gate silently
  // stretched). An overrun starts the next cycle immediately and warns —
  // cycles still never overlap (single fiber).
  const schedulerFiber = yield* Effect.forkChild(
    Effect.gen(function* () {
      // First scheduled cycle lands one interval after boot (the startup
      // cycle above already ran); later cycles pace start-to-start.
      let nextStartAtMs = Date.now() + config.scanIntervalMs;
      while (!shuttingDown) {
        const waitMs = nextStartAtMs - Date.now();
        if (waitMs > 0) yield* Effect.sleep(waitMs);
        const startedAtMs = Date.now();
        yield* runScheduledCycle;
        const elapsedMs = Date.now() - startedAtMs;
        if (elapsedMs > config.scanIntervalMs) {
          logger.warn(
            "Scan cycle overran its interval — next cycle starts immediately (cadence slips until cycles fit)",
            { elapsedMs, intervalMs: config.scanIntervalMs },
          );
        }
        nextStartAtMs = startedAtMs + config.scanIntervalMs;
      }
    }),
  );

  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`Received ${signal} — shutting down`);
    // Report a final "stopped" heartbeat so Telegram /status does not keep serving
    // a stale "running" until the 30-minute KV TTL expires. Awaited inline (with a
    // hard timeout) BEFORE process.exit so the fetch is not killed mid-flight; the
    // per-cycle "running" report stays fire-and-forget.
    const pnl = computeCycleUnrealizedPnl(trackedPositions);
    Effect.runFork(
      Effect.gen(function* () {
        yield* Fiber.interrupt(schedulerFiber);
        yield* interruptOrcaPaperRefreshLoop(orcaPaperRefreshFiber);
        yield* postEngineStatus("stopped", trackedPositions.size, pnl).pipe(
          Effect.timeout("4 seconds"),
          Effect.catch(() => Effect.void),
        );
      }).pipe(Effect.ensuring(Effect.sync(() => process.exit(0)))),
    );
  };

  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

  return yield* Fiber.join(schedulerFiber);
});
