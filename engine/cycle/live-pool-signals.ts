/**
 * Stale/TA/bonus-stage/support-range signals and exit cooldown helpers for
 * the live evaluatePool kernel.
 */

import { evaluateBonusStage, evaluateBonusStageSupport } from "../bonus-stage.js";
import {
  DEFAULT_WIN_REENTRY_COOLDOWN_MS,
  DEFAULT_WIN_REENTRY_MIN_NET_USD,
  heavyLossCooldownMsFor,
  isWinReentryEligible,
  mergePoolCooldown,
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
import { TA_EXHAUSTION_MIN_POINTS } from "../ta-exhaustion.js";
import { TA_SIGNAL_MIN_POINTS, assessTaSignal } from "../ta-signals.js";
import { AgentDecision, PoolCooldown, PoolState } from "../types.js";
import {
  booleanOrNull,
  logger,
  numberOrDefault,
  numberOrNull,
  poolCooldownWriteFailures,
  stringOrNull,
} from "./cycle-support.js";
import { classifyExitCooldownTrigger, resolveFeeDensityPpmPerDay } from "./program-policy.js";
import { computeCooldownArmKernel } from "./blood-exit-pipeline.js";
import { armCooldownFailClosed } from "./cooldown-arm-fail-closed.js";
import * as Effect from "effect/Effect";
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
} from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { readSnapshotSeries } from "./snapshot-history.js";

type PoolSignalsHelpers = Pick<
  LivePoolFrame,
  | "isStaleRead"
  | "poolHasStaleRead"
  | "isManagedPoolForEnter"
  | "resolveExitCooldown"
  | "loadPoolPriceOhlcv"
  | "loadTaSignal"
  | "barsOfSignal"
  | "ascendingBars"
  | "timeframeFromBars"
  | "buildBonusStageTimeframes"
  | "resolveIntradayTimeframes"
  | "loadIntradaySignals"
  | "assembleBonusStageSupport"
  | "loadBonusStageSupport"
  | "loadSupportRangeTaContext"
  | "resolveSupportRangePlanForPool"
  | "resolveSupportRangeLifecycleExitForPosition"
  | "parsePositiveMetaNumber"
  | "bonusStageLevelKey"
  | "clearBonusStageMetadata"
  | "clearBonusStageIfStored"
  | "updateBonusStageMetadata"
  | "computeBonusStageVerdictForPosition"
  | "resolveBonusStageForPosition"
  | "resolveExitFeeDensity"
  | "existingOorExitCount"
  | "maybeArmTpRearm"
>;

export function createPoolSignalsHelpers(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): PoolSignalsHelpers {
  const isStaleRead = (pos: PositionRecord): boolean => frame.stalePositionIds.has(pos.positionId);
  const poolHasStaleRead = (): boolean =>
    frame.poolPositions.some((p) => frame.stalePositionIds.has(p.positionId));
  const isManagedPoolForEnter = (): boolean =>
    frame.poolPositions.length > 0 ||
    rt.approvedPoolAddresses.includes(frame.poolAddress) ||
    rt.autonomousCandidatePools.has(frame.poolAddress) ||
    rt.marketScanPools.has(frame.poolAddress) ||
    // Launch Mode v2: launch-gated pools are managed pools once the
    // execution lane is enabled (empty set on the default path).
    rt.launchScanPools.has(frame.poolAddress);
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
      const taSnaps = yield* readSnapshotSeries(
        rt.db,
        frame.poolAddress,
        frame.pool.timestamp - taWindowMs,
        frame.pool.timestamp,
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
   * Profitable win rotation check for the trigger class: volatility exits drop
   * their OOR arm, every other trigger keeps its arm and is never shortened.
   */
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
    return {
      cooldownTrigger,
      minReentryMs,
      winAware: cooldownTrigger === null && winEligible,
      winEligible,
      winReentryCooldownMs,
      winReentryMinNetUsd,
      heavyLossMs: heavyLossCooldownMsFor(positionLossFraction(position), rt.config),
    };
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
        inputs.cooldownTrigger !== null || inputs.minReentryMs > 0 || inputs.heavyLossMs > 0;
      const existingRead = yield* readExistingCooldownForArm(targetPoolAddress, willArm);
      if (existingRead.tag !== "read") return null;
      const existingCooldown = existingRead.cooldown;
      const existingOorCount = frame.existingOorExitCount(existingCooldown);

      const feeDensityPpmPerDay =
        inputs.cooldownTrigger === "low-yield"
          ? frame.resolveExitFeeDensity(frame.pool, targetPoolAddress)
          : null;
      const armInput = {
        trigger: inputs.cooldownTrigger,
        targetPoolAddress,
        existingCooldown,
        existingOorCount,
        minReentryMs: inputs.minReentryMs,
        winAware: inputs.winAware,
        winEligible: inputs.winEligible,
        winReentryCooldownMs: inputs.winReentryCooldownMs,
        winReentryMinNetUsd: inputs.winReentryMinNetUsd,
        exitReason: exitDecision.reasoning,
        realizedPnlUsd,
        config: rt.config,
        feeDensityPpmPerDay,
        nowMs: Date.now(),
      };
      return yield* armCooldownFailClosed(
        "scan-cycle",
        targetPoolAddress,
        () => computeCooldownArmKernel(armInput),
        (arm) =>
          applyHeavyLossArm(
            inputs.heavyLossMs,
            targetPoolAddress,
            existingCooldown,
            arm,
            existingOorCount,
          ),
      );
    });
  frame.advisory.runShadowLog = () =>
    rt.advisoryHost !== null
      ? rt.advisoryHost.runShadowLog(rt, frame)
      : Effect.succeed(frame.advisory.idleConsult);
  return {
    isStaleRead,
    poolHasStaleRead,
    isManagedPoolForEnter,
    resolveExitCooldown,
    loadPoolPriceOhlcv,
    loadTaSignal,
    barsOfSignal,
    ascendingBars,
    timeframeFromBars,
    buildBonusStageTimeframes,
    resolveIntradayTimeframes,
    loadIntradaySignals,
    assembleBonusStageSupport,
    loadBonusStageSupport,
    loadSupportRangeTaContext,
    resolveSupportRangePlanForPool,
    resolveSupportRangeLifecycleExitForPosition,
    parsePositiveMetaNumber,
    bonusStageLevelKey,
    clearBonusStageMetadata,
    clearBonusStageIfStored,
    updateBonusStageMetadata,
    computeBonusStageVerdictForPosition,
    resolveBonusStageForPosition,
    resolveExitFeeDensity,
    existingOorExitCount,
    maybeArmTpRearm,
  };
}
