/**
 * Runtime contract for the live program state and helper closures. Generated
 * from the original program.ts closure so every moved statement keeps its
 * exact inferred type.
 */

import type { DailyBaselineSeedContributions, DailyEquityBaseline } from "../autonomous-runtime.js";
import type { CapitalPolicy } from "../capital-policy.js";
import type { AppConfig } from "../config-service.js";
import type { AdvisoryConsult } from "./advisory-plugin.js";
import type { AutonomousExecutionContext } from "./execution-context.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { evaluateHolderClusterGate } from "./holder-cluster-gate.js";
import type {
  FreezeLegStatus,
  FreezeTrustClassification,
  HotWindowCycleConfig,
  PoolDriftMetrics,
  PoolStatsOutcome,
  TailPosition,
} from "./live-program-model.js";
import type { PositionReconcileResult } from "./position-reconcile.js";
import type { RunnerSlotClaim } from "./runner-slot-claim.js";
import type { PositionRecord } from "../db-service.js";
import type { DlmmProPoolObservation } from "../dlmm-pro-market-service.js";
import type { evaluateDlmmProPaperLane } from "../dlmm-pro-paper-service.js";
import type { DexscreenerPoolStats } from "../dexscreener-service.js";
import type { DiscoveredStatsCache } from "../discovered-stats-cache.js";
import type { EntryFailureBackoff } from "../entry-backoff.js";
import type { FallingKnifeHysteresisTracker } from "../falling-knife.js";
import type { EquityPeakSpikeCorroborator } from "../pnl.js";
import type { TremorTracker } from "../tremor-exit.js";
import type { GeckoPoolStats } from "../gecko-terminal-service.js";
import type { LaunchPoolRank } from "../launch-gate.js";
import type { MarketPoolRank } from "../market-gate.js";
import type { MarketHerdingAssessment, MarketStage, MarketStageResult } from "../market-stage.js";
import type { OrcaPoolObservation } from "../orca-market-service.js";
import type { evaluateOrcaPaperLane } from "../orca-paper-service.js";
import type { DecisionExecPool } from "../paper-ledger.js";
import type { LedgerKellyInputs } from "../lp-position-sizing.js";
import type { PoolPnlObservation } from "../pool-pnl-kill-switch.js";
import type { PositionRangeStats } from "../range-stats.js";
import type { RaydiumPoolObservation } from "../raydium-market-service.js";
import type { evaluateRaydiumPaperLane } from "../raydium-paper-service.js";
import type {
  DlmmProMarketApi,
  EntryPrepService,
  MeteoraDatapiObservation,
  MeteoraPoolStats,
  OrcaMarketApi,
  RaydiumMarketApi,
  RiskResult,
} from "../services.js";
/** Normal-lane ENTER sizing facts handed to an advisory host (no plugin types). */
export interface NormalEnterAdvisoryFacts {
  readonly fullSizeUsd: number;
  readonly minSizeUsd?: number | undefined;
  readonly checkExpectedProfit: (sizeUsd: number) => Effect.Effect<boolean, never>;
}

/** Normal-lane ENTER sizing result: null = expected-profit blocked. */
export interface NormalEnterAdvisoryResult {
  readonly positionSizeUsd: number;
  readonly halved: boolean;
  readonly stress: number;
}

/** Placement evidence for an executed ENTER, linked back to its verdict row. */
export interface EnteredPositionLink {
  readonly cycleId: string;
  readonly poolAddress: string;
  readonly positionIds: readonly string[];
  readonly ladderPairId: string | undefined;
  readonly sizingVerdictId: number | null;
}

/** Advisory host contract owned by a plugin (e.g. System One). */
export interface AdvisoryHost {
  readonly id: string;
  /** Startup state: clear every plugin-owned per-process/per-cycle field. */
  resetCycleState(rt: LiveProgramRuntime): void;
  /** Per-cycle clears (entered positions, cached consults). */
  clearCycleBookkeeping(rt: LiveProgramRuntime): void;
  /** Hydrate persisted gate/budget/verdict-cache state when enabled+ready. */
  hydrate(rt: LiveProgramRuntime): Effect.Effect<void, never>;
  /** True when the advisory target is configured and needs the closed ledger. */
  needsClosedLedger(rt: LiveProgramRuntime): boolean;
  /** Per-pool shadow consult; records the consult on the frame's advisory state. */
  runShadowLog(rt: LiveProgramRuntime, frame: LivePoolFrame): Effect.Effect<AdvisoryConsult, never>;
  /** Start a scan cycle's deferred-consult queue for the given pool count. */
  beginScanCycle(rt: LiveProgramRuntime, poolCount: number): void;
  /** Flush deferred batch consults at the scan boundary. */
  flushBatch(rt: LiveProgramRuntime, cycleId: string): Effect.Effect<void, never>;
  /** Normal-lane ENTER sizing (expected-profit gate + advisory sizing). */
  resolveNormalEnter(
    rt: LiveProgramRuntime,
    frame: LivePoolFrame,
    facts: NormalEnterAdvisoryFacts,
  ): Effect.Effect<NormalEnterAdvisoryResult | null, never>;
  /** Record an executed ENTER for advisory verdict linkage. */
  recordEnteredPosition(
    rt: LiveProgramRuntime,
    link: EnteredPositionLink,
  ): Effect.Effect<void, never>;
  /** Daily retention prune of plugin-owned persisted rows. */
  pruneRetention(rt: LiveProgramRuntime, nowForPrune: number): Effect.Effect<void, never>;
}

import type {
  StalePositionReadThresholds,
  StalePositionReadTracker,
} from "../stale-position-read.js";
import type { EvolvableThresholds, LaneId, LaneOutcomeRecord } from "../strategy-service.js";
import type { UniverseSafetyExclusion } from "../universe-safety-exclusion.js";
import type { TaSignal } from "../ta-signals.js";
import type { TokenRiskSignal } from "../token-risk-service.js";
import type { TxHistoryDb } from "../tx-history-reconcile.js";
import type {
  AgentCycle,
  AgentDecision,
  AgentProposal,
  BinArray,
  DlmmProPaperPositionRecord,
  EntryStrategySpec,
  EntryStrategyType,
  OrcaPaperPositionRecord,
  PoolMetrics,
  SnapshotAnchor,
  PoolState,
  RaydiumPaperPositionRecord,
  SignalWeights,
  TokenCandidateRecord,
} from "../types.js";
import type { WashEvidence } from "../wash-forensics.js";
import type * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";

type MintAuthorityAuth = Effect.Success<
  ReturnType<
    (mintAddress: string) => Effect.Effect<
      {
        mintAuthority: string | null;
        freezeAuthority: string | null;
        transferFeeEnabled?: boolean;
        tokenProgram?: "token" | "token-2022";
        token2022Safe?: boolean;
        token2022RejectReasons?: ReadonlyArray<string>;
        token2022Extensions?: ReadonlyArray<string>;
      },
      Error
    >
  >
> | null;

export interface LiveProgramRuntime {
  config: AppConfig;
  microSol: {
    minEntryLamports: bigint;
    gasReserveLamports: bigint;
    wrapBufferLamports: bigint;
  };
  /** AX-DERIVE: derived per cycle from measured entry overhead, floored by the
   *  static SOL_MIN_ENTRY_LAMPORTS. Read this, never the config value. */
  solMinEntryLamports: bigint;
  /** AX-DERIVE: derived per cycle from measured tx fees, floored by the static
   *  SOL_GAS_RESERVE_LAMPORTS. */
  solGasReserveLamports: bigint;
  solWrapBufferLamports: bigint;
  entryFloorUsd: () => number;
  /** AX-DERIVE: the inputs the per-position derivations share for this cycle. */
  derivedMoney: {
    costs: import("../hold-policy.js").CloseCostKnobs;
    /** Smallest pending-fee balance that clears both harvest-gate clauses. */
    gateFloorUsd: number | null;
    holdingDays: number;
  };
  /** The cycle's `[derived-money]` audit row snapshot. */
  derivedMoneySnapshot: import("../derived-money-path.js").DerivedMoneySnapshot;
  /** Recompute + publish the snapshot (called at cycle start and when the SOL
   *  price lands). */
  refreshDerivedMoney: () => Effect.Effect<void, never>;
  /** The holding period the expected-profit gate prices fees over. */
  derivedHoldingDays: () => number;
  /**
   * AX-CAP: the cycle's derived capital policy for `equityUsd` (memoized per
   * equity value, so one derivation serves every pool in a cycle). Returns
   * `"off"` when the percentages are unset and `"refused"` on degenerate
   * input, so callers fall back to their static value via `??`.
   */
  capitalPolicyFor: (equityUsd: number) => CapitalPolicy;
  /** The policy for the CURRENT cycle equity (cash ledger + open marks). */
  capitalPolicyForCycle: () => CapitalPolicy;
  /**
   * The derived minimum ticket for the current cycle (0 when the policy is off),
   * for call sites that need the floor without threading equity through.
   */
  capitalMinTicketUsd: () => number;
  /**
   * Effective position cap: the derived `maxPositions` when the policy is
   * live, else the static `MAX_OPEN_POSITIONS`. This — not the raw config
   * value — is what every slot gate must read.
   */
  effectiveMaxOpenPositions: () => number;
  /** AX-DERIVE: the ENTER minimum expected net for a candidate of this size —
   *  one modeled round trip, floored by EXPECTED_PROFIT_MIN_NET_USD. */
  expectedProfitMinNetUsdFor: (input: {
    readonly sizeUsd: number;
    readonly holdingDays: number;
  }) => import("../derived-money-path.js").DerivedNumber;
  minEntrySizeUsdFor: (equityUsd: number) => number;
  maxEntrySizeUsdFor: (equityUsd: number) => Promise<number>;
  /** Global ENTER percentage ceiling (`MAX_ENTRY_SIZE_PCT`) for this equity, or
   *  `undefined` while a DERIVED capital policy owns per-position sizing. */
  percentageEntryCeilingPctFor: (equityUsd: number) => number | undefined;
  /** Equity the capital accessors measure against: cash ledger + open marks. */
  currentEquityUsd: () => number;
  /** AX-CAP stage 2: lane ceilings (launch / runner), each equity-scaled when
   *  its percentage knob is set and never above the ticket ceiling. */
  launchPositionMaxSizeUsdFor: (equityUsd: number) => Promise<number>;
  runnerMaxSizeUsdFor: (equityUsd: number) => Promise<number>;
  adapter: import("../services.js").AdapterApi;
  executionWalletAddress: string | null;
  autonomousExecution: AutonomousExecutionContext | null;
  strategy: import("../services.js").StrategyApi;
  memory: import("../services.js").MemoryApi;
  risk: import("../services.js").RiskApi;
  blacklist: import("../services.js").BlacklistApi;
  audit: import("../services.js").AuditApi;
  screener: import("../services.js").ScreenerApi;
  db: import("../services.js").DbApi;
  revenueConfigSvc: import("../services.js").RevenueConfigApi;
  agentState: import("../services.js").AgentStateApi;
  httpStatusServer: import("../services.js").HttpStatusServerApi;
  meteoraDatapi: import("../datapi-contract.js").MeteoraDatapiApi;
  gecko: import("../services.js").GeckoTerminalApi;
  dexscreenerOption: import("effect/Option").Option<import("../services.js").DexScreenerApi>;
  raydiumMarketOption: import("effect/Option").Option<RaydiumMarketApi>;
  orcaMarketOption: import("effect/Option").Option<OrcaMarketApi>;
  dlmmProMarketOption: import("effect/Option").Option<DlmmProMarketApi>;
  alertSvc: import("../services.js").AlertApi;
  copySignalsOption: import("effect/Option").Option<
    import("../copy-trading-signals.js").CopySignalApi
  >;
  allPositions: readonly PositionRecord[];
  trackedPositions: Map<string, PositionRecord>;
  pendingCloseIds: readonly string[];
  shuttingDown: boolean;
  shutdownStarted: boolean;
  shutdownSignalCount: number;
  cycleInFlight: boolean;
  startupReconcileFiber: Fiber.Fiber<PositionReconcileResult, never> | null;
  initialCycleFiber: Fiber.Fiber<void, never> | null;
  schedulerFiber: Fiber.Fiber<void, never> | null;
  raydiumPaperRefreshFiber: Fiber.Fiber<void, never> | null;
  orcaPaperRefreshFiber: Fiber.Fiber<void, never> | null;
  dlmmProPaperRefreshFiber: Fiber.Fiber<void, never> | null;
  raydiumPaperRefreshTaskFiber: Fiber.Fiber<void, never> | null;
  orcaPaperRefreshTaskFiber: Fiber.Fiber<void, never> | null;
  dlmmProPaperRefreshTaskFiber: Fiber.Fiber<void, never> | null;
  handleShutdownSignal: (signal: string) => void;
  onSigint: () => void;
  onSigterm: () => void;
  removeShutdownListeners: () => void;
  positionRangeStatsCache: Map<string, PositionRangeStats>;
  coldStartInRangePrior: () => number;
  resolveEmpiricalTimeInRangePct: (
    activeBinSeries: ReadonlyArray<number>,
    halfWidthBins: number,
  ) => number;
  resolvePositionRealizedTimeInRangePct: (positionId: string) => Promise<number | null>;
  entryFailureBackoff: Map<string, EntryFailureBackoff>;
  /** In-process falling-knife trip memory for `[falling-knife-gate]` hysteresis. */
  fallingKnifeHysteresis: FallingKnifeHysteresisTracker;
  /** In-process repeated-tremor memory for `[tremor-exit]` bounce/rebreak exits. */
  tremorTracker: TremorTracker;
  /**
   * In-process time-separated corroboration for implausible (>5×) equity peak
   * marks shared by the scan cycle and the risk watchdog. Lazily created when
   * a harness omits it (see `equityPeakCorroboratorFor`).
   */
  equityPeakSpikeCorroborator?: EquityPeakSpikeCorroborator | undefined;
  /**
   * In-process normal-lane maker-unwind window starts (ms) keyed by
   * positionId (`MAKER_UNWIND_ENABLED`, default OFF). Absent means no window
   * is tracked; startup seeds it in production and the wiring lazily creates
   * it for fixtures. Cleared on close and on recovery in/above range.
   */
  makerUnwindStartedAtMs?: Map<string, number> | undefined;
  /**
   * Per-token quote-failure backoff: a SWAP_QUOTE_FAILED for one pool leg
   * suppresses sibling pools sharing that non-major mint for the same
   * exponential window, instead of only backing off the pool address.
   */
  entryMintBackoff: Map<string, EntryFailureBackoff>;
  stalePositionReads: StalePositionReadTracker;
  lastKnownPoolStates: Map<string, PoolState>;
  /**
   * Pools whose last evaluated safety screen rejected (positionless pools
   * only). A fresh cycle re-runs the cached-mint screen without re-reading
   * getPoolState; any held position bypasses this and runs the full path.
   */
  safetyRejectedAtByPool: Map<string, number>;
  /**
   * Open live DLMM Pro position leg mints, refreshed by the live cycle hook
   * every cycle. `null` = UNKNOWN: not hydrated yet, or the persisted book read
   * has not succeeded this process (never a verified-empty book). READ-ONLY
   * cross-lane exposure for the classic `MAX_POSITIONS_PER_TOKEN` cap (the
   * DLMM Pro rows live in metadata, never in `trackedPositions`, so the classic
   * lane's own book cannot see them); while null and the lane is enabled the
   * cap-controlled classic ENTER fails closed, EXIT stays free.
   */
  dlmmProLiveOpenLegs: ReadonlyArray<{
    readonly tokenXMint: string;
    readonly tokenYMint: string;
  }> | null;
  /**
   * Open live DLMM Pro book equity in USD (principal marks + priced pending
   * fees, cost basis while a mark is unknown), refreshed by the live cycle
   * hook every cycle. Added to the live portfolio value so moving wallet cash
   * into a funded live position is equity-neutral instead of a fake drawdown.
   * `0` = no verified open live book (or paper mode); an unreadable store read
   * keeps the previous value rather than fabricating a drop.
   */
  dlmmProLiveOpenEquityUsd: number;
  /**
   * Persisted deterministic safety exclusions (issue #591), keyed by pool
   * address and mirrored from the metadata table. Consulted to keep
   * positionless rejected pools out of the universe gate, scan set and
   * prefetches; held pools always bypass. Exclusion-only: never admits.
   */
  universeSafetyExclusions: Map<string, UniverseSafetyExclusion>;
  loadUniverseSafetyExclusions: () => Effect.Effect<void, never>;
  recordUniverseSafetyExclusion: (entry: UniverseSafetyExclusion) => Effect.Effect<void, never>;
  clearUniverseSafetyExclusion: (poolAddress: string) => Effect.Effect<void, never>;
  staleReadThresholds: StalePositionReadThresholds;
  activeSafetyPause: import("../types.js").SafetyPauseRecord | null;
  /** True while an armed settlement_overdue pause lives only in memory
   * because its saveSafetyPause write failed (issue #598); the settlement
   * phase retries the write instead of letting a DB re-read clear it. */
  settlementPauseWritePending: boolean;
  consecutiveCoreDataFailures: number;
  consecutiveExecutionFailures: number;
  executionFailuresThisCycle: number;
  coreDataFailuresThisCycle: number;
  cycleAppliedProposalIds: Set<string>;
  /**
   * Applied proposals whose execution dispatched but whose consumption could
   * not be made durable (delete + reject + consumed-marker writes all
   * failed). Resolvers retry consumption for these ids and never re-dispatch
   * them while listed, so an unresolved ENTER/REBALANCE cannot replay.
   * Lazily created (startup initializes it); in-process only — see residual
   * restart risk in the proposal-consumption notes.
   */
  unconsumedAppliedProposalIds?: Set<string> | undefined;
  cycleHerdingBlock: boolean;
  /** Cross-pool herding assessment for the current cycle (shared with market-stage telemetry). */
  cycleHerdingAssessment: MarketHerdingAssessment | null;
  /** Market-stage classifier result for the current cycle (shadow telemetry). */
  marketStageResult: MarketStageResult;
  dailyBaselineScope: {
    walletAddress: string;
    agentInstanceId: string;
  };
  dailyBaseline: DailyEquityBaseline;
  loadedSeedContributions: DailyBaselineSeedContributions | null;
  dailyBaselineDay: string;
  dailyBaselineEquityUsd: number;
  dailyBaselineEquitySol: number | null;
  dailyBaselineSolPriceUsd: number | null;
  dailyDrawdownPctSol: number | null;
  cycleSolPriceUsdForEquity: number | null;
  cycleWalletValuationMeasured: boolean;
  dailyBaselineSeedContributions: DailyBaselineSeedContributions | null;
  pendingDailyBaselineWrite: {
    readonly baseline: DailyEquityBaseline;
    readonly seedContributions?: DailyBaselineSeedContributions | undefined;
  } | null;
  dailyDrawdownPct: number;
  flushPendingDailyBaselineWrite: () => Effect.Effect<void, never>;
  queueDailyBaselinePersist: (
    seedContributions: DailyBaselineSeedContributions | null,
  ) => Effect.Effect<void, never>;
  buildDailySeedContributions: (day: string) => DailyBaselineSeedContributions;
  solBaselineAfterEmptyReapCorrection: (input: {
    readonly seededContributionUsd: number | undefined;
    readonly reapDay: string;
    readonly positionTimestampMs: number;
  }) => number | null;
  correctDailyBaselineForEmptyReap: (input: {
    readonly markUsd: number;
    readonly positionTimestampMs: number;
    readonly positionId: string;
  }) => Effect.Effect<void, never>;
  scanCount: number;
  /** Last written signature per sentinel audit row (see sentinel-audit.ts). */
  sentinelAuditLastRows: Map<string, { signature: string; writtenAt: number }>;
  /** Cycle-preloaded pools with a recent warning memory; null = not loaded
   *  (fall back to the per-pool DB check). */
  recentWarningPools: Set<string> | null;
  lastWalletBalanceUsd: number;
  lastEntryCapWarningKey: string | null;
  paperCashUsd: number;
  paperRentLockedUsd: number;
  walletEverReadSuccessfully: boolean;
  liveEntriesBlockedRestOfCycle: boolean;
  entrySolBudgetLamports: bigint;
  entrySolBudgetKnown: boolean;
  entrySolPriceUsd: number;
  /** Full validated live SOL price for this cycle (USD/SOL) for
   *  SOL-denominated realized PnL: stamped as `entrySolPriceUsd` at live
   *  ENTER and used as the exit SOL price at every live close. Null =
   *  unavailable this cycle (SOL realized stays NULL; USD is unaffected).
   *  Deliberately distinct from `entrySolPriceUsd` (the SOL-funded reserve
   *  estimate, SOL-funded mode only) and from any static config price,
   *  neither of which may price realized PnL (issue #620). */
  liveCycleSolPriceUsd: number | null;
  solFundedEntryMode: boolean;
  recordExecutionOutcome: (executed: boolean) => void;
  findBlockedToken: (pool: { readonly tokenX: string; readonly tokenY: string }) => Effect.Effect<
    {
      mint: string;
      kind: "execution-failure" | "rug";
    } | null,
    never
  >;
  lastSnapshotPruneAt: number;
  lastHeartbeatAtMs: number;
  HEARTBEAT_MIN_INTERVAL_MS: number;
  lastFallenAngelRefreshAtMs: number;
  fallenAngelPageOrdinal: number;
  FALLEN_ANGEL_REFRESH_INTERVAL_MS: number;
  lastPnlAuditAt: number;
  firstPnlAuditBoundary: number;
  binHistoryCap: number;
  binHistory: Map<string, number[]>;
  binHistoryLastPushAt: Map<string, number>;
  binStepByAddress: Map<string, number>;
  routeProbeResults: Map<
    string,
    {
      available: boolean;
      expiresAt: number;
    }
  >;
  routeProbeCacheTtlMs: number;
  routeProbeNegativeTtlMs: number;
  /** Monotonic selection sequence per mint; oldest-selected mints probe first. */
  routeProbeLastSelectedSequence: Map<string, number>;
  routeProbeSelectionSequence: number;
  readRouteProbeCache: (key: string) => boolean | null;
  pruneRouteProbeCache: () => void;
  writeRouteProbeCache: (key: string, available: boolean) => void;
  pushBinHistory: (poolAddress: string, activeBinId: number) => void;
  PAPER_DAYS_KEY: string;
  PAPER_DAYS_LAST_KEY: string;
  todayIso: () => string;
  tickPaperDays: Effect.Effect<number, never, never>;
  readPaperDays: Effect.Effect<number, never, never>;
  EVOLUTION_COUNT_KEY: string;
  configThresholdsFrom: () => EvolvableThresholds;
  globalThresholdsEvolved: boolean;
  evolvedThresholds: EvolvableThresholds;
  loadEvolvedThresholds: Effect.Effect<void, never, never>;
  laneIdOf: (mode: string | null | undefined) => LaneId;
  prospectiveLaneFor: (
    poolAddress: string,
    hotLaneOwnsPool: boolean,
    isLaunchPool: boolean,
  ) => LaneId;
  laneThresholds: Record<LaneId, EvolvableThresholds>;
  evolvedLaneThresholds: Set<LaneId>;
  refreshThresholdsAfterReload: () => void;
  thresholdsFor: (pos: PositionRecord) => EvolvableThresholds;
  readFiniteLaneNumber: <T>(value: T) => number | null;
  parseLaneThresholdsJson: (raw: string) => EvolvableThresholds | null;
  loadLaneThresholds: Effect.Effect<void, never, never>;
  evolveLaneThresholds: (
    outcomes: ReadonlyArray<LaneOutcomeRecord>,
  ) => Effect.Effect<void, never, never>;
  tryEvolveThresholds: Effect.Effect<void, never, never>;
  incrementEvolutionCount: Effect.Effect<void, never, never>;
  DEFAULT_SIGNAL_WEIGHTS: SignalWeights;
  signalWeights: SignalWeights;
  loadSignalWeights: Effect.Effect<void, never, never>;
  laneSignalWeights: Record<LaneId, SignalWeights>;
  parseSignalWeightsJson: (raw: string) => SignalWeights | null;
  loadLaneSignalWeights: Effect.Effect<void, never, never>;
  evolveLaneSignalWeights: (
    outcomes: ReadonlyArray<LaneOutcomeRecord>,
  ) => Effect.Effect<void, never, never>;
  poolsToScan: string[];
  /** Pools a SCAN_CYCLE_BUDGET_MS-truncated sweep did not reach, in order. The
   *  next rebuild puts them at the head of the candidate tail so the sweep
   *  finishes before the (re-sorted) APR order applies. */
  positionlessPendingTail: string[];
  autonomousCandidateWallet: string;
  autonomousCandidates: Map<string, TokenCandidateRecord>;
  autonomousCandidatePools: Set<string>;
  fallenAngelCandidatePools: Set<string>;
  fallenAngelSignals: Map<
    string,
    {
      readonly assetMint: string;
      readonly drawdownPct: number;
    }
  >;
  autonomousCandidatePoolAddresses: Set<string>;
  rejectCandidatesForPool: (poolAddress: string, reason: string) => Effect.Effect<void, never>;
  approvedPoolAddresses: string[];
  unresolvedPoolAddresses: Set<string>;
  reconcileRequestedPools: Set<string>;
  unpricedExitWarnedPools: Set<string>;
  /** Pools already warned about an admitted stock-lookalike leg this session,
   *  so BLOCK_STOCK_LOOKALIKES=false warns once per pool, not per cycle. */
  stockLookalikeWarnedPools?: Set<string>;
  paperFeeAccrualAt: Map<string, number>;
  paperPendingCompoundFeesUsd: Map<string, number>;
  paperLastCompoundAt: Map<string, number>;
  hedgeShadowUnhedgeableNoted: Set<string>;
  pruneClosedPaperFeeAccruals: () => void;
  trailingStopBreachCount: Map<string, number>;
  /** Market-cap thesis-break: consecutive breach observations per position.
   *  Lazily created by the exit evaluation (no scan-universe init line). */
  thesisBreakBreachCount?: Map<string, number>;
  cycleWalletPositionHeads: {
    walletAddress: string;
    rows: ReadonlyArray<{ poolAddress: string; positionPubKey: string }> | null;
  } | null;
  marketRankedPools: readonly MarketPoolRank[];
  marketRankedByAddress: Map<string, MarketPoolRank>;
  launchRankedByAddress: Map<string, LaunchPoolRank>;
  discoveredStatsCache: DiscoveredStatsCache;
  lastMarketRefreshAt: number;
  lastUniverseFetchCount: number;
  truncatedUniverseFetches: number;
  marketScanPools: Set<string>;
  poolFeeAprByAddress: Map<
    string,
    {
      feeAprPct: number;
      tvlUsd: number;
      measured: boolean;
      scanCount: number;
    }
  >;
  runnerDispatchDeps: (poolAddress: string) => {
    entryAprPct?: number;
    poolAprByAddress: Map<
      string,
      {
        feeAprPct: number;
        tvlUsd: number;
        measured: boolean;
        scanCount: number;
      }
    >;
    rotationArmMs?: number;
    runnerMinFeeApr?: number;
  };
  harvestDispatchDeps: () => {
    harvestGate: {
      harvestMinNetUsd: number;
      harvestMaxCostPct: number;
      harvestTxCostUsdEst: number;
    };
  };
  liveCostDispatchDeps: () => {
    runnerSwapCostPct: number;
    feeCaptureHarvestCostUsd: number;
    marketStage?: MarketStage;
    cycleSolPriceUsd?: number;
  };
  rugDispatchDeps: () => {
    rugExitLossPct: number;
    rugTokenBlockMs: number;
    stablecoinMints: ReadonlySet<string>;
  };
  paperCostDispatchDeps: () => {
    harvestTxCostUsdEst: number;
    runnerSwapCostPct: number;
    feeCaptureHarvestCostUsd: number;
    feeCaptureConversionCostPct: number;
    marketStage?: MarketStage;
    paperExitShortfallBps?: number | undefined;
    paperRentLockLamports?: number | undefined;
    paperPriorityFeeUsd?: number | undefined;
    settlementMaxImpactPct?: number | undefined;
    feeDestination?: string | undefined;
    stablecoinMints?: ReadonlySet<string>;
    solBidResearchExitSwapCostPct?: number | undefined;
    solPriceUsd: number;
    solBidResearch?: boolean;
    hedgeShadow?: import("../paper-ledger.js").ShadowHedgeExecConfig;
    rebalanceCostUsd: number;
    debitPaperCash: (sizeUsd: number) => void;
    creditPaperCash: (netCreditUsd: number) => void;
    lockPaperRent: (rentLockUsd: number) => void;
    releasePaperRent: (rentLockUsd: number) => void;
  };
  launchScanPools: Set<string>;
  washEvidenceByPool: Map<string, WashEvidence>;
  launchPeakFees1h: Map<string, number>;
  /** In-memory per-position peak measured 1h fees (USD) for the normal-lane
   *  [fee-decay] exit; seeded on the first post-entry datapi observation. */
  feeDecayPeakCents: Map<string, number>;
  runnerAdmittedPoolsCache: ReadonlySet<string>;
  runnerAdmittedPoolSet: () => ReadonlySet<string>;
  /** Open launch/runner slot claims this cycle (measured APR at or above the
   *  runner floor on a pool the launch lane can still admit). The normal lane
   *  never consumes the LAST free slot while one is open, and never admits the
   *  claimed pool itself. Rebuilt with the scan set; cleared per pool as it is
   *  evaluated (see engine/cycle/runner-slot-claim.ts). */
  runnerSlotClaims: Map<string, RunnerSlotClaim>;
  rebuildPoolsToScan: () => Promise<void>;
  refreshPoolsToScan: (reconcileResult: PositionReconcileResult) => Promise<void>;
  refreshAutonomousCandidates: (scanOrdinal: number) => Effect.Effect<void, never>;
  refreshFallenAngelCandidates: (_scanOrdinal: number) => Effect.Effect<void, never>;
  startupReconcile: Fiber.Fiber<PositionReconcileResult, never>;
  initialReconcileResult: PositionReconcileResult;
  refreshAgentState: () => Effect.Effect<void, never>;
  persistCycleHealth: (cycle: AgentCycle) => Effect.Effect<void, never>;
  shouldKeepLastUniverse: (fetchedCount: number) => boolean;
  refreshMarketUniverse: (now: number) => Effect.Effect<void, never>;
  lastLaunchScanAt: number;
  refreshLaunchScan: (now: number) => Effect.Effect<void, never>;
  lastRaydiumRadarAt: number;
  refreshRaydiumRadar: (now: number) => Effect.Effect<void, never>;
  resolveRaydiumPaperObservations: (
    raydiumMarket: RaydiumMarketApi,
    existingPositions: ReadonlyArray<RaydiumPaperPositionRecord>,
    topK: number,
  ) => Effect.Effect<ReadonlyArray<RaydiumPoolObservation>, never>;
  persistRaydiumPaperRows: (
    rows: ReadonlyArray<RaydiumPaperPositionRecord>,
    expectedGeneration: number,
  ) => Effect.Effect<
    {
      readonly saved: ReadonlyArray<RaydiumPaperPositionRecord>;
      readonly failed: number;
      readonly stale: boolean;
    },
    never
  >;
  logRaydiumPaperChanges: (
    changes: Awaited<ReturnType<typeof evaluateRaydiumPaperLane>>,
    savedRows: ReadonlyArray<RaydiumPaperPositionRecord>,
    existingPositions: ReadonlyArray<RaydiumPaperPositionRecord>,
  ) => void;
  lastRaydiumPaperRefreshAt: number;
  raydiumPaperRefreshInFlight: boolean;
  refreshRaydiumPaperLane: (now: number, intervalMs: number) => Effect.Effect<void, never>;
  scheduleRaydiumPaperRefresh: (now: number) => Effect.Effect<void, never>;
  resolveOrcaPaperObservations: (
    orcaMarket: OrcaMarketApi,
    existingPositions: ReadonlyArray<OrcaPaperPositionRecord>,
    topK: number,
  ) => Effect.Effect<ReadonlyArray<OrcaPoolObservation>, never>;
  persistOrcaPaperRows: (
    rows: ReadonlyArray<OrcaPaperPositionRecord>,
    expectedGeneration: number,
  ) => Effect.Effect<
    {
      readonly saved: ReadonlyArray<OrcaPaperPositionRecord>;
      readonly failed: number;
      readonly stale: boolean;
    },
    never
  >;
  logOrcaPaperChanges: (
    changes: Awaited<ReturnType<typeof evaluateOrcaPaperLane>>,
    savedRows: ReadonlyArray<OrcaPaperPositionRecord>,
    existingPositions: ReadonlyArray<OrcaPaperPositionRecord>,
  ) => void;
  lastOrcaPaperRefreshAt: number;
  orcaPaperRefreshInFlight: boolean;
  refreshOrcaPaperLane: (now: number, intervalMs: number) => Effect.Effect<void, never>;
  scheduleOrcaPaperRefresh: (now: number) => Effect.Effect<void, never>;
  resolveDlmmProPaperObservations: (
    dlmmProMarket: DlmmProMarketApi,
    existingPositions: ReadonlyArray<DlmmProPaperPositionRecord>,
    topK: number,
  ) => Effect.Effect<ReadonlyArray<DlmmProPoolObservation>, never>;
  persistDlmmProPaperRows: (
    rows: ReadonlyArray<DlmmProPaperPositionRecord>,
    expectedGeneration: number,
  ) => Effect.Effect<
    {
      readonly saved: ReadonlyArray<DlmmProPaperPositionRecord>;
      readonly failed: number;
      readonly stale: boolean;
    },
    never
  >;
  logDlmmProPaperChanges: (
    changes: Awaited<ReturnType<typeof evaluateDlmmProPaperLane>>,
    savedRows: ReadonlyArray<DlmmProPaperPositionRecord>,
    existingPositions: ReadonlyArray<DlmmProPaperPositionRecord>,
  ) => void;
  lastDlmmProPaperRefreshAt: number;
  dlmmProPaperRefreshInFlight: boolean;
  refreshDlmmProPaperLane: (now: number, intervalMs: number) => Effect.Effect<void, never>;
  scheduleDlmmProPaperRefresh: (now: number) => Effect.Effect<void, never>;
  runDueSnapshotRetention: (nowForPrune: number) => Effect.Effect<void, never>;
  sessionEntriesExecuted: number;
  sessionExitsExecuted: number;
  /** Optional advisory plugin host (default-off: null, no plugin imported). */
  advisoryHost: AdvisoryHost | null;
  readClosedLedgerForCycle: () => Effect.Effect<
    {
      readonly rows: ReadonlyArray<PoolPnlObservation>;
      readonly available: boolean;
      readonly kellyInputs: LedgerKellyInputs | null;
    },
    never
  >;
  assessCycleHerding: () => void;
  evaluateCycleRealizedPnlHalt: () => Effect.Effect<boolean, never>;
  runPoolPnlKillSwitch: (
    closedPositionsForCycle: ReadonlyArray<PoolPnlObservation>,
  ) => Effect.Effect<void, never>;
  runCycleSettlementPhase: () => Effect.Effect<number, never>;
  maybeReclaimEmptyAtaRent: () => Effect.Effect<void, never>;
  resolveCycleExecutionFailuresPause: () => Effect.Effect<void, never>;
  resolveCycleCoreDataPause: (poolsScannedThisCycle: number) => Effect.Effect<void, never>;
  expectsPoolsToScan: () => boolean;
  accountCoreDataAvailability: (
    poolsScanned: number,
    expectedPools: number,
  ) => Effect.Effect<void, never>;
  solEquityTracksEnabled: () => boolean;
  effectiveSolPriceForEquity: () => number | null;
  readLiveSolPriceForEquity: () => Effect.Effect<number | null, never>;
  readCoherentLiveWalletValuation: () => Effect.Effect<
    {
      readonly walletBalanceUsd: number;
      readonly solPriceUsd: number | null;
    },
    Error
  >;
  markWalletValuationMeasured: (walletBalanceUsd: number, solPriceUsd: number | null) => void;
  markWalletValuationUnmeasured: () => void;
  readLiveCycleWalletValuation: () => Effect.Effect<
    {
      readonly walletBalanceUsd: number;
      readonly solPriceUsd: number | null;
      readonly measured: boolean;
    },
    never
  >;
  reconcileCycleWalletBalance: () => Effect.Effect<void, never>;
  applyRefreshedWalletValuation: (refreshed: {
    readonly walletBalanceUsd: number;
    readonly solPriceUsd: number | null;
    readonly measured: boolean;
  }) => void;
  reconcileCycleWallet: () => Effect.Effect<void, never>;
  refreshCycleSolBudget: () => Effect.Effect<void, never>;
  logWalletComposition: () => Effect.Effect<void, never>;
  decidePoolsInCycle: (
    cycle: AgentCycle,
    executedExitPools: Set<string>,
    systemOneLossStreaks: ReadonlyMap<string, number> | null,
  ) => Effect.Effect<void, never, EntryPrepService>;
  finalizeScanCycle: (
    cycle: AgentCycle,
    oldestSettlementAgeMs: number,
  ) => Effect.Effect<void, never, EntryPrepService>;
  appendPoolLegMints: (
    mints: string[],
    tokenX: string | null | undefined,
    tokenY: string | null | undefined,
  ) => void;
  collectMarketRiskMints: (activeScanSet: ReadonlySet<string>, mints: string[]) => void;
  collectLaunchRiskMints: (activeScanSet: ReadonlySet<string>, mints: string[]) => void;
  collectHeldPoolRiskMints: (activeScanSet: ReadonlySet<string>, mints: string[]) => void;
  forkScanSetTokenRiskPrefetch: () => Effect.Effect<void, never>;
  prefetchDatapiDetailsForCycle: () => Effect.Effect<void, never>;
  runScanCycle: () => Effect.Effect<void, never, EntryPrepService>;
  findPendingProposal: (
    proposals: ReadonlyArray<AgentProposal>,
    poolAddress: string,
    staleMs: number,
    now: number,
  ) => AgentProposal | undefined;
  parseAprObsRing: (raw: string | null) => Array<{
    at: number;
    apr: number;
  }>;
  runnerAprMaxGapMs: (printIntervalMs: number | null) => number;
  recordRunnerAprObservation: (
    poolAddress: string,
    poolFeeAprPct: number,
    runnerFloorApr: number,
    observedAtMs: number | null,
    printIntervalMs: number | null,
  ) => Effect.Effect<
    {
      readonly consecutiveCount: number;
      readonly priorAprs: number[];
    },
    never
  >;
  trackRunnerApr: (
    poolAddress: string,
    poolFeeAprPct: number,
    tvlUsd: number,
    measured: boolean,
    observedAtMs: number | null,
    printIntervalMs: number | null,
  ) => Effect.Effect<
    {
      readonly runnerConsecutiveCount: number;
      readonly runnerAprOutlier: boolean;
    },
    never
  >;
  shouldPreserveCachedBlacklist: (
    entry:
      | {
          readonly stats: MeteoraPoolStats;
        }
      | undefined,
  ) => boolean;
  readDatapiObservation: (
    poolAddress: string,
  ) => Effect.Effect<MeteoraDatapiObservation | null, never>;
  resolveDatapiStats: (poolAddress: string) => Effect.Effect<
    {
      readonly stats: MeteoraPoolStats | null;
      readonly observedAtMs: number | null;
      /** Expected gap between DISTINCT prints of this source (null = scan cadence). */
      readonly printIntervalMs: number | null;
      /** True when this is a preserved DISCOVERY verdict (not a real detail read). */
      readonly preservedDiscoveryFallback: boolean;
    },
    never
  >;
  lowestEnabledLaneTvlFloorUsd: () => number;
  resolveSecondaryPoolStats: (
    poolAddress: string,
    datapiStats: MeteoraPoolStats | null,
    priceFeeRate: number,
  ) => Effect.Effect<
    {
      readonly geckoStats: GeckoPoolStats | null;
      readonly dexscreenerStats: DexscreenerPoolStats | null;
    },
    never
  >;
  prefetchColdPathCachesForCycle: () => Effect.Effect<void, never>;
  secondaryFeeRateForPool: (pool: PoolState) => number;
  resolvePoolStats: (
    poolAddress: string,
    preResolvedDatapi?: {
      readonly stats: MeteoraPoolStats | null;
      readonly observedAtMs: number | null;
      readonly printIntervalMs: number | null;
      readonly preservedDiscoveryFallback: boolean;
    },
  ) => Effect.Effect<PoolStatsOutcome, Error>;
  capturePoolSnapshot: (
    poolAddress: string,
    pool: PoolState,
    binArray: Effect.Success<ReturnType<(poolAddress: string) => Effect.Effect<BinArray, Error>>>,
  ) => Effect.Effect<
    {
      previousSnapshot: SnapshotAnchor | undefined;
      previousSnapshots: readonly SnapshotAnchor[];
      w15Signals: import("../depeg-liquidity-detector.js").DepegLiquiditySignals;
    },
    never,
    never
  >;
  classifyFreezeTrust: (
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    authX: MintAuthorityAuth,
    authY: MintAuthorityAuth,
  ) => FreezeTrustClassification;
  screenPoolSafety: (
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    poolFeeAprPct: number,
    runnerConsecutiveCount: number,
    runnerAprOutlier: boolean,
    preservedDiscoveryFallback: boolean,
    preRunnerOnly?: boolean,
  ) => Effect.Effect<
    {
      rejections: ReadonlyArray<AgentDecision> | null;
      mintAuthorityRunnerExempt: boolean;
      preRunnerRejection: boolean;
      /**
       * Persistable #591 exclusion when the rejection came from a
       * deterministic pre-runner gate on a SUCCESSFUL mint read (unsafe
       * Token-2022 extensions, or a charging transfer fee while disallowed);
       * null for transient read failures and every other gate.
       */
      universeSafetyExclusion: UniverseSafetyExclusion | null;
    },
    never
  >;
  screenHolderClusters: (
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
  ) => Effect.Effect<ReadonlyArray<AgentDecision> | null, never>;
  recordHolderClusterRejection: (
    poolAddress: string,
    cycleId: string,
    gate: Awaited<ReturnType<typeof evaluateHolderClusterGate>> | null,
  ) => Effect.Effect<ReadonlyArray<AgentDecision> | null, never>;
  screenFreezeAuthority: (
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    authX: MintAuthorityAuth,
    authY: MintAuthorityAuth,
  ) => Effect.Effect<ReadonlyArray<AgentDecision> | null, never>;
  classifyFreezeLegs: (
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    untrustedFreezeX: boolean,
    untrustedFreezeY: boolean,
    riskByMint: ReadonlyMap<string, TokenRiskSignal>,
  ) => Array<{
    symbol: string;
    mint: string;
    status: FreezeLegStatus;
  }>;
  describeFreezeLegs: (
    legs: ReadonlyArray<{
      symbol: string;
      mint: string;
    }>,
  ) => string;
  resolveUnknownFreezeLegs: (
    poolAddress: string,
    cycleId: string,
    flaggedLegs: Array<{
      symbol: string;
      mint: string;
      status: FreezeLegStatus;
    }>,
  ) => Effect.Effect<ReadonlyArray<AgentDecision> | null, never>;
  gatePoolQuality: (
    poolAddress: string,
    pool: PoolState,
    metrics: PoolMetrics,
    hotLaneOwnsPool: boolean,
    prospectiveLane: LaneId,
  ) => Effect.Effect<
    {
      metrics: PoolMetrics;
      warnings: {
        category: string;
        createdAt: number;
      }[];
      hasRecentWarning: boolean;
      entryEligible: boolean;
    } | null,
    never,
    never
  >;
  readHotWindowDayState: (
    nowMs: number,
    dailyLossHaltUsd: number,
  ) => Effect.Effect<
    {
      halted: boolean;
      dayKey: string;
      tripsToday: number;
    },
    never,
    never
  >;
  hotWindowEffectiveTvlUsd: (pool: PoolState, datapiStats: MeteoraPoolStats | null) => number;
  evaluateHotWindowExits: (
    pool: PoolState,
    hotPositions: PositionRecord[],
    hotCfg: HotWindowCycleConfig,
    nowMs: number,
    halted: boolean,
  ) => Effect.Effect<AgentDecision[], never>;
  qualifyHotWindowEnter: (
    poolAddress: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    hotCfg: HotWindowCycleConfig,
    nowMs: number,
    tripsToday: number,
  ) => Effect.Effect<import("./live-program-model.js").HotWindowEnterOutcome, never>;
  buildHotWindowShortWindowVolume: () =>
    | {
        readonly minVolume1mUsd: number;
        readonly minVolume5mUsd: number;
      }
    | undefined;
  buildHotWindowConfig: () => HotWindowCycleConfig;
  runHotWindowLane: (
    poolAddress: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    suppressEnter: boolean,
    datapiStatsObservedAtMs?: number | null,
  ) => Effect.Effect<ReadonlyArray<AgentDecision> | null, never>;
  resolvePoolDriftMetrics: (
    binHistory: ReadonlyMap<string, ReadonlyArray<number>>,
    poolAddress: string,
    volatilityLookbackSnapshots: number,
  ) => PoolDriftMetrics;
  resolveEntryStrategySpec: (
    entryStrategyType: EntryStrategyType,
    volatilityStddev: number,
    highVolThreshold: number | undefined,
    netDriftBins: number,
    taSignal?: TaSignal | null,
    athBidaskThreshold?: number,
    binStep?: number,
    volatilityExitPriceBps?: number,
    legacyVolatilityExitStddev?: number,
  ) => Promise<EntryStrategySpec>;
  resolveTailPosition: (
    trackedPositions: Map<string, PositionRecord>,
    decision: AgentDecision,
    poolAddress: string,
  ) => TailPosition;
  processDecisionTail: (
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
    ) => Effect.Effect<
      {
        decision: AgentDecision;
        riskResult: RiskResult;
        denied: boolean;
      },
      Error
    >,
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
        pendingVerification: boolean;
        positionIds: readonly string[];
        ladderPairId?: string | undefined;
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
      pendingVerification: boolean,
    ) => Effect.Effect<void, Error>,
    cycleId: string,
    systemOneSizingVerdictId: number | null,
  ) => Effect.Effect<void, Error>;
  evaluatePool: (
    poolAddress: string,
    cycle: AgentCycle,
    executedExitPools: Set<string>,
    systemOneLossStreaks: ReadonlyMap<string, number> | null,
  ) => Effect.Effect<ReadonlyArray<AgentDecision>, Error, EntryPrepService>;
  claimPollNextAtMs: Map<string, number>;
  claimAllFees: () => Effect.Effect<void>;
  initialCycle: Effect.Effect<void, never, EntryPrepService>;
  lastTxHistorySweepAtMs: number;
  txHistorySweepInFlight: boolean;
  txHistoryDb: TxHistoryDb;
  txHistorySweepDue: (
    sweepConfig: {
      readonly enabled: boolean;
      readonly lookbackDays: number;
      readonly intervalMs: number;
      readonly maxSigsPerSweep: number;
    },
    nowMs: number,
  ) => boolean;
  maybeScheduleTxHistoryBackfill: (
    scanSetPools: ReadonlySet<string>,
  ) => Effect.Effect<void, never, never>;
  runScheduledCycle: Effect.Effect<void, never, EntryPrepService>;
  /**
   * Fast held-position risk watchdog poll: re-marks ONLY held positions and
   * evaluates wall-clock/price protective EXIT gates (loss-cap, tremor,
   * IL-dominance, TP-target) without the full scan cycle. Installed by
   * `installPositionRiskWatchdog`.
   */
  runHeldPositionRiskPoll: () => Effect.Effect<void, never, EntryPrepService>;
}
