/**
 * Per-pool evaluation frame for the extracted live evaluatePool kernel.
 */

import type { BloodEntryKernelDecisions } from "./blood-entry-decisions.js";
import type { BidaskFlipFacts } from "../bidask-flip.js";
import type { OorSide } from "../entry-range-guard.js";
import type { BonusStageTimeframe, BonusStageVerdict } from "../bonus-stage.js";
import type { DynamicFeeRegimeVerdict } from "./dynamic-fee-regime.js";
import type {
  BonusStageSupportContext,
  IlDominanceSignal,
  LaunchFees1h,
  LifecycleExit,
  PoolStateExitContext,
  RunnerNetBleed,
  SupportRangeTaContext,
  SystemOneConsult,
} from "./live-program-model.js";
import type { SiblingGuardVerdict } from "./sibling-guard.js";
import type { PositionRecord } from "../db-service.js";
import type {
  GeckoOhlcvBar,
  GeckoOhlcvSignals,
  OhlcvRequestOptions,
} from "../gecko-ohlcv-service.js";
import type { DecisionExecPool } from "../paper-ledger.js";
import type { ChaseUpPlan } from "../runner-chase-relist.js";
import type { MeteoraPoolStats, RiskResult } from "../services.js";
import type { PairRoutePool } from "../sibling-pool.js";
import type { LaneId } from "../strategy-service.js";
import type { SupportRangePlan } from "../support-range.js";
import type { SystemOneJudgments } from "../systemone-contract.js";
import type { QuantizedPoolContext, QuantizedPoolFacts } from "./quantized-pool-context.js";
import type { TaEntryDip, TaSignal } from "../ta-signals.js";
import type {
  AgentCycle,
  AgentDecision,
  AgentProposal,
  BinArray,
  EntryStrategySpec,
  PoolMetrics,
  SnapshotAnchor,
  PoolState,
  Position,
} from "../types.js";
import * as Effect from "effect/Effect";

export interface PoolAdvisoryFrame {
  lossStreaks: ReadonlyMap<string, number> | null;
  lossStreak: number | null;
  idleConsult: SystemOneConsult;
  oorState: string | null;
  cooldownActive: boolean;
  onChainFreezeEnabled: boolean | null;
  cacheKey: string;
  runShadowLog: () => Effect.Effect<SystemOneConsult, never>;
  consult: SystemOneConsult;
  judgments: SystemOneJudgments | null;
  sizingVerdictIdForEnter: number | null;
}

/** Fresh advisory frame (systemone default-off: idle consult, no verdict). */
export function createPoolAdvisoryFrame(
  lossStreaks: ReadonlyMap<string, number> | null = null,
): PoolAdvisoryFrame {
  const idle: SystemOneConsult = {
    judgments: null,
    fromCache: false,
    cacheAgeMs: null,
    verdictId: null,
  };
  return {
    lossStreaks,
    lossStreak: null,
    idleConsult: idle,
    oorState: null,
    cooldownActive: false,
    onChainFreezeEnabled: null,
    cacheKey: "",
    runShadowLog: () => Effect.succeed(idle),
    consult: idle,
    judgments: null,
    sizingVerdictIdForEnter: null,
  };
}

export interface LivePoolFrame {
  /** Batched Blood kernel decisions for this pool-cycle (undefined when flags are off). */
  bloodEntryKernels?: BloodEntryKernelDecisions | undefined;
  cycle: AgentCycle;
  poolAddress: string;
  executedExitPools: Set<string>;
  cycleId: string;
  solBidResearch: boolean;
  gateDegraded: boolean;
  entryGates:
    | {
        halt: null;
        safetyRejected: boolean;
        metrics: PoolMetrics;
        quality: {
          metrics: PoolMetrics;
          warnings: string[];
          hasRecentWarning: boolean;
          entryEligible: boolean;
        };
        pool: PoolState;
        poolStateFresh: boolean;
        binArray: BinArray;
        datapiStats: null;
        datapiStatsObservedAtMs: null;
        datapiStatsPreservedDiscoveryFallback: boolean;
        poolFeeAprPct: number;
        runnerAprOutlier: boolean;
        isMarketRunner: (_addr: string) => false;
        isMarketRunnerCandidate: (_addr: string) => false;
        w15Signals: {
          depeg: null;
          liquidityDrain: null;
        };
        mintAuthorityRunnerExempt: boolean;
        known24hPriceChangePct: null;
        previousSnapshot: undefined;
        rawPoolTvlUsd: number;
      }
    | {
        halt: null;
        safetyRejected: boolean;
        metrics: PoolMetrics;
        quality: {
          metrics: PoolMetrics;
          warnings: {
            category: string;
            createdAt: number;
          }[];
          hasRecentWarning: boolean;
          entryEligible: boolean;
        };
        pool: PoolState;
        binArray: BinArray;
        datapiStats: MeteoraPoolStats | null;
        datapiStatsObservedAtMs: number | null;
        datapiStatsPreservedDiscoveryFallback: boolean;
        poolFeeAprPct: number;
        runnerAprOutlier: boolean;
        isMarketRunner: (addr: string) => boolean;
        isMarketRunnerCandidate: (addr: string) => boolean;
        w15Signals: import("../depeg-liquidity-detector.js").DepegLiquiditySignals;
        mintAuthorityRunnerExempt: boolean;
        known24hPriceChangePct: number | null;
        previousSnapshot: SnapshotAnchor | undefined;
        rawPoolTvlUsd: number;
      };
  metrics: PoolMetrics;
  /** Edge-quantized pool facts built once per pool-cycle (#889 Slice 1). */
  quantizedPool: QuantizedPoolFacts;
  /** Full immutable context for the unified pure decision core (#889 Slice 1). */
  quantized: QuantizedPoolContext;
  hasRecentWarning: boolean;
  entryEligible: boolean;
  safetyRejected: boolean;
  known24hPriceChangePct: number | null;
  previousTvlUsd: number | null;
  freshPoolStateTvlUsd: number;
  tvlDropCorroborationRead: number | null | undefined;
  resolveTvlDropOnChainTvl: () => Effect.Effect<number | null, Error>;
  pool: PoolState;
  poolStateFresh: boolean;
  datapiStats: MeteoraPoolStats | null;
  datapiStatsObservedAtMs: number | null;
  /** True when the Data API stats are a preserved DISCOVERY row (a failed
   *  detail refresh reused the universe print), never a current detail read.
   *  Freshness-sensitive consumers (thesis-break mcap) must treat it unknown. */
  datapiStatsPreservedDiscoveryFallback: boolean;
  poolFeeAprPct: number;
  runnerAprOutlier: boolean;
  isMarketRunner: ((_addr: string) => false) | ((addr: string) => boolean);
  isMarketRunnerCandidate: ((_addr: string) => false) | ((addr: string) => boolean);
  w15Signals:
    | import("../depeg-liquidity-detector.js").DepegLiquiditySignals
    | {
        depeg: null;
        liquidityDrain: null;
      };
  mintAuthorityRunnerExempt: boolean;
  cycleBinArray: BinArray;
  dynamicFeeRegime: DynamicFeeRegimeVerdict;
  knownPairSiblings: (candidate: PoolState) => ReadonlyArray<PairRoutePool> | null;
  siblingCandidate: PairRoutePool;
  siblingPeers: readonly PairRoutePool[] | null;
  siblingObservedAtMs: number;
  siblingGuard: SiblingGuardVerdict;
  feeIlRatio: number;
  volumeAuth: number;
  volumeAuthMilli: number;
  tvlVelocity: number;
  binUtilization: number;
  trackPositionRange: (
    pos: PositionRecord,
    pool: PoolState,
  ) => Effect.Effect<
    {
      readonly inRange: boolean;
      readonly oorSide: OorSide;
      readonly lowerBinId: number;
      readonly upperBinId: number;
    },
    never
  >;
  reconcileExternalCloses: (
    poolPositions: ReadonlyArray<PositionRecord>,
  ) => Effect.Effect<PositionRecord[], never>;
  recordChainReadOutcome: (
    pos: PositionRecord,
    realMark: number | null,
  ) => Effect.Effect<void, never>;
  refreshPositionValue: (
    pos: PositionRecord,
    pool: PoolState,
    markInputsFresh: boolean,
  ) => Effect.Effect<void, never>;
  maintainHeldPositionsAfterGateFailure: (gateError: Error) => Effect.Effect<void, never>;
  buildDegradedEntryGates: (gateError: Error) => Effect.Effect<
    {
      halt: null;
      safetyRejected: boolean;
      metrics: PoolMetrics;
      quality: {
        metrics: PoolMetrics;
        warnings: string[];
        hasRecentWarning: boolean;
        entryEligible: boolean;
      };
      pool: PoolState;
      poolStateFresh: boolean;
      binArray: BinArray;
      datapiStats: null;
      datapiStatsObservedAtMs: null;
      datapiStatsPreservedDiscoveryFallback: boolean;
      poolFeeAprPct: number;
      runnerAprOutlier: boolean;
      isMarketRunner: (_addr: string) => false;
      isMarketRunnerCandidate: (_addr: string) => false;
      w15Signals: {
        depeg: null;
        liquidityDrain: null;
      };
      mintAuthorityRunnerExempt: boolean;
      known24hPriceChangePct: null;
      previousSnapshot: undefined;
      rawPoolTvlUsd: number;
    } | null,
    never,
    never
  >;
  runEntryGatesWithPositionMaintenance: () => Effect.Effect<
    | {
        halt: null;
        safetyRejected: boolean;
        metrics: PoolMetrics;
        quality: {
          metrics: PoolMetrics;
          warnings: string[];
          hasRecentWarning: boolean;
          entryEligible: boolean;
        };
        pool: PoolState;
        poolStateFresh: boolean;
        binArray: BinArray;
        datapiStats: null;
        datapiStatsObservedAtMs: null;
        datapiStatsPreservedDiscoveryFallback: boolean;
        poolFeeAprPct: number;
        runnerAprOutlier: boolean;
        isMarketRunner: (_addr: string) => false;
        isMarketRunnerCandidate: (_addr: string) => false;
        w15Signals: {
          depeg: null;
          liquidityDrain: null;
        };
        mintAuthorityRunnerExempt: boolean;
        known24hPriceChangePct: null;
        previousSnapshot: undefined;
        rawPoolTvlUsd: number;
      }
    | {
        halt: AgentDecision[];
        safetyRejected: boolean;
        metrics?: never;
        quality?: never;
        pool?: never;
        binArray?: never;
        datapiStats?: never;
        datapiStatsObservedAtMs?: never;
        datapiStatsPreservedDiscoveryFallback?: never;
        poolFeeAprPct?: never;
        runnerAprOutlier?: never;
        isMarketRunner?: never;
        isMarketRunnerCandidate?: never;
        w15Signals?: never;
        mintAuthorityRunnerExempt?: never;
        known24hPriceChangePct?: never;
        previousSnapshot?: never;
        rawPoolTvlUsd?: never;
      }
    | {
        halt: null;
        safetyRejected: boolean;
        metrics: PoolMetrics;
        quality: {
          metrics: PoolMetrics;
          warnings: {
            category: string;
            createdAt: number;
          }[];
          hasRecentWarning: boolean;
          entryEligible: boolean;
        };
        pool: PoolState;
        binArray: BinArray;
        datapiStats: MeteoraPoolStats | null;
        datapiStatsObservedAtMs: number | null;
        datapiStatsPreservedDiscoveryFallback: boolean;
        poolFeeAprPct: number;
        runnerAprOutlier: boolean;
        isMarketRunner: (addr: string) => boolean;
        isMarketRunnerCandidate: (addr: string) => boolean;
        w15Signals: import("../depeg-liquidity-detector.js").DepegLiquiditySignals;
        mintAuthorityRunnerExempt: boolean;
        known24hPriceChangePct: number | null;
        previousSnapshot: SnapshotAnchor | undefined;
        rawPoolTvlUsd: number;
      },
    Error,
    never
  >;
  pruneLaunchPeakFees: () => void;
  pruneFeeDecayPeaks: () => void;
  logToxicGapShadow: () => Effect.Effect<void, never>;
  computePositionHodlUsd: (pos: PositionRecord) => number | null;
  computeIlDominance: (pos: PositionRecord) => IlDominanceSignal | null;
  evaluateFallenAngelExit: (pos: PositionRecord) => LifecycleExit | null;
  evaluateTpTargetExit: (pos: PositionRecord) => Effect.Effect<LifecycleExit | null, never>;
  measureLaunchFees1h: (pos: PositionRecord) => LaunchFees1h;
  describeLaunchExitReason: (
    launchReason: string,
    pos: PositionRecord,
    fees: LaunchFees1h,
  ) => string;
  evaluateLaunchTpExit: (pos: PositionRecord) => LifecycleExit | null;
  launchExitEvaluation: (
    pos: PositionRecord,
    fees: LaunchFees1h,
  ) => Promise<import("../launch-position.js").LaunchPositionExitResult>;
  evaluateLaunchExit: (
    pos: PositionRecord,
    fees: LaunchFees1h,
  ) => Effect.Effect<LifecycleExit | null, never>;
  sizeScaleInTopUp: (topUpUsd: number, mint: string) => Effect.Effect<bigint, never>;
  emitScaleInDecision: (
    pos: PositionRecord,
    topUpUsd: number,
    topUp: { readonly amountXAtomic: bigint; readonly amountYAtomic: bigint },
    scaleInReason: string | null | undefined,
    dipOffsetOverride?: number,
  ) => Effect.Effect<AgentDecision | null, never>;
  maybeScaleInRunner: (
    pos: PositionRecord,
    launchLifecycle: LifecycleExit | null,
  ) => Effect.Effect<AgentDecision | null, never>;
  conf1PositionExit: (pos: PositionRecord, reasoning: string) => AgentDecision;
  maybePositionLossCapExit: (pos: PositionRecord) => AgentDecision | null;
  maybeMaxPositionAgeExit: (pos: PositionRecord) => AgentDecision | null;
  maybeFeeStarvationExit: (pos: PositionRecord) => AgentDecision | null;
  checkDeterministicExits: (
    pos: PositionRecord,
    faLifecycle: LifecycleExit | null,
    launchLifecycle: LifecycleExit | null,
    tpTargetLifecycle: LifecycleExit | null,
    ilDominance: IlDominanceSignal | null,
    suppressEconomicExit?: boolean,
    supportRangeLifecycle?: LifecycleExit | null,
  ) => Effect.Effect<AgentDecision | null, Error>;
  checkVolumeAuthExit: (pos: PositionRecord) => Effect.Effect<AgentDecision | null, Error>;
  economicExitMature: (pos: PositionRecord) => boolean;
  checkFeeDecayExit: (pos: PositionRecord) => Effect.Effect<AgentDecision | null, Error>;
  checkFeeDeathExit: (pos: PositionRecord) => Effect.Effect<AgentDecision | null, Error>;
  checkFeeIlExit: (pos: PositionRecord) => Effect.Effect<AgentDecision | null, Error>;
  checkYieldRegressionExit: (pos: PositionRecord) => Effect.Effect<AgentDecision | null, Error>;
  checkTrailingTpExit: (pos: PositionRecord) => AgentDecision | null;
  checkTrailingStopExit: (pos: PositionRecord) => Effect.Effect<AgentDecision | null, Error>;
  bonusStageByPosition: Map<string, BonusStageVerdict>;
  maybeScaleInRunnerForDecision: (
    pos: PositionRecord,
    launchLifecycle: LifecycleExit | null,
    bonusActive: boolean,
  ) => Effect.Effect<AgentDecision | null, Error>;
  firstEconomicExit: (pos: PositionRecord) => Effect.Effect<AgentDecision | null, Error>;
  decidePositionExit: (
    pos: PositionRecord,
    faLifecycle: LifecycleExit | null,
    launchLifecycle: LifecycleExit | null,
    tpTargetLifecycle: LifecycleExit | null,
    ilDominance: IlDominanceSignal | null,
    bonusStage?: BonusStageVerdict | null,
    supportRangeLifecycle?: LifecycleExit | null,
  ) => Effect.Effect<AgentDecision | null, Error>;
  alertW15Signals: () => Effect.Effect<void, never>;
  poolPositions: PositionRecord[];
  stalePositionIds: Set<string>;
  staleForcedExitIds: Set<string>;
  staleSinceMsByPosition: Map<string, number>;
  isStaleRead: (pos: PositionRecord) => boolean;
  poolHasStaleRead: () => boolean;
  isManagedPoolForEnter: () => boolean;
  netDriftBins: number;
  volatilityStddev: number;
  volatilityBins: readonly number[];
  recentBins: readonly number[];
  /** Optional advisory seam state (systemone shadow + stress-halve). The core
   *  evaluation fields above carry no advisory coupling (#889 Slice 1). */
  advisory: PoolAdvisoryFrame;
  rangeHalfWidth: number;
  poolTaSignal: TaSignal | null;
  poolTaDip: TaEntryDip | null;
  poolHasNonMajorLeg: boolean;
  loadPoolPriceOhlcv: (
    options?: Pick<OhlcvRequestOptions, "timeframe" | "limit" | "aggregate">,
  ) => Promise<GeckoOhlcvSignals | null>;
  loadTaSignal: (force?: boolean) => Effect.Effect<TaSignal | null, never>;
  bonusStageSupportCache: BonusStageSupportContext | null;
  barsOfSignal: (signal: GeckoOhlcvSignals | null) => ReadonlyArray<GeckoOhlcvBar>;
  ascendingBars: (bars: ReadonlyArray<GeckoOhlcvBar>) => GeckoOhlcvBar[];
  timeframeFromBars: (label: string, bars: ReadonlyArray<GeckoOhlcvBar>) => BonusStageTimeframe;
  buildBonusStageTimeframes: (
    hourlyBars: ReadonlyArray<GeckoOhlcvBar>,
    twoHourBars: ReadonlyArray<GeckoOhlcvBar>,
    fifteenMinBars: ReadonlyArray<GeckoOhlcvBar>,
  ) => BonusStageTimeframe[];
  resolveIntradayTimeframes: (
    hourlySignal: GeckoOhlcvSignals | null,
    fifteenMinSignal: GeckoOhlcvSignals | null,
  ) => BonusStageTimeframe[];
  loadIntradaySignals: () => Effect.Effect<
    readonly [GeckoOhlcvSignals | null, GeckoOhlcvSignals | null],
    never
  >;
  assembleBonusStageSupport: (
    daily: TaSignal | null,
    hourlySignal: GeckoOhlcvSignals | null,
    fifteenMinSignal: GeckoOhlcvSignals | null,
  ) => BonusStageSupportContext;
  loadBonusStageSupport: () => Effect.Effect<BonusStageSupportContext, never>;
  supportRangeTaCache: SupportRangeTaContext | null;
  loadSupportRangeTaContext: () => Effect.Effect<SupportRangeTaContext, never>;
  resolveSupportRangePlanForPool: () => Effect.Effect<SupportRangePlan | null, never>;
  resolveSupportRangeLifecycleExitForPosition: (
    pos: PositionRecord,
    currentPrice?: number,
  ) => Effect.Effect<LifecycleExit | null, never>;
  parsePositiveMetaNumber: (metaRaw: string | null) => number | null;
  bonusStageLevelKey: (metaKey: string) => string;
  clearBonusStageMetadata: (metaKey: string) => Effect.Effect<void, never>;
  clearBonusStageIfStored: (metaKey: string) => Effect.Effect<void, never>;
  updateBonusStageMetadata: (
    metaKey: string,
    verdict: BonusStageVerdict,
    nowMs: number,
    stageStartedAtMs: number | null,
    supportLevel: number | null,
  ) => Effect.Effect<void, never>;
  computeBonusStageVerdictForPosition: (
    pos: PositionRecord,
    support: BonusStageSupportContext["support"],
    stageStartedAtMs: number | null,
    stageSupportLevel: number | null,
    nowMs: number,
  ) => BonusStageVerdict;
  resolveBonusStageForPosition: (
    pos: PositionRecord,
  ) => Effect.Effect<BonusStageVerdict | null, never>;
  hotLane: readonly AgentDecision[] | null;
  rawDecisions: AgentDecision[];
  poolExitFired: boolean;
  resolveExitFeeDensity: (exitPool: PoolState, targetPoolAddress: string) => number | null;
  existingOorExitCount: (
    cooldown: {
      readonly consecutiveOorExits?: number | null;
    } | null,
  ) => number;
  maybeArmTpRearm: (
    exitDecision: AgentDecision,
    targetPoolAddress: string,
    realizedPnlUsd: number | null,
  ) => Effect.Effect<boolean, never>;
  resolveExitCooldown: (
    exitDecision: AgentDecision,
    position: PositionRecord | undefined,
  ) => Effect.Effect<
    {
      poolAddress: string;
      cooldownUntil: number;
      reason: string;
      consecutiveOorExits: number;
    } | null,
    Error
  >;
  walletBalanceUsd: number;
  openPositions: Position[];
  portfolioValueUsd: number;
  dayStart: number;
  dayKey: string;
  drawdownOutcome: {
    dailyDrawdownPct: number;
  };
  recentPnlUsd: number;
  evaluateRunnerNetBleed: (
    pos: PositionRecord,
    positionHalfWidth: number,
  ) => Effect.Effect<RunnerNetBleed, never>;
  volatilitySignalVerified: (pos: PositionRecord) => boolean;
  volatilityExitEligible: (
    isRunnerPosition: boolean,
    highVol: boolean,
    driftPct: number,
    timeSinceRebal: number,
    oorGraceExpired: boolean,
  ) => boolean;
  volatilityExitDecision: (
    pos: PositionRecord,
    isRunnerPosition: boolean,
    highVol: boolean,
    driftPct: number,
    timeSinceRebal: number,
    oorGraceExpired: boolean,
  ) => Effect.Effect<AgentDecision | null, never>;
  decidePhase2Exit: (
    pos: PositionRecord,
    isRunnerPosition: boolean,
    highVol: boolean,
    driftPct: number,
    timeSinceRebal: number,
    oorGraceExpired: boolean,
    runnerNetBleed: boolean,
    runnerNetBleedReason: string,
  ) => Effect.Effect<AgentDecision | null, Error>;
  runPhase2Rebalance: (
    pos: PositionRecord,
    driftPct: number,
    positionCenter: number,
  ) => Effect.Effect<AgentDecision | null, never>;
  decidePhase2Hold: (pos: PositionRecord, decision: AgentDecision | null) => AgentDecision | null;
  paperNeverInRangeSinceEntry: (pos: PositionRecord) => boolean;
  paperInRangeObservedFromSnapshots: (pos: PositionRecord) => Effect.Effect<boolean, never>;
  paperSolBidFilled: (pos: PositionRecord) => Effect.Effect<boolean, never>;
  proveLiveUnfilledForChase: (
    pos: PositionRecord,
    planned: ChaseUpPlan,
  ) => Effect.Effect<
    {
      readonly ok: boolean;
      readonly amountXAtomic: bigint | null;
      readonly amountYAtomic: bigint | null;
    },
    never
  >;
  chaseRunnerEligible: (pos: PositionRecord) => boolean;
  researchChaseBlockedByFill: (pos: PositionRecord) => Effect.Effect<boolean, never>;
  maybeChaseUpRunner: (pos: PositionRecord) => Effect.Effect<AgentDecision | null, never>;
  runnerRelistEligible: (pos: PositionRecord) => boolean;
  maybeRelistRunner: (pos: PositionRecord) => Effect.Effect<AgentDecision | null, never>;
  maybeRedistributePosition: (
    pos: PositionRecord,
    isRunnerPosition: boolean,
    timeSinceRebal: number,
  ) => Effect.Effect<AgentDecision | null, never>;
  phase2RebalanceDue: (args: {
    readonly isRunnerPosition: boolean;
    readonly driftPct: number;
    readonly oorGraceExpired: boolean;
    readonly intervalSatisfied: boolean;
    readonly floorSatisfied: boolean;
  }) => boolean;
  maybeRunnerReposition: (
    pos: PositionRecord,
    isRunnerPosition: boolean,
  ) => Effect.Effect<AgentDecision | null, never>;
  maybeRunnerRepositionUnlessStale: (
    pos: PositionRecord,
    isRunnerPosition: boolean,
  ) => Effect.Effect<AgentDecision | null, never>;
  bidaskFlipHalfWidth: () => number;
  buildBidaskFlipFacts: (
    pos: PositionRecord,
    bonusStage: BonusStageVerdict | null,
  ) => BidaskFlipFacts;
  bidaskFlipDecision: (
    pos: PositionRecord,
    bonusStage: BonusStageVerdict | null,
  ) => AgentDecision | null;
  maybeBidaskFlip: (
    pos: PositionRecord,
    bonusStage: BonusStageVerdict | null,
  ) => Effect.Effect<AgentDecision | null, never>;
  maybeRunnerRepositionOrFlip: (
    pos: PositionRecord,
    isRunnerPosition: boolean,
    bonusStage: BonusStageVerdict | null,
  ) => Effect.Effect<AgentDecision | null, never>;
  bonusStageForPosition: (positionId: string) => BonusStageVerdict | null;
  bonusStageHoldDecision: (
    pos: PositionRecord,
    bonusStage: BonusStageVerdict | null,
  ) => AgentDecision | null;
  maybePhase2GenericRebalance: (
    pos: PositionRecord,
    isRunnerPosition: boolean,
    timeSinceRebal: number,
    oorGraceExpired: boolean,
    driftPct: number,
    positionCenter: number,
  ) => Effect.Effect<AgentDecision | null, Error>;
  decidePhase2Position: (pos: PositionRecord) => Effect.Effect<AgentDecision | null, Error>;
  decidedPositionIds: Set<string>;
  recoveryLookback: number;
  recoveryBins: readonly number[];
  highVol: boolean;
  momentumMetrics: {
    pool: PoolState;
    binArray: BinArray;
    tvlVelocity: number;
    feeIlRatio: number;
    volumeAuthenticity: number;
    binUtilization: number;
    provenance: import("../types.js").StatsProvenance;
    binUtilizationKnown: boolean;
    farmAprPct: number | null;
    netDriftBins: number;
  };
  prospectiveLane: LaneId;
  normalLaneEntryEligible: () => boolean;
  checkEnterPoolEligibility: (hotEntry: boolean) => boolean;
  checkEnterWalletReadGate: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  checkEnterWalletRefreshGate: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  checkEnterBackoffGate: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  checkEnterCooldownGate: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  checkEnterUtcSessionGate: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  checkEnterPoolLossMemoryGate: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  checkEnterChurnGate: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  checkEnterTokenBlockGate: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  checkEnterWashGate: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  removeRawEnterDecisions: () => void;
  gateHotWindowEntry: () => Effect.Effect<void, never>;
  enterGateRejected: boolean;
  evaluateFallenAngelEnter: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  checkEnterQualityGates: (enterGateRejected: boolean) => Effect.Effect<boolean, never>;
  evaluateEnterCandidate: (enterGateRejected: boolean) => Effect.Effect<
    {
      readonly rejected: boolean;
      readonly qualified: boolean;
      readonly entryScore: number | null;
    },
    never
  >;
  enterCandidate: {
    readonly rejected: boolean;
    readonly qualified: boolean;
    readonly entryScore: number | null;
  };
  finalDecisions: AgentDecision[];
  entryPrep: import("../services.js").EntryPrepApi;
  entryStrategySpec: EntryStrategySpec;
  resolveQueuedProposal: (now: number) => Effect.Effect<AgentProposal | null, never>;
  applyDecisionProposal: (
    decision: AgentDecision,
    agentProposal: AgentProposal,
    now: number,
  ) => Effect.Effect<
    {
      decision: AgentDecision;
      preApplyDecision: AgentDecision | undefined;
      proposalValidated: boolean;
      appliedAgentProposal: boolean;
      appliedQueuedProposalId: string | undefined;
    },
    never
  >;
  checkSupervisedHold: (
    decision: AgentDecision,
    appliedQueuedProposalId: string | undefined,
  ) => Effect.Effect<AgentDecision, never>;
  applyCopySignalBoostStep: (decision: AgentDecision) => Effect.Effect<AgentDecision, never>;
  evaluateDecisionRisk: (
    decision: AgentDecision,
    pos: PositionRecord | undefined,
    _appliedAgentProposal: boolean,
    _preApplyDecision: AgentDecision | undefined,
    appliedQueuedProposalId: string | undefined,
  ) => Effect.Effect<
    {
      decision: AgentDecision;
      riskResult: RiskResult;
      denied: boolean;
    },
    Error
  >;
  prepareEnterExecution: (
    decision: AgentDecision,
    appliedQueuedProposalId: string | undefined,
  ) => Effect.Effect<
    {
      done: boolean;
      reservedSolLamports?: bigint;
    },
    never
  >;
  commitReservedSolLamports: (reserved: bigint | undefined) => void;
  refundReservedSolLamportsOnSkip: (
    reserved: bigint | undefined,
    executionSkipped: boolean,
  ) => void;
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
  >;
  refreshPostExecutionWallet: (
    decision: AgentDecision,
    movedLiveFunds: boolean,
  ) => Effect.Effect<void, Error>;
  recordPostExecutionAudit: (
    decision: AgentDecision,
    executed: boolean,
    executionError: string | undefined,
    executionSkipped: boolean,
    targetPool: DecisionExecPool,
  ) => Effect.Effect<void, Error>;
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
  ) => Effect.Effect<void, Error>;
  runDecisionPreRisk: (
    decision: AgentDecision,
    _pos: PositionRecord | undefined,
    _hasOpenPosition: boolean,
  ) => Effect.Effect<
    {
      decision: AgentDecision;
      appliedQueuedProposalId: string | undefined;
      appliedAgentProposal: boolean;
      proposalValidated: boolean;
      preApplyDecision: AgentDecision | undefined;
    },
    Error
  >;
  evaluateDailyDrawdown: () => Effect.Effect<
    {
      dailyDrawdownPct: number;
    },
    Error
  >;
  runPoolEntryGates: () => Effect.Effect<
    | {
        halt: AgentDecision[];
        safetyRejected: boolean;
        metrics?: never;
        quality?: never;
        pool?: never;
        binArray?: never;
        datapiStats?: never;
        datapiStatsObservedAtMs?: never;
        datapiStatsPreservedDiscoveryFallback?: never;
        poolFeeAprPct?: never;
        runnerAprOutlier?: never;
        isMarketRunner?: never;
        isMarketRunnerCandidate?: never;
        w15Signals?: never;
        mintAuthorityRunnerExempt?: never;
        known24hPriceChangePct?: never;
        previousSnapshot?: never;
        rawPoolTvlUsd?: never;
      }
    | {
        halt: null;
        safetyRejected: boolean;
        metrics: PoolMetrics;
        quality: {
          metrics: PoolMetrics;
          warnings: {
            category: string;
            createdAt: number;
          }[];
          hasRecentWarning: boolean;
          entryEligible: boolean;
        };
        pool: PoolState;
        binArray: BinArray;
        datapiStats: MeteoraPoolStats | null;
        datapiStatsObservedAtMs: number | null;
        datapiStatsPreservedDiscoveryFallback: boolean;
        poolFeeAprPct: number;
        runnerAprOutlier: boolean;
        isMarketRunner: (addr: string) => boolean;
        isMarketRunnerCandidate: (addr: string) => boolean;
        w15Signals: import("../depeg-liquidity-detector.js").DepegLiquiditySignals;
        mintAuthorityRunnerExempt: boolean;
        known24hPriceChangePct: number | null;
        previousSnapshot: SnapshotAnchor | undefined;
        rawPoolTvlUsd: number;
      },
    Error,
    never
  >;
  evaluateLaunchLifecycleForPosition: (
    pos: PositionRecord,
  ) => Effect.Effect<LifecycleExit | null, never>;
  resolvePoolStateExitContext: (pos: PositionRecord) => Effect.Effect<PoolStateExitContext, Error>;
  runPhase1ExitEvaluation: () => Effect.Effect<void, Error>;
  /**
   * Below-market single-sided-SOL hot bid: re-arm the generic chain's
   * capital-protection exits (W15 depeg/drain, IL dominance, position loss
   * cap) that hot-lane pool ownership skips. No-op for symmetric hot
   * positions, which keep the lane's halt/OOR/timebox semantics unchanged.
   */
  pushHotBidSovereignExits: () => Effect.Effect<void, never>;
  runPhase2Evaluation: () => Effect.Effect<void, Error>;
  pushDefaultHold: (enterGateRejected: boolean) => Effect.Effect<
    {
      empty: boolean;
    },
    never
  >;
  postOpenPositions: Position[];
  postWalletBalanceUsd: number;
  postPortfolioValueUsd: number;
}
