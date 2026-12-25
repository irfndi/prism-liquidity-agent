/**
 * Stale/TA/bonus-stage/support-range signals and exit cooldown helpers for
 * the live evaluatePool kernel.
 */

import { evaluateBonusStage, evaluateBonusStageSupport } from "../bonus-stage.js";
import {
  applyMinReentryFloor,
  computeCooldownForExit,
  DEFAULT_WIN_REENTRY_COOLDOWN_MS,
  DEFAULT_WIN_REENTRY_MIN_NET_USD,
  heavyLossCooldownMsFor,
  isWinReentryEligible,
  mergePoolCooldown,
  nextOorExitCount,
  resolveReentryCooldownMs,
  type ExitCooldownTrigger,
} from "../cooldown.js";
import { PositionRecord } from "../db-service.js";
import { positionLossFraction } from "../position-loss-cap.js";
import { exitReasonTag } from "../exit-reason.js";
import { isTpRearmEligible } from "../tp-rearm.js";
import {
  DEFAULT_FIFTEEN_MIN_OHLCV_AGGREGATE,
  DEFAULT_FIFTEEN_MIN_OHLCV_LIMIT,
  DEFAULT_HOURLY_OHLCV_LIMIT,
  aggregateGeckoOhlcvBars,
  getGeckoPoolOhlcv,
  normalizeGeckoOhlcvToPoolPrice,
} from "../gecko-ohlcv-service.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  evaluateSupportRangeLifecycleExit,
  parseSupportRangeEntryMeta,
  resolveSupportRangePlan,
  selectNearestCredibleSupport,
  supportRangeActive,
  supportRangeMaxWidthBins,
  supportRangeMetaKey,
} from "../support-range.js";
import { selectSystemOneQuestionsForPool } from "../systemone-contract.js";
import { systemOneCachedVerdictWithAge } from "../systemone-gate.js";
import { resolveSystemOneTarget } from "../systemone-service.js";
import { TA_EXHAUSTION_MIN_POINTS } from "../ta-exhaustion.js";
import { TA_SIGNAL_MIN_POINTS, assessTaSignal } from "../ta-signals.js";
import { AgentDecision, PoolCooldown, PoolSnapshot, PoolState, hasMeasuredFees } from "../types.js";
import {
  booleanOrNull,
  logger,
  numberOrDefault,
  numberOrNull,
  poolCooldownWriteFailures,
  stringOrNull,
} from "./cycle-support.js";
import { classifyExitCooldownTrigger, resolveFeeDensityPpmPerDay } from "./program-policy.js";
import {
  buildSystemOneShadowHeuristic,
  buildSystemOneShadowState,
  fetchSystemOneVerdict,
  logSystemOneShadowVerdict,
  persistSystemOneVerdict,
  systemOneBreakerStateKeyForConfig,
  systemOneCacheKeyForPool,
  systemOneGateNeedsHydration,
  systemOneShadowDisagrees,
  systemOneShadowSkipped,
} from "./systemone-runtime.js";
import { Effect } from "effect";
import type { BonusStageTimeframe, BonusStageVerdict } from "../bonus-stage.js";
import type {
  GeckoOhlcvBar,
  GeckoOhlcvSignals,
  OhlcvRequestOptions,
} from "../gecko-ohlcv-service.js";
import type { SupportRangePlan } from "../support-range.js";
import type { TaSignal } from "../ta-signals.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type {
  BonusStageSupportContext,
  LifecycleExit,
  SupportRangeTaContext,
  SystemOneConsult,
} from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

export function installPoolSignalsHelpers(rt: LiveProgramRuntime, frame: LivePoolFrame): void {
  frame.isStaleRead = (pos: PositionRecord): boolean => frame.stalePositionIds.has(pos.positionId);
  frame.poolHasStaleRead = (): boolean =>
    frame.poolPositions.some((p) => frame.stalePositionIds.has(p.positionId));
  frame.isManagedPoolForEnter = (): boolean =>
    frame.poolPositions.length > 0 ||
    rt.approvedPoolAddresses.includes(frame.poolAddress) ||
    rt.autonomousCandidatePools.has(frame.poolAddress) ||
    rt.marketScanPools.has(frame.poolAddress) ||
    // Launch Mode v2: launch-gated pools are managed pools once the
    // execution lane is enabled (empty set on the default path).
    rt.launchScanPools.has(frame.poolAddress);
  // Cached adapter read (1h mint-authority TTL): on-chain freeze authority
  // closes the Data-API-null/disabled gap for the freeze-token question scope.
  function resolveOnChainFreezeEnabled(): Effect.Effect<boolean | null, never> {
    return Effect.gen(function* () {
      const [resultX, resultY] = yield* Effect.all(
        [
          Effect.result(rt.adapter.getMintAuthorities(frame.pool.tokenX)),
          Effect.result(rt.adapter.getMintAuthorities(frame.pool.tokenY)),
        ],
        { concurrency: 2 },
      );
      if (resultX._tag === "Success" && resultX.success.freezeAuthority != null) return true;
      if (resultY._tag === "Success" && resultY.success.freezeAuthority != null) return true;
      return resultX._tag === "Success" && resultY._tag === "Success" ? false : null;
    });
  }
  // Module-scope fetch (below): consult + store under one cache key so
  // the shadow path and the ENTER-slot fresh re-consult share it.
  function runSystemOneShadowLog(): Effect.Effect<SystemOneConsult, never> {
    // oxlint-disable-next-line complexity -- guard/cache/fetch/persist/disagreement logging sequence.
    return Effect.gen(function* () {
      const target = resolveSystemOneTarget(rt.config);
      if (
        systemOneShadowSkipped({
          ready: target.ready,
          entryEligible: frame.entryEligible,
          poolExitFired: frame.poolExitFired,
          openPositionCount: rt.trackedPositions.size,
          maxOpenPositions: rt.effectiveMaxOpenPositions(),
        })
      )
        return frame.advisory.idleConsult;
      frame.advisory.oorState =
        frame.poolPositions.length === 0
          ? null
          : frame.poolPositions.some(
                (p) =>
                  frame.pool.activeBinId < p.lowerBinId || frame.pool.activeBinId > p.upperBinId,
              )
            ? "out_of_range"
            : "in_range";
      const cooldown = yield* rt.db
        .getPoolCooldown(frame.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      frame.advisory.cooldownActive = cooldown !== null && cooldown.cooldownUntil > Date.now();
      frame.advisory.onChainFreezeEnabled = yield* resolveOnChainFreezeEnabled();
      const state = buildSystemOneShadowState({
        poolAddress: frame.poolAddress,
        pool: frame.pool,
        metrics: frame.metrics,
        volatilityStddev: frame.volatilityStddev,
        netDriftBins: frame.netDriftBins,
        recentBinCount: frame.recentBins.length,
        datapiStats: frame.datapiStats,
        oorState: frame.advisory.oorState,
        rangeHalfWidthBins: frame.rangeHalfWidth,
        cooldownActive: frame.advisory.cooldownActive,
        recentPoolLossStreak: frame.advisory.lossStreak ?? undefined,
        exitImpactPct: null,
        onChainFreezeEnabled: frame.advisory.onChainFreezeEnabled,
      });
      const questionIds = selectSystemOneQuestionsForPool(state);
      const cacheKey = systemOneCacheKeyForPool({
        config: rt.config,
        pool: frame.pool,
        metrics: frame.metrics,
        netDriftBins: frame.netDriftBins,
        volatilityStddev: frame.volatilityStddev,
        oorState: frame.advisory.oorState,
        questionIds,
      });
      frame.advisory.cacheKey = cacheKey;
      const cached = systemOneCachedVerdictWithAge(
        cacheKey,
        Date.now(),
        rt.config.systemOneCacheTtlMs ?? 45 * 60_000,
        undefined,
        rt.config.systemOneSharedCachePath,
      );
      if (cached !== null) {
        rt.systemOneCycleCachedConsults.set(`${frame.cycleId}:${frame.poolAddress}`, {
          judgments: cached.judgments,
          cacheAgeMs: cached.ageMs,
          cacheKey,
          statsSource: frame.pool.statsSource ?? null,
          feesMeasured: hasMeasuredFees(frame.metrics),
          threshold: rt.config.systemOneStressHalveThreshold ?? 0.35,
        });
        return {
          judgments: cached.judgments,
          fromCache: true,
          cacheAgeMs: cached.ageMs,
          verdictId: null,
        };
      }
      if (
        systemOneGateNeedsHydration(
          rt.systemOneGateHydration,
          systemOneBreakerStateKeyForConfig(rt.config),
        )
      ) {
        return frame.advisory.idleConsult;
      }
      const heuristic = buildSystemOneShadowHeuristic({
        entryStrategyType: rt.config.entryStrategyType,
        volatilityStddev: frame.volatilityStddev,
        volatilityExitStddev: rt.config.volatilityExitStddev,
        volatilityExitPriceBps: rt.config.volatilityExitPriceBps,
        binStep: frame.pool.binStep,
        netDriftBins: frame.netDriftBins,
        maxNegativeDriftBins: rt.config.marketScanMaxNegativeDriftBins,
      });
      if (rt.systemOneBatchQueue !== null) {
        rt.systemOneBatchQueue.set(cacheKey, {
          poolAddress: frame.poolAddress,
          cacheKey,
          state,
          heuristic,
          metrics: {
            feeIlRatio: frame.metrics.feeIlRatio,
            volumeAuthenticity: frame.metrics.volumeAuthenticity,
            binUtilization: frame.metrics.binUtilization,
          },
          statsSource: frame.pool.statsSource ?? null,
          feesMeasured: hasMeasuredFees(frame.metrics),
          threshold: rt.config.systemOneStressHalveThreshold ?? 0.35,
        });
        return frame.advisory.idleConsult;
      }
      const judgments = yield* fetchSystemOneVerdict({
        poolAddress: frame.poolAddress,
        pool: frame.pool,
        metrics: frame.metrics,
        volatilityStddev: frame.volatilityStddev,
        netDriftBins: frame.netDriftBins,
        recentBinCount: frame.recentBins.length,
        systemOneConfig: rt.config,
        datapiStats: frame.datapiStats,
        oorState: frame.advisory.oorState,
        rangeHalfWidthBins: frame.rangeHalfWidth,
        cooldownActive: frame.advisory.cooldownActive,
        recentPoolLossStreak: frame.advisory.lossStreak ?? undefined,
        exitImpactPct: null,
        onChainFreezeEnabled: frame.advisory.onChainFreezeEnabled,
        reserveBudget: rt.reserveSystemOneBudget,
        releaseBudgetReservation: rt.discardSystemOneBudgetReservation,
      });
      yield* rt.persistSystemOneGateStateIfReady();
      if (judgments === null) return frame.advisory.idleConsult;
      const verdictId = yield* persistSystemOneVerdict(
        {
          db: rt.db,
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          statsSource: frame.pool.statsSource ?? null,
          feesMeasured: hasMeasuredFees(frame.metrics),
          fromCache: false,
          cacheAgeMs: null,
          judgments,
          halveApplied: false,
          threshold: rt.config.systemOneStressHalveThreshold ?? 0.35,
          cacheKey,
        },
        rt.config,
      );
      if (!judgments.ok) {
        return { judgments, fromCache: false, cacheAgeMs: null, verdictId };
      }
      const disagrees = systemOneShadowDisagrees(judgments, heuristic);
      logSystemOneShadowVerdict(frame.poolAddress, judgments, heuristic, frame.metrics, disagrees);
      if (!disagrees) {
        return { judgments, fromCache: false, cacheAgeMs: null, verdictId };
      }
      yield* rt.memory
        .upsert({
          category: "pattern",
          content: `SystemOne shadow disagree ${frame.poolAddress}: systemOne-deposit=${judgments.depositPick} heuristic-deposit=${heuristic.deposit} toxic=${judgments.toxicFlowNoul} stress=${judgments.regimeStressNoul}`,
          poolAddress: frame.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      return { judgments, fromCache: false, cacheAgeMs: null, verdictId };
    });
  }
  // TA/support OHLCV must be tokenY-per-tokenX (same orientation as
  // pool.currentPrice), not Gecko's default USD: request quote-token
  // candles and validate returned base/quote mints against the adapter
  // pool tokens; mismatch/unknown meta → null (support unknown, fail-closed).
  function loadPoolPriceOhlcv(
    options: Pick<OhlcvRequestOptions, "timeframe" | "limit" | "aggregate"> = {},
  ): Promise<GeckoOhlcvSignals | null> {
    return getGeckoPoolOhlcv(frame.poolAddress, {
      ...options,
      currency: "token",
      baseUrl: rt.config.geckoTerminalApiUrl,
    })
      .then((raw) =>
        raw === null
          ? null
          : normalizeGeckoOhlcvToPoolPrice(raw, frame.pool.tokenX, frame.pool.tokenY),
      )
      .catch(() => null);
  }
  function loadTaSignal(force = false): Effect.Effect<TaSignal | null, never> {
    return Effect.gen(function* () {
      if (!force && rt.config.taGateEnabled === false) return null;
      const ohlcv = yield* failOpenPromise(
        "geckoterminal.pool-ohlcv",
        () => frame.loadPoolPriceOhlcv(),
        () => null,
      );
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
        TA_EXHAUSTION_MIN_POINTS * 2 * (rt.config.scanIntervalMs ?? 600_000),
      );
      const taSnaps = yield* rt.db
        .getLightSnapshots(
          frame.poolAddress,
          frame.pool.timestamp - taWindowMs,
          frame.pool.timestamp,
        )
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
      timeframes.push(frame.timeframeFromBars("supertrend-1h", hourlyBars));
    if (twoHourBars.length >= 11)
      timeframes.push(frame.timeframeFromBars("supertrend-2h", twoHourBars));
    if (fifteenMinBars.length >= 11) {
      timeframes.push(frame.timeframeFromBars("supertrend-15m", fifteenMinBars));
    }
    return timeframes;
  }
  function resolveIntradayTimeframes(
    hourlySignal: GeckoOhlcvSignals | null,
    fifteenMinSignal: GeckoOhlcvSignals | null,
  ): BonusStageTimeframe[] {
    const hourlyBars = frame.ascendingBars(frame.barsOfSignal(hourlySignal));
    // Derive 2h bars locally from the hourly series: GeckoTerminal's
    // hourly aggregate endpoint only accepts 1/4/12 (aggregate=2 is 400).
    const twoHourBars = aggregateGeckoOhlcvBars(hourlyBars, 7_200);
    const fifteenMinBars = frame.ascendingBars(frame.barsOfSignal(fifteenMinSignal));
    return frame.buildBonusStageTimeframes(hourlyBars, twoHourBars, fifteenMinBars);
  }
  function loadIntradaySignals(): Effect.Effect<
    readonly [GeckoOhlcvSignals | null, GeckoOhlcvSignals | null],
    never
  > {
    return Effect.all(
      [
        failOpenPromise(
          "geckoterminal.pool-ohlcv",
          () => frame.loadPoolPriceOhlcv({ timeframe: "hour", limit: DEFAULT_HOURLY_OHLCV_LIMIT }),
          () => null,
        ),
        failOpenPromise(
          "geckoterminal.pool-ohlcv",
          () =>
            frame.loadPoolPriceOhlcv({
              timeframe: "minute",
              aggregate: DEFAULT_FIFTEEN_MIN_OHLCV_AGGREGATE,
              limit: DEFAULT_FIFTEEN_MIN_OHLCV_LIMIT,
            }),
          () => null,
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
    const timeframes = frame.resolveIntradayTimeframes(hourlySignal, fifteenMinSignal);
    const support = evaluateBonusStageSupport({
      timeframes,
      dailySupportPrice: numberOrNull(daily?.supportPrice),
      dailyAtSupport: daily?.atSupport === true,
      dailyBrokenSupport: daily?.brokenSupport === true,
      currentPrice: frame.pool.currentPrice,
      tolerancePct: numberOrDefault(rt.config.bonusStageSupportTolerancePct, 0.02),
    });
    return { support, daily };
  }
  function loadBonusStageSupport(): Effect.Effect<BonusStageSupportContext, never> {
    return Effect.gen(function* () {
      if (frame.bonusStageSupportCache !== null) return frame.bonusStageSupportCache;
      const daily = yield* frame.loadTaSignal(true);
      const [hourly, fifteenMin] = yield* frame.loadIntradaySignals();
      frame.bonusStageSupportCache = frame.assembleBonusStageSupport(daily, hourly, fifteenMin);
      return frame.bonusStageSupportCache;
    });
  }
  function loadSupportRangeTaContext(): Effect.Effect<SupportRangeTaContext, never> {
    return Effect.gen(function* () {
      if (frame.supportRangeTaCache !== null) return frame.supportRangeTaCache;
      const dailySignal = yield* frame.loadTaSignal(true);
      const [hourly, fifteenMin] = yield* frame.loadIntradaySignals();
      const timeframes = frame.resolveIntradayTimeframes(hourly, fifteenMin);
      frame.supportRangeTaCache = { dailySignal, timeframes };
      return frame.supportRangeTaCache;
    });
  }
  function resolveSupportRangePlanForPool(): Effect.Effect<SupportRangePlan | null, never> {
    if (!supportRangeActive(rt.config.supportRangeEnabled, rt.config.paperTrading)) {
      return Effect.succeed(null);
    }
    return Effect.gen(function* () {
      const maxWidthBins = supportRangeMaxWidthBins(rt.config.maxRebalanceRangeBins);
      if (maxWidthBins < 5) return null;
      const ta = yield* frame.loadSupportRangeTaContext();
      const support = selectNearestCredibleSupport({
        currentPrice: frame.pool.currentPrice,
        dailySignal: ta.dailySignal,
        timeframes: ta.timeframes,
      });
      return resolveSupportRangePlan({
        activeBinId: frame.pool.activeBinId,
        binStep: frame.pool.binStep,
        currentPrice: frame.pool.currentPrice,
        support,
        taSignal: ta.dailySignal,
        config: {
          defaultLowerPct: numberOrDefault(rt.config.supportRangeDefaultLowerPct, 0.5),
          extendedLowerPct: numberOrDefault(rt.config.supportRangeExtendedLowerPct, 0.7),
          upperPct: numberOrDefault(rt.config.supportRangeUpperPct, 0.05),
          athExtremeProximity: numberOrDefault(rt.config.supportRangeAthExtremeProximity, 0.95),
          maxWidthBins,
        },
      });
    });
  }
  function resolveSupportRangeLifecycleExitForPosition(
    pos: PositionRecord,
    currentPrice: number = frame.pool.currentPrice,
  ): Effect.Effect<LifecycleExit | null, never> {
    if (!supportRangeActive(rt.config.supportRangeEnabled, rt.config.paperTrading)) {
      return Effect.succeed(null);
    }
    return Effect.gen(function* () {
      const raw = yield* rt.db
        .getMetadata(supportRangeMetaKey(pos.positionId))
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const meta = parseSupportRangeEntryMeta(raw);
      const verdict = evaluateSupportRangeLifecycleExit({
        enabled: true,
        meta,
        positionTimestampMs: pos.timestamp,
        currentPrice,
        nowMs: Date.now(),
        invalidationStopPct: numberOrDefault(rt.config.supportRangeInvalidationStopPct, 0.08),
        maxHoldMs: numberOrDefault(rt.config.supportRangeMaxHoldMs, 0),
      });
      return verdict.exit && verdict.reasoning !== null ? { reasoning: verdict.reasoning } : null;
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
    return rt.db
      .setMetadataBatch([
        { key: metaKey, value: "" },
        { key: frame.bonusStageLevelKey(metaKey), value: "" },
      ])
      .pipe(Effect.catch(() => Effect.void));
  }
  function clearBonusStageIfStored(metaKey: string): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const raw = yield* rt.db.getMetadata(metaKey).pipe(Effect.catch(() => Effect.succeed(null)));
      if (raw !== null && raw !== "") yield* frame.clearBonusStageMetadata(metaKey);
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
      return rt.db
        .setMetadataBatch([
          { key: metaKey, value: String(nowMs) },
          {
            key: frame.bonusStageLevelKey(metaKey),
            value: supportLevel === null ? "" : String(supportLevel),
          },
        ])
        .pipe(Effect.catch(() => Effect.void));
    }
    if (verdict.clearStage && stageStartedAtMs !== null) {
      return frame.clearBonusStageMetadata(metaKey);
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
      activeBinId: frame.pool.activeBinId,
      lowerBinId: pos.lowerBinId,
      upperBinId: pos.upperBinId,
      currentPrice: frame.pool.currentPrice,
      outOfRangeSinceMs: pos.outOfRangeSince,
      stageStartedAtMs,
      stageSupportLevel,
      nowMs,
      maxHoldMs: numberOrDefault(rt.config.bonusStageMaxHoldMs, 4 * 60 * 60 * 1000),
      invalidationStopPct: numberOrDefault(rt.config.bonusStageInvalidationStopPct, 0.08),
      support,
    });
  }
  function resolveBonusStageForPosition(
    pos: PositionRecord,
  ): Effect.Effect<BonusStageVerdict | null, never> {
    if (rt.config.bonusStageEnabled !== true) return Effect.succeed(null);
    if (pos.entryDistribution !== "bidask") return Effect.succeed(null);
    // Launch-mode positions are owned by the launch lifecycle (proper
    // runners included); the launchRunner flag alone must not suppress
    // the normal lane (legacy dip-offset mislabels).
    if (pos.positionMode === "launch") {
      return Effect.succeed(null);
    }
    const metaKey = `bonus_stage:${pos.positionId}`;
    return Effect.gen(function* () {
      if (!(frame.pool.activeBinId < pos.lowerBinId)) {
        yield* frame.clearBonusStageIfStored(metaKey);
        return null;
      }
      const metaRaw = yield* rt.db
        .getMetadata(metaKey)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const levelRaw = yield* rt.db
        .getMetadata(frame.bonusStageLevelKey(metaKey))
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const stageStartedAtMs = frame.parsePositiveMetaNumber(metaRaw);
      const stageSupportLevel = frame.parsePositiveMetaNumber(levelRaw);
      const { support } = yield* frame.loadBonusStageSupport();
      const nowMs = Date.now();
      const verdict = frame.computeBonusStageVerdictForPosition(
        pos,
        support,
        stageStartedAtMs,
        stageSupportLevel,
        nowMs,
      );
      yield* frame.updateBonusStageMetadata(
        metaKey,
        verdict,
        nowMs,
        stageStartedAtMs,
        support.supportLevel,
      );
      return verdict;
    });
  }
  function resolveExitFeeDensity(exitPool: PoolState, targetPoolAddress: string): number | null {
    if (targetPoolAddress !== frame.poolAddress) return null;
    return resolveFeeDensityPpmPerDay(exitPool.statsSource, exitPool.tvlUsd, exitPool.fees24hUsd);
  }
  function existingOorExitCount(
    cooldown: { readonly consecutiveOorExits?: number | null } | null,
  ): number {
    return cooldown?.consecutiveOorExits ?? 0;
  }
  // Read the existing row for an exit-cooldown arm merge. No arm intended
  // (willArm=false) skips the read; a failed read latches the fail-closed
  // ENTER block and defers — it must never read as "no cooldown", or the
  // caller's INSERT OR REPLACE would shrink a longer active horizon.
  function readExistingCooldownForArm(
    targetPoolAddress: string,
    willArm: boolean,
  ): Effect.Effect<
    { readonly tag: "deferred" } | { readonly tag: "read"; readonly cooldown: PoolCooldown | null },
    never
  > {
    return Effect.gen(function* () {
      if (!willArm) return { tag: "deferred" as const };
      const existingRead = yield* rt.db.getPoolCooldown(targetPoolAddress).pipe(
        Effect.map((cooldown) => ({ ok: true as const, cooldown })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
      );
      if (!existingRead.ok) {
        poolCooldownWriteFailures.add(targetPoolAddress);
        logger.warn(
          "[cooldown-gate] existing cooldown read FAILED — exit cooldown arm deferred, ENTER blocked fail-closed until a merged arm persists",
          {
            pool: targetPoolAddress,
            error:
              existingRead.error instanceof Error
                ? existingRead.error.message
                : String(existingRead.error),
          },
        );
        return { tag: "deferred" as const };
      }
      return { tag: "read" as const, cooldown: existingRead.cooldown };
    });
  }
  function maybeArmTpRearm(
    exitDecision: AgentDecision,
    targetPoolAddress: string,
    realizedPnlUsd: number | null,
  ): Effect.Effect<boolean, never> {
    if (rt.config.tpRearmEnabled !== true) return Effect.succeed(false);
    if (exitReasonTag(exitDecision.reasoning) !== "tp-target") return Effect.succeed(false);
    const winReentryMinNetUsd = rt.config.winReentryMinNetUsd ?? DEFAULT_WIN_REENTRY_MIN_NET_USD;
    if (!isTpRearmEligible(exitDecision.reasoning, realizedPnlUsd, winReentryMinNetUsd)) {
      logger.info(
        `[tp-rearm] Pool ${targetPoolAddress} TP exit was not a verified profitable win (realized $${realizedPnlUsd === null ? "null" : realizedPnlUsd.toFixed(2)} < $${winReentryMinNetUsd.toFixed(2)}) — re-arm skipped, normal exit cooldown applies`,
      );
      return Effect.succeed(false);
    }
    return Effect.gen(function* () {
      const stamped = yield* rt.db
        .setMetadata(`tp_rearm:${targetPoolAddress}`, String(Date.now()))
        .pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
      if (!stamped) {
        logger.warn(
          "[tp-rearm] re-arm stamp write failed — falling back to the normal exit cooldown",
          { pool: targetPoolAddress },
        );
        return false;
      }
      logger.info(
        `[tp-rearm] Pool ${targetPoolAddress} TP exit — cooldown skipped, below-market re-arm armed (${numberOrDefault(rt.config.tpRearmWindowMs, 3_600_000)}ms)`,
      );
      return true;
    });
  }
  /**
   * Per-trigger cooldown arm. OOR keeps its escalation, low-yield scales by
   * measured fee density, loss-cap applies the long thesis-failure block.
   * Every trigger duration is floored at `MIN_REENTRY_COOLDOWN_MS`
   * (`applyMinReentryFloor`, shared with replay) so a shorter trigger can
   * never shorten the generic churn throttle. Null means "no trigger-specific
   * arm" (loss-cap disabled → the generic re-entry buffer applies).
   */
  function triggerCooldownArm(
    trigger: ExitCooldownTrigger,
    targetPoolAddress: string,
    existingCooldown: PoolCooldown | null,
    existingOorCount: number,
    minReentryMs: number,
  ): PoolCooldown | null {
    if (trigger === "oor") {
      const newOorCount = nextOorExitCount("oor", existingOorCount);
      const cooldownDuration = applyMinReentryFloor(
        computeCooldownForExit({
          trigger: "oor",
          consecutiveOorExits: existingOorCount,
          config: rt.config,
          feeDensityPpmPerDay: null,
        }),
        minReentryMs,
      );
      const hours = (cooldownDuration / 3_600_000).toFixed(1);
      logger.info(
        `[cooldown] Pool ${targetPoolAddress} on cooldown for ${hours}h — OOR exit #${newOorCount}`,
      );
      return mergePoolCooldown(existingCooldown, {
        poolAddress: targetPoolAddress,
        cooldownUntil: Date.now() + cooldownDuration,
        reason: `OOR exit (#${newOorCount})`,
        consecutiveOorExits: newOorCount,
      });
    }
    if (trigger === "loss-cap") {
      return lossCapCooldownArm(
        targetPoolAddress,
        existingCooldown,
        existingOorCount,
        minReentryMs,
      );
    }
    if (trigger === "low-yield") {
      // Fee density is trusted ONLY from the Data API (the only source
      // of measured per-pool fees — same precedent as the paper fee
      // accrual gate above). Gecko fees are a binStep base-rate MODEL
      // on real volume and heuristic fees are fabricated, so by repo
      // convention modeled/fabricated numbers get no gate vote: only
      // datapi feeds the density scaling, everything else passes null
      // and keeps the static legacy duration. Deliberately NOT
      // isMeasuredStatsSource(), which would admit gecko.
      const feeDensityPpmPerDay = frame.resolveExitFeeDensity(frame.pool, targetPoolAddress);
      const cooldownDuration = applyMinReentryFloor(
        computeCooldownForExit({
          trigger: "low-yield",
          consecutiveOorExits: existingOorCount,
          config: rt.config,
          feeDensityPpmPerDay,
        }),
        minReentryMs,
      );
      const hours = (cooldownDuration / 3_600_000).toFixed(1);
      logger.info(
        `[cooldown] Pool ${targetPoolAddress} on cooldown for ${hours}h — low yield exit`,
      );
      return mergePoolCooldown(existingCooldown, {
        poolAddress: targetPoolAddress,
        cooldownUntil: Date.now() + cooldownDuration,
        reason: `Low yield exit`,
        // Preserve the OOR escalation count (see nextOorExitCount).
        consecutiveOorExits: nextOorExitCount("low-yield", existingOorCount),
      });
    }
    return null;
  }

  /**
   * Loss-cap arm: a `[position-loss-cap]` EXIT closed the position at its hard
   * loss fraction, so the pool's entry thesis failed and it cools for the (long)
   * `lossCapCooldownMs` floored at `minReentryMs` instead of the generic churn
   * throttle. Null when the knob is 0 (disabled) — the caller then falls
   * through to that generic buffer.
   */
  function lossCapCooldownArm(
    targetPoolAddress: string,
    existingCooldown: PoolCooldown | null,
    existingOorCount: number,
    minReentryMs: number,
  ): PoolCooldown | null {
    const triggerDuration = computeCooldownForExit({
      trigger: "loss-cap",
      consecutiveOorExits: existingOorCount,
      config: rt.config,
      feeDensityPpmPerDay: null,
    });
    if (triggerDuration <= 0) return null;
    const duration = applyMinReentryFloor(triggerDuration, minReentryMs);
    const hours = (duration / 3_600_000).toFixed(1);
    logger.info(`[cooldown] Pool ${targetPoolAddress} on cooldown for ${hours}h — loss-cap exit`);
    return mergePoolCooldown(existingCooldown, {
      poolAddress: targetPoolAddress,
      cooldownUntil: Date.now() + duration,
      reason: "Loss-cap exit",
      consecutiveOorExits: existingOorCount,
    });
  }
  /**
   * Heavy-loss arm (HEAVY_LOSS_COOLDOWN_MS, default 0 = off). ANY exit that
   * closed at a mark loss of at least HEAVY_LOSS_COOLDOWN_PCT of the deposit
   * cools the pool for that horizon, merged by max with whatever the trigger
   * arm produced (a heavy loss that also armed OOR/low-yield/loss-cap keeps
   * the longer of the two). Field basis (2026-12-24 ledger, 178 priced
   * closes): the next close on a pool after a ≥3% losing close was net
   * −$19.88 over 15 closes against +$1.19 of foregone winners.
   */
  function applyHeavyLossArm(
    heavyLossMs: number,
    targetPoolAddress: string,
    existingCooldown: PoolCooldown | null,
    triggerArm: PoolCooldown | null,
    existingOorCount: number,
  ): PoolCooldown | null {
    if (heavyLossMs <= 0) return triggerArm;
    const hours = (heavyLossMs / 3_600_000).toFixed(1);
    logger.info(`[cooldown] Pool ${targetPoolAddress} on cooldown for ${hours}h — heavy-loss exit`);
    return mergePoolCooldown(triggerArm ?? existingCooldown, {
      poolAddress: targetPoolAddress,
      cooldownUntil: Date.now() + heavyLossMs,
      reason: "Heavy-loss exit",
      consecutiveOorExits: existingOorCount,
    });
  }
  /**
   * Generic same-pool re-entry throttle. It floors EVERY exit at
   * `MIN_REENTRY_COOLDOWN_MS` and arms it when no trigger-specific duration
   * governs (a disabled loss-cap also falls through here). All other exit
   * types — trailing-stop, rotation, take-profit, yield-regression, W15,
   * fallen-angel — armed NOTHING before, so a hot pool could exit and re-admit
   * the same pool minutes later. Live forensics (2026-08): 5rCf1 re-entered
   * the same pool every ~10 min — 221 round-trips / 2 days, −$163 of pure
   * swap/spread cost drag at ~50% win rate. A 2h throttle blocks ~90% of that
   * churn class. `durationMs` is the resolved generic duration: the full
   * `minReentryMs` for losses/unknown PnL, or the capped win-aware cooldown
   * (`WIN_REENTRY_COOLDOWN_MS`) for a verified profitable win. 0 disables.
   */
  function minReentryCooldownArm(
    targetPoolAddress: string,
    existingCooldown: PoolCooldown | null,
    existingOorCount: number,
    durationMs: number,
    winAware: boolean,
  ): PoolCooldown | null {
    if (durationMs <= 0) return null;
    const cooldownUntil = Date.now() + durationMs;
    const hours = (durationMs / 3_600_000).toFixed(1);
    logger.info(
      `[cooldown] Pool ${targetPoolAddress} on cooldown for ${hours}h — ${
        winAware ? "win-aware re-entry buffer after profitable exit" : "re-entry buffer after exit"
      }`,
    );
    return mergePoolCooldown(existingCooldown, {
      poolAddress: targetPoolAddress,
      cooldownUntil,
      reason: winAware
        ? "Re-entry cooldown after exit (win-aware)"
        : "Re-entry cooldown after exit (churn throttle)",
      consecutiveOorExits: existingOorCount,
    });
  }
  function armForExit(
    cooldownTrigger: ExitCooldownTrigger | null,
    targetPoolAddress: string,
    existingCooldown: PoolCooldown | null,
    existingOorCount: number,
    minReentryMs: number,
    genericDurationMs: number,
    winAware: boolean,
  ): PoolCooldown | null {
    if (cooldownTrigger !== null) {
      const triggerArm = triggerCooldownArm(
        cooldownTrigger,
        targetPoolAddress,
        existingCooldown,
        existingOorCount,
        minReentryMs,
      );
      if (triggerArm !== null) return triggerArm;
    }
    return minReentryCooldownArm(
      targetPoolAddress,
      existingCooldown,
      existingOorCount,
      genericDurationMs,
      winAware,
    );
  }
  function resolveWinAwareTrigger(
    rawTrigger: ExitCooldownTrigger | null,
    winEligible: boolean,
    exitReason: string,
  ): ExitCooldownTrigger | null {
    if (!winEligible) return rawTrigger;
    if (rawTrigger === null) return null;
    // Profitable volatility exits are win rotations (tag `volatility`, not
    // `oor`/`il-dominance`); every other trigger class (loss-cap, OOR,
    // il-dominance, low-yield, or an OOR-grace exit) keeps its trigger arm
    // and is never shortened by the win-aware cooldown.
    if (rawTrigger === "oor" && exitReasonTag(exitReason) === "volatility") return null;
    return rawTrigger;
  }
  function resolveExitCooldownArmInputs(exitDecision: AgentDecision, position: PositionRecord) {
    const exitReason = exitDecision.reasoning;
    // Runtime stamp written by every close path (live + paper) immediately
    // after settlement computes the verified realized net PnL. Absent/null
    // on unpriceable or empty-reap closes → win-aware fails closed.
    const realizedPnlUsd = position.realizedPnlUsd ?? null;
    const rawTrigger = classifyExitCooldownTrigger(
      exitReason,
      position,
      rt.config.oorGracePeriodCycles,
    );
    const minReentryMs = rt.config.minReentryCooldownMs;
    const winReentryCooldownMs = rt.config.winReentryCooldownMs ?? DEFAULT_WIN_REENTRY_COOLDOWN_MS;
    const winReentryMinNetUsd = rt.config.winReentryMinNetUsd ?? DEFAULT_WIN_REENTRY_MIN_NET_USD;
    const winEligible = isWinReentryEligible(exitReason, realizedPnlUsd, winReentryMinNetUsd);
    const cooldownTrigger = resolveWinAwareTrigger(rawTrigger, winEligible, exitReason);
    const genericDurationMs = resolveReentryCooldownMs({
      exitReason,
      realizedPnlUsd,
      winReentryCooldownMs,
      winReentryMinNetUsd,
      minReentryCooldownMs: minReentryMs,
    });
    return {
      cooldownTrigger,
      minReentryMs,
      genericDurationMs,
      winAware: cooldownTrigger === null && winEligible,
      heavyLossMs: heavyLossCooldownMsFor(positionLossFraction(position), rt.config),
    };
  }
  frame.resolveExitCooldown = (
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
      if (exitDecision.action !== "EXIT") return null;
      if (position === undefined) return null;
      const targetPoolAddress = exitDecision.poolAddress;
      const realizedPnlUsd = position.realizedPnlUsd ?? null;

      // TP re-arm ("repo bawah"): a VERIFIED PROFITABLE take-profit exit
      // stamps a short-lived re-arm window instead of arming the pool cooldown;
      // the next normal ENTER on this pool becomes a below-market single-sided
      // quote bid. A losing/unknown-PnL TP exit never bypasses the cooldown.
      if (yield* frame.maybeArmTpRearm(exitDecision, targetPoolAddress, realizedPnlUsd)) {
        return null;
      }

      const inputs = resolveExitCooldownArmInputs(exitDecision, position);
      const willArm =
        inputs.cooldownTrigger !== null || inputs.genericDurationMs > 0 || inputs.heavyLossMs > 0;
      const existingRead = yield* readExistingCooldownForArm(targetPoolAddress, willArm);
      if (existingRead.tag !== "read") return null;
      const existingCooldown = existingRead.cooldown;
      const existingOorCount = frame.existingOorExitCount(existingCooldown);

      const arm = armForExit(
        inputs.cooldownTrigger,
        targetPoolAddress,
        existingCooldown,
        existingOorCount,
        inputs.minReentryMs,
        inputs.genericDurationMs,
        inputs.winAware,
      );
      return applyHeavyLossArm(
        inputs.heavyLossMs,
        targetPoolAddress,
        existingCooldown,
        arm,
        existingOorCount,
      );
    });
  frame.advisory.runShadowLog = runSystemOneShadowLog;
  frame.loadPoolPriceOhlcv = loadPoolPriceOhlcv;
  frame.loadTaSignal = loadTaSignal;
  frame.barsOfSignal = barsOfSignal;
  frame.ascendingBars = ascendingBars;
  frame.timeframeFromBars = timeframeFromBars;
  frame.buildBonusStageTimeframes = buildBonusStageTimeframes;
  frame.resolveIntradayTimeframes = resolveIntradayTimeframes;
  frame.loadIntradaySignals = loadIntradaySignals;
  frame.assembleBonusStageSupport = assembleBonusStageSupport;
  frame.loadBonusStageSupport = loadBonusStageSupport;
  frame.loadSupportRangeTaContext = loadSupportRangeTaContext;
  frame.resolveSupportRangePlanForPool = resolveSupportRangePlanForPool;
  frame.resolveSupportRangeLifecycleExitForPosition = resolveSupportRangeLifecycleExitForPosition;
  frame.parsePositiveMetaNumber = parsePositiveMetaNumber;
  frame.bonusStageLevelKey = bonusStageLevelKey;
  frame.clearBonusStageMetadata = clearBonusStageMetadata;
  frame.clearBonusStageIfStored = clearBonusStageIfStored;
  frame.updateBonusStageMetadata = updateBonusStageMetadata;
  frame.computeBonusStageVerdictForPosition = computeBonusStageVerdictForPosition;
  frame.resolveBonusStageForPosition = resolveBonusStageForPosition;
  frame.resolveExitFeeDensity = resolveExitFeeDensity;
  frame.existingOorExitCount = existingOorExitCount;
  frame.maybeArmTpRearm = maybeArmTpRearm;
}
