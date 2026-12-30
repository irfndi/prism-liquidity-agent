/**
 * The replay driver: one tick strip through the shared decision/risk kernel
 * (ENTER sizing/allocation, EXIT precedence, trailing stop, economic rebalance)
 * with the live paper cost model. Per-pool and portfolio-free by design.
 */
import { trailingEquityUsd } from "../../engine/cycle/launch-helpers.js";
import {
  launchEquityTakeProfitTriggered,
  measureCurrentLaunchFees1h,
  resolveLaunchDrawdownPct,
} from "../../engine/cycle/launch-helpers.js";
import { evaluateBidaskFlip } from "../../engine/bidask-flip.js";
import {
  normalBidAskAboveRangeExitReason,
  shouldSkipGenericRebalanceForNormalBidAsk,
} from "../../engine/normal-bidask-lifecycle.js";
import { replayNormalBidAskPlan, replayNormalBidAskQuoteSkip } from "./replay/normal-bidask.js";
import { resolveFeeDensityPerDay } from "../../engine/cycle/program-policy.js";
import { SOL_MINT } from "../../engine/constants.js";
import { DEFAULT_RUNNER_MIN_DRIFT_BINS } from "../../engine/market-runner.js";
import { planRunnerChaseUp } from "../../engine/runner-chase-relist.js";
import { isKnownFallingKnife, windowPriceChangePct } from "../../engine/scan-set.js";
import {
  resolveSolBidBand,
  SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT,
  SOL_BID_RESEARCH_DEFAULT_EXIT_SWAP_COST_PCT,
  solBidBandCandidate,
  solBidPaperCloseCostsUsd,
} from "../../engine/sol-bid-research.js";
import { launchEntrySizeUsd } from "../../engine/launch-position.js";
import { feesMeasuredOf } from "../../engine/fee-known-replay.js";
import { evaluateReplayPool } from "./replay/evaluate-pool.js";
import { ReplayKernelSession } from "./replay/kernel-batch.js";
import type { ReplayEvaluationInput, ReplayPosition } from "./replay/evaluate-pool.js";
import { dynamicMinEntrySizeUsd, isBelowMinTicket } from "../../engine/entry-sizing.js";
import {
  DEFAULT_PAPER_PRIORITY_FEE_USD,
  DEFAULT_PAPER_TX_COST_USD,
  DEFAULT_SOL_PRICE_USD,
  decomposePnl,
  isMajorLeg,
  modelEntryOverhead,
  resolveNonMajorLegValueUsd,
} from "../../engine/execution-reality.js";
import { exitReasonTag } from "../../engine/exit-reason.js";
import { measureFeeDecayFees1h } from "../../engine/fee-decay-exit.js";

import { stableDailyFeesUsd } from "../../engine/fee-capture.js";
import { evaluateHotWindowEnter, hotWindowDayKey } from "../../engine/hot-window.js";
import { resolveNormalEnterTpLadder } from "../../engine/cycle/program-policy.js";
import { DEFAULT_WIN_REENTRY_MIN_NET_USD } from "../../engine/cooldown.js";
import { isTpRearmEligible, planTpRearm } from "../../engine/tp-rearm.js";
import { createLogger } from "../../engine/logger.js";
import { clmmPositionLegsUsd, clmmPositionValue } from "../../engine/pnl.js";
import { bloodReplayKernels } from "./replay/replay-kernels.js";
import { snapshotPriceDrift } from "../../engine/scan-set.js";
import { DLMMStrategy } from "../../engine/strategy-service.js";
import { hasMeasuredVolume } from "../../engine/types.js";
import { computePassiveBenchmarks } from "./benchmarks.js";
import {
  entryCostIsLegacy,
  feeHaircutScale,
  paperSwapCostPct,
  resolveCloseCostUsd,
  resolveEntryExecution,
  resolveExitExecution,
  splitLegacyCost,
  type CostSplit,
  type ExitExecution,
} from "./costs.js";
import {
  appendTickReturn,
  computeSharpeRatio,
  inferTickIntervalMs,
  initialReferencePoint,
  isBinInRange,
  positionHalfWidthOf,
  requireNonEmptyTicks,
  resolveEffectiveHalfWidth,
  resolveExitNotional,
  resolvePreFilterThresholds,
  rebaseAfterEconomicRebalance,
  resolveReplayFeeShare,
  shouldExitOnDrift,
  shouldRebalancePosition,
  summarizeExitStats,
  tagPreFilterRejection,
  tickStatsSource,
  trackPositionPeak,
} from "./metrics.js";
import { createReplayCooldowns, resolveReplayCooldownConfig } from "./cooldowns.js";
import { buildExpectedProfitInputs, buildTaInputs, captureEntryAprPct } from "./replay-inputs.js";
import { resolveReplayHotWindowConfig } from "./replay-config.js";
import { resolveReplayHotWindowSolBidConfig } from "./replay-config.js";
import {
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
} from "../../engine/cycle/quantized-pool-context.js";
import { matchStrategyLane } from "../../engine/cycle/strategy-lane.js";
import type { PoolState } from "../../engine/types.js";
import type { BacktestConfig, BacktestResultWithPassiveBenchmarks, HistoryTick } from "./types.js";
import type { EntryStrategySpec } from "../../engine/types.js";

const log = createLogger("Backtest");

/** #575 replay fee-decay observation: normal-lane held positions only, measured datapi 1h fees. */
async function observeReplayFeeDecay(
  kernelSession: ReplayKernelSession,
  tick: HistoryTick,
  hasHeldPosition: boolean,
  isHot: boolean,
  peakFees1hUsd: number | null,
) {
  if (!hasHeldPosition || isHot) return { peakFees1hUsd, currentFees1hUsd: null };
  const currentFees1hUsd = measureFeeDecayFees1h(
    tick.pool.statsSource,
    tick.pool.feeYieldWindows?.["1h"] ?? null,
    tick.pool.tvlUsd,
  );
  const peakAfterObservation = await kernelSession.run((resolver) =>
    bloodReplayKernels(resolver).updateFeeDecayPeak(peakFees1hUsd, currentFees1hUsd),
  );
  return {
    peakFees1hUsd: peakAfterObservation,
    currentFees1hUsd,
  };
}

/**
 * Producer behind the previous tick's stats tag (v53): replay must compare TVL
 * only within one producer, exactly like the live path.
 */
function previousTickStatsProvider(tick: HistoryTick | undefined): PoolState["statsProvider"] {
  return tick === undefined ? undefined : tick.pool.statsProvider;
}

// oxlint-disable-next-line complexity -- replay driver tick loop with lane dispatch and lifecycle overrides.
export async function runBacktestFromTicks(
  ticks: ReadonlyArray<HistoryTick>,
  cfg: BacktestConfig,
): Promise<BacktestResultWithPassiveBenchmarks> {
  const strategy = DLMMStrategy;
  const kernelSession = new ReplayKernelSession();
  const initialValue = 10_000;
  let portfolioValue = initialValue;
  let rebalances = 0;
  let totalFees = 0;
  let totalIl = 0;
  let totalSlippageAndShortfallUsd = 0;
  let totalGasAndRentUsd = 0;
  const tradePnls: number[] = [];

  requireNonEmptyTicks(ticks.length);

  const tickIntervalMs = inferTickIntervalMs(ticks);
  const ticksPerYear = (365 * 24 * 60 * 60 * 1000) / tickIntervalMs;

  const effectiveHalfWidth = resolveEffectiveHalfWidth(ticks[0]!.pool.binStep, cfg);

  let previousTvl = ticks[0]!.pool.tvlUsd;
  // Sliding 26h window anchor for price-drift metrics (live parity: the
  // engine anchors fee/IL drift to the oldest snapshot in its 26h window;
  // replay previously passed no drift context, so IL ran on the binStep
  // proxy forever — fine pools got a permanent free pass).
  let driftWindowAnchorIdx = 0;
  const DRIFT_WINDOW_MS = 26 * 60 * 60 * 1000;
  // TA closes window (BR8 review): live uses max(1h, 2×35 × scanInterval).
  // Replay cadence is estimated from TRAILING ticks only (no look-ahead:
  // a full-history median would let future ticks resize earlier windows).
  let currentLowerBinId = ticks[0]!.pool.activeBinId - effectiveHalfWidth;
  let currentUpperBinId = ticks[0]!.pool.activeBinId + effectiveHalfWidth;
  let hasPosition = false;
  let positionSizeUsd = 0;
  let positionPeakUsd = 0;
  // Refundable rent lock debited while a position is open (W3-FIDELITY).
  let positionRentLockUsd = 0;
  // Consecutive trailing-stop breach cycles (live trailingStopBreachCount):
  // the kernel computes the next count; the driver persists it across ticks.
  let trailingBreachCount = 0;
  let lastRebalanceTick = -cfg.minHoldTicks;

  // ── Admit/reject census + exit stats (backtest fidelity telemetry) ────────
  // enterAttempts === admitted + sum(rejectionsByReason): every no-position
  // tick is exactly one of {pre-filter reject, risk reject, admit}.
  let enterAttempts = 0;
  let admitted = 0;
  const rejections: Record<string, number> = {};
  const exitCounts: Record<string, number> = {};
  const exitWins: Record<string, number> = {};
  const exitHoldHours: Record<string, number[]> = {};
  let entryTimestamp = 0;
  let entryDepositedUsd = 0;
  let positionFeesUsd = 0;
  // BR8 review: lifetime debits the TA projection must carry to predict
  // settlement — paid entry charge + prior rebalance debits (IL + swap;
  // the mark re-bases after a rebalance, so both legs must be retained).
  let positionRebalanceCostsUsd = 0;
  let positionEntryCostUsd = 0;
  // BR9: measured entry APR baseline (datapi prints only; 0 = unrecorded).
  let entryAprPct = 0;
  // #575: normal-lane 1h-fee decay peak, seeded at the first post-entry
  // measured tick (reset on entry/exit — never seeded from pre-entry history).
  let feeDecayPeakFees1hUsd: number | null = null;
  let feeDecayCurrentFees1hUsd: number | null = null;
  // AX-P hot-window lane state: null config = lane off (default, golden-safe).
  // Trips/day + realized-by-day mirror live's hot_trips:<day> metadata counter
  // and its closed-hot realized sum (readHotWindowDayState), at tick granularity.
  const hotCfg = resolveReplayHotWindowConfig(cfg);
  const hotSolBidCfg = resolveReplayHotWindowSolBidConfig(cfg);
  let positionMode: "normal" | "normal-bidask" | "hot-window" | "launch" = "normal";
  // Single-sided Y funding: the hot-window SOL bid band, a TP re-arm bid and
  // the paper SOL deep-bid research lane; single-sided X funding: a flipped
  // bid-ask ask ladder (token bag re-listed above market).
  let positionSingleSidedY = false;
  let positionSingleSidedX = false;
  let positionEntryActiveBinId = 0;
  let hotSolBidFilled = false;
  // Below-spot BidAsk resting-bid fill evidence: an in-range tick after entry.
  let normalBidaskEverInRange = false;
  // Entry deposit distribution (live `entryDistribution`): `bidask` positions
  // are the input shape the bid-ask flip REBALANCE acts on. `spot` default
  // keeps every pre-lane replay byte-identical.
  let positionEntryDistribution: EntryStrategySpec = "spot";
  // Last range-establishing print (ENTER or REBALANCE), live `lastRebalanceAt`.
  let lastRangeChangeAtMs = 0;
  // Paper SOL deep-bid research lane state: sticky fill marker, anchor bin of
  // the current deep-band placement (chase-up clock), launch fee peak, and the
  // current out-of-range stint timer (stale-no-fee exit).
  let solBidFilled = false;
  let solBidAnchorBinId = 0;
  let solBidBandHalfWidthBins = 0;
  let launchPeakFees1hUsd: number | null = null;
  let outOfRangeSinceMs: number | null = null;
  const researchActive = cfg.solBidResearchEnabled === true;
  const hotTripsByDay = new Map<string, number>();
  const hotRealizedByDay = new Map<string, number>();
  // Take-profit ladder (`[tp-target]`, normal lane) + TP re-arm stamp. Both
  // mirror live: the ladder is built at ENTER from the config rung, the stamp
  // is the `tp_rearm:<pool>` metadata the next ENTER's plan reads.
  let positionTpTargetPrice: number | null = null;
  let tpRearmAtMs: number | null = null;

  /** Daily-loss halt verdict for a tick instant (live: today's hot realized < −halt). */
  function isHotHalted(atMs: number): boolean {
    if (hotCfg === null) return false;
    return (hotRealizedByDay.get(hotWindowDayKey(atMs)) ?? 0) < -hotCfg.dailyLossHaltUsd;
  }

  /** Whether the currently open position is a hot-window hold. */
  function isHotHeld(): boolean {
    return positionMode === "hot-window";
  }

  /** Book a closed hot position's realized PnL into its close-day ledger. */
  function bookHotRealized(atMs: number, realizedUsd: number): void {
    const key = hotWindowDayKey(atMs);
    hotRealizedByDay.set(key, (hotRealizedByDay.get(key) ?? 0) + realizedUsd);
  }
  // AX-X replay parity: the pool cooldown an exit arms and the per-pool
  // consecutive-loss breaker. Every duration is 0 unless the caller passes a
  // knob, so an unconfigured replay behaves exactly as before.
  const cooldowns = createReplayCooldowns(resolveReplayCooldownConfig(cfg));
  let [referencePrice, referenceBinId] = initialReferencePoint(ticks);
  let emptyBinBypassNoted = false;

  // Rejected tick: flatten the return and advance the TVL baseline.
  function skipTick(tick: HistoryTick): void {
    previousTvl = tick.pool.tvlUsd;
    strategyReturns.push(0);
  }

  // Admit/reject census: every no-position tick is exactly one of
  // {pre-filter reject, risk reject, admit}; enterAttempts never counts
  // ticks while a position is held.
  function recordRejection(tag: string): void {
    if (hasPosition) return;
    enterAttempts++;
    rejections[tag] = (rejections[tag] ?? 0) + 1;
  }

  /**
   * Pre-filter verdict handling (live parity): the pre-filter gates ENTER
   * only. With no position the tick is skipped; held positions proceed
   * through accrual + kernel so deteriorating TVL/auth cannot suppress the
   * exits that protect them (Policy.tla SafetyPrecedence). Returns true
   * when the tick must be skipped.
   */
  function handlePrefilterRejection(tick: HistoryTick, tag: string | null): boolean {
    if (tag === null) return false;
    recordRejection(tag);
    if (hasPosition) return false;
    skipTick(tick);
    return true;
  }

  function recordExit(reason: string, atTick: number, realizedValueUsd: number): void {
    exitCounts[reason] = (exitCounts[reason] ?? 0) + 1;
    // A win = the hold realized (position value at exit + fees earned during
    // the hold) at least the deposited amount.
    if (realizedValueUsd >= entryDepositedUsd) exitWins[reason] = (exitWins[reason] ?? 0) + 1;
    if (entryDepositedUsd > 0) {
      tradePnls.push(realizedValueUsd - entryDepositedUsd);
    }
    const holdHours =
      entryTimestamp > 0 ? (ticks[atTick]!.pool.timestamp - entryTimestamp) / 3_600_000 : 0;
    (exitHoldHours[reason] ??= []).push(Math.max(0, holdHours));
    entryTimestamp = 0;
    entryDepositedUsd = 0;
    positionFeesUsd = 0;
    positionRebalanceCostsUsd = 0;
    positionEntryCostUsd = 0;
    entryAprPct = 0;
    feeDecayPeakFees1hUsd = null;
    positionMode = "normal";
    positionSingleSidedY = false;
    positionSingleSidedX = false;
    positionEntryActiveBinId = 0;
    hotSolBidFilled = false;
    positionEntryDistribution = "spot";
    lastRangeChangeAtMs = 0;
    solBidFilled = false;
    solBidAnchorBinId = 0;
    solBidBandHalfWidthBins = 0;
    launchPeakFees1hUsd = null;
    outOfRangeSinceMs = null;
    positionTpTargetPrice = null;
  }

  interface ExitAccounting {
    readonly exit: ExitExecution;
    readonly rentRefundUsd: number;
  }

  /**
   * Book entry overhead + rent lock into the decomposition accumulators and
   * return the total cash debit. Callers set position identity fields.
   */
  function bookEntryAccounting(
    tick: HistoryTick,
    sizeUsd: number,
    singleSidedDeposit = false,
  ): number {
    const entry = resolveEntryExecution(cfg, sizeUsd, singleSidedDeposit);
    totalSlippageAndShortfallUsd += entry.nonRefundable.slippage;
    totalGasAndRentUsd += entry.nonRefundable.gasAndRent;
    positionEntryCostUsd = entry.nonRefundable.total;
    positionRentLockUsd = entry.rentLockUsd;
    entryTimestamp = tick.pool.timestamp;
    entryDepositedUsd = sizeUsd + entry.nonRefundable.total;
    positionFeesUsd = 0;
    positionRebalanceCostsUsd = 0;
    feeDecayPeakFees1hUsd = null;
    return entry.totalCashOutUsd;
  }

  /** Funded entry legs for CLMM valuation: Y-only for a SOL bid / TP re-arm
   *  bid, X-only for a flipped bid-ask ask ladder, else the legacy 50/50
   *  fallback (absent fields). */
  function positionEntryLegsUsd() {
    if (positionSingleSidedY) return { entryAmountXUsd: 0, entryAmountYUsd: positionSizeUsd };
    if (positionSingleSidedX) return { entryAmountXUsd: positionSizeUsd, entryAmountYUsd: 0 };
    return {};
  }

  /** Non-major leg USD a single-sided settlement actually sells (from the held legs). */
  function singleSidedNonMajorLegUsd(tick: HistoryTick, exitNotionalUsd: number): number {
    const legs = clmmPositionLegsUsd({
      sizeUsd: positionSizeUsd,
      anchorPrice: referencePrice,
      anchorBinId: referenceBinId,
      currentPrice: tick.pool.currentPrice,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      binStep: tick.pool.binStep,
      ...positionEntryLegsUsd(),
    });
    return resolveNonMajorLegValueUsd({
      positionValueUsd: exitNotionalUsd,
      entryAmountXUsd: legs.xLegUsd,
      entryAmountYUsd: legs.yLegUsd,
      tokenXSymbol: tick.pool.tokenXSymbol,
      tokenYSymbol: tick.pool.tokenYSymbol,
    });
  }

  /** Book exit costs (and refundable rent-lock return) into the decomposition. */
  function bookExitAccounting(tick: HistoryTick, exitNotionalUsd: number): ExitAccounting {
    // A single-sided position's settlement sells only the non-major leg it
    // actually holds (zero while a resting SOL bid holds pure quote).
    const singleSided = positionSingleSidedY || positionSingleSidedX;
    const nonMajorLegValueUsd = singleSided
      ? singleSidedNonMajorLegUsd(tick, exitNotionalUsd)
      : undefined;
    if (positionMode === "launch" && researchActive) {
      const exit = researchCloseCost(tick, nonMajorLegValueUsd ?? 0);
      totalSlippageAndShortfallUsd += exit.slippage;
      totalGasAndRentUsd += exit.gasAndRent;
      const rentRefundUsd = positionRentLockUsd;
      positionRentLockUsd = 0;
      return { exit, rentRefundUsd };
    }
    const exit = resolveExitExecution(cfg, {
      exitNotionalUsd,
      grossFeesUsd: positionFeesUsd,
      tickTimestampMs: tick.pool.timestamp,
      entryTimestampMs: entryTimestamp,
      pool: tick.pool,
      ...(nonMajorLegValueUsd !== undefined ? { nonMajorLegValueUsd } : undefined),
    });
    totalSlippageAndShortfallUsd += exit.slippage;
    totalGasAndRentUsd += exit.gasAndRent;
    const rentRefundUsd = positionRentLockUsd;
    positionRentLockUsd = 0;
    return { exit, rentRefundUsd };
  }

  /** Research-lane close cost: live `solBidPaperCloseCostsUsd` — only the
   *  acquired token-X leg is swapped back to SOL; tx/harvest/conversion stay. */
  function researchCloseCost(tick: HistoryTick, xLegValueUsd: number): ExitExecution {
    const ageDays =
      entryTimestamp > 0 ? Math.max(0, (tick.pool.timestamp - entryTimestamp) / 86_400_000) : 0;
    const swapCostPct =
      cfg.solBidResearchExitSwapCostPct ?? SOL_BID_RESEARCH_DEFAULT_EXIT_SWAP_COST_PCT;
    const total = solBidPaperCloseCostsUsd({
      positionSizeUsd,
      ageDays,
      cumulativeGrossFeesUsd: positionFeesUsd,
      exitSwapCostPct: swapCostPct,
      xLegValueUsd,
      harvestCostUsd: cfg.paperHarvestCostUsd,
      conversionCostPct: cfg.paperConversionCostPct,
      txCostUsd: cfg.paperTxCostUsd,
    });
    const slippage = Math.max(0, swapCostPct) * Math.max(0, xLegValueUsd);
    return {
      total,
      slippage,
      gasAndRent: Math.max(0, total - slippage),
      shortfallBps: 0,
      shortfallUsd: 0,
      chunks: 1,
    };
  }

  const strategyReturns: number[] = [0];
  let prevPortfolioValue = initialValue;

  // Pre-filter evaluation for one tick: bin-util unknown handling (empty-bin
  // tolerance) plus the strategy gate. Returns the rejection tag or null.
  function evaluateTickPreFilter(
    tick: HistoryTick,
    metrics: ReturnType<typeof strategy.computeMetrics>,
  ): string | null {
    // Empty bin array => bin utilization is UNKNOWN, not 0. The paper DB stores
    // bins:[] for every snapshot row, so treating it as 0 rejects every tick
    // and the replay measures nothing. Tolerate by default (mirrors the live
    // "unknown metrics skip their gate" rule); with tolerance OFF the unknown
    // degrades to 0 and the gate rejects exactly as the pre-fix replay did.
    const binsEmpty = tick.binArray.bins.length === 0;
    const tolerateEmptyBins = cfg.backtestTolerateEmptyBins ?? true;
    const binUtilKnown = binsEmpty ? !tolerateEmptyBins : metrics.binUtilizationKnown;
    if (binsEmpty && tolerateEmptyBins && !emptyBinBypassNoted) {
      emptyBinBypassNoted = true;
      log.debug(
        "Empty bin array — bin utilization UNKNOWN, skipping the bin-util pre-filter gate",
        { pool: tick.pool.address, timestamp: tick.pool.timestamp },
      );
    }
    // AX-P: auth/bin-util floors come from cfg (evolved DB values fill them
    // on the replay-source path); absent = the static literals this replay
    // always used, so default-config outcomes (incl. the golden) are
    // unchanged. The TVL floor stays the static 50k literal — the evolved
    // threshold set has no TVL member (candidate-gate TVL is cfg.minPoolTvlUsd).
    const { authThreshold, binUtilThreshold } = resolvePreFilterThresholds(cfg);
    // computeMetrics already ran the same checkVolumeAuthenticity(pool,
    // datapi-only fees) and stored its score; reuse it instead of re-scoring.
    const authScore = metrics.volumeAuthenticity;
    const preFilterPass = strategy.passesPreFilter(
      tick.pool,
      authScore,
      metrics.binUtilization,
      cfg.minPoolTvlUsd ?? 50_000,
      authThreshold,
      binUtilThreshold,
      // Mirror the live call: unknown metrics skip their gate instead of
      // auto-failing on a fabricated 0 (hasMeasuredVolume(metrics)).
      hasMeasuredVolume(metrics),
      binUtilKnown,
      undefined,
      metrics.binUtilizationActive,
      metrics.binUtilizationTotal,
    );
    if (preFilterPass) return null;
    return tagPreFilterRejection(
      tick.pool.tvlUsd,
      hasMeasuredVolume(metrics),
      authScore,
      authThreshold,
    );
  }

  // Helper: compute position's share of pool fees for this tick.
  // fees24hUsd is a 24h aggregate; scale it by the actual elapsed time since
  // the preceding snapshot, then apply the position share of pool TVL.
  // oxlint-disable-next-line complexity -- fee base/share/dilution/haircut composition.
  function feesForTick(tickIndex: number): number {
    const tick = ticks[tickIndex]!;
    const tvl = tick.pool.tvlUsd;
    if (tvl <= 0) return 0;
    // Honest accrual (default): only datapi-measured fees book as PnL —
    // modeled/heuristic fees are the binStep fiction the live gates exclude.
    if (tick.pool.statsSource !== "datapi" && cfg.accrueUnmeasuredFees !== true) return 0;
    const elapsedMs =
      tickIndex > 0 ? ticks[tickIndex]!.pool.timestamp - ticks[tickIndex - 1]!.pool.timestamp : 0;
    // P2 first-tick fix: zero elapsed time (tick 0 / duplicate timestamp)
    // must accrue zero — never a free scan-interval fee credit.
    if (!(Number.isFinite(elapsedMs) && elapsedMs > 0)) return 0;
    // Live paper cap (resolvePaperAccrualWindowMs): gaps capped at 2× scan
    // interval — a recording gap must not credit hours of fees live paper
    // never books (BR9 review).
    const intervalMs = Math.min(elapsedMs, 2 * tickIntervalMs);
    const ticksPerYearForInterval = (365 * 24 * 60 * 60 * 1000) / intervalMs;
    // Current position value (mark-to-market), distribution-aware share.
    const markedValue = hasPosition ? markPositionValue(tick) : 0;
    const size =
      markedValue > 0 ? markedValue : positionSizeUsd > 0 ? positionSizeUsd : portfolioValue;
    // A SOL bid's fee concentration follows its actual depth-band width, not
    // the unrelated symmetric sweep half-width.
    const feeHalfWidth = positionSingleSidedY
      ? Math.max(1, Math.round((currentUpperBinId - currentLowerBinId + 1) / 2))
      : effectiveHalfWidth;
    // #324 parity: same resolution chain as live accrual. Ticks carry no
    // token decimals/prices, so valuedBins stays null (stable-capped tier
    // when the tick has fee windows, legacy otherwise).
    const { share: positionShare, baseFeesUsd } = resolveReplayFeeShare({
      cfg,
      sizeUsd: size,
      tvlUsd: tvl,
      fees24hUsd: tick.pool.fees24hUsd,
      effectiveHalfWidth: feeHalfWidth,
      binStep: tick.pool.binStep,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      activeBinId: tick.pool.activeBinId,
      stableDailyFeesUsd: stableDailyFeesUsd(tick.pool.feeYieldWindows, tvl),
      valuedBins: null,
      entryDistribution: positionEntryDistribution,
    });
    // Concentration-aware dilution: a position spread over `feeHalfWidth`
    // bins captures ~(refWidth ÷ feeHalfWidth) of the fee income the
    // width-independent model assigns, because the same capital is thinned
    // across more bins and only bins near the active market earn fees. Only
    // applies when the caller opts in with a (narrow) reference width.
    const dilution =
      cfg.feeShareDilutionRefWidth && cfg.feeShareDilutionRefWidth > 0 && feeHalfWidth > 0
        ? Math.min(1, cfg.feeShareDilutionRefWidth / feeHalfWidth)
        : 1;
    return (
      (baseFeesUsd / ticksPerYearForInterval) *
      365 *
      positionShare *
      dilution *
      feeHaircutScale(cfg)
    );
  }

  // In-range fee accrual for the tick: portfolio + held-position fees.
  function accrueFees(tickIndex: number, inRange: boolean): number {
    const feesThisTick = hasPosition && inRange ? feesForTick(tickIndex) : 0;
    totalFees += feesThisTick;
    portfolioValue += feesThisTick;
    if (hasPosition) positionFeesUsd += feesThisTick;
    return feesThisTick;
  }

  // Mark the open position to the current DLMM value (correct range-aware IL,
  // includes token depreciation — NOT a flat floor). Falls back to full size
  // when the anchor is unknown.
  function markPositionValue(tick: HistoryTick): number {
    return clmmPositionValue({
      sizeUsd: positionSizeUsd,
      anchorPrice: referencePrice,
      anchorBinId: referenceBinId,
      currentPrice: tick.pool.currentPrice,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      binStep: tick.pool.binStep,
      ...positionEntryLegsUsd(),
    }).lpValueUsd;
  }

  /**
   * Ratchet the equity peak on PRE-accrual equity (live refreshPositionValue
   * order: the peak update runs before paper fee accrual). Replay banks fees
   * without redepositing, so legs stay null and recompounded nets to 0 —
   * exactly the live-paper equity stock.
   */
  /** Post-accrual view: same mark/peak, cumulative fees including this tick. */
  function withAccruedFees(position: ReturnType<typeof buildReplayPosition>) {
    if (position === undefined) return undefined;
    return { ...position, cumulativeFeesClaimedUsd: positionFeesUsd };
  }

  function ratchetPeakPreAccrual(position: ReturnType<typeof buildReplayPosition>) {
    if (!hasPosition || position === undefined) return;
    positionPeakUsd = trackPositionPeak(
      positionPeakUsd,
      trailingEquityUsd({
        currentValueUsd: position.currentValueUsd,
        cumulativeFeesClaimedUsd: position.cumulativeFeesClaimedUsd ?? 0,
        cumulativeRewardsClaimedUsd: 0,
        depositedUsd: positionSizeUsd,
        entryAmountXUsd: null,
        entryAmountYUsd: null,
      }),
    );
  }

  // Build the replay kernel's view of the open position: range-aware CLMM
  // valuation (LP value + the HODL benchmark buried in the same model) so the
  // IL-dominance fast EXIT can mark real IL. Undefined when no position.
  function buildReplayPosition(tick: HistoryTick, inRange: boolean): ReplayPosition | undefined {
    if (!hasPosition) return undefined;
    const val = clmmPositionValue({
      sizeUsd: positionSizeUsd,
      anchorPrice: referencePrice,
      anchorBinId: referenceBinId,
      currentPrice: tick.pool.currentPrice,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      binStep: tick.pool.binStep,
      ...positionEntryLegsUsd(),
    });
    return {
      poolAddress: tick.pool.address,
      positionPubKey: `replay-${tick.pool.address}`,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      depositedUsd: positionSizeUsd,
      currentValueUsd: val.lpValueUsd,
      highestValueUsd: positionPeakUsd,
      // IL-dominance inputs (the live engine's W15 seam): the position is
      // OOR once the active bin leaves the range, HODL comes from the same
      // CLMM model, and fees accrued reflect what fees would dominate.
      outOfRange: !inRange,
      hodlValueUsd: val.hodlValueUsd,
      cumulativeFeesClaimedUsd: positionFeesUsd,
      entryAmountXUsd: positionSingleSidedY ? 0 : null,
      entryAmountYUsd: positionSingleSidedY ? positionSizeUsd : null,
      entryActiveBinId: positionEntryActiveBinId,
      solBidFilled: hotSolBidFilled,
      positionMode,
    };
  }

  // Feed one tick through the shared decision/risk kernel.
  /**
   * AX-P hot-window ENTER (driver-side, live lane ownership): when flat and
   * the lane qualifies + budgets allow, open at the lane's fixed size and
   * return the post-entry portfolio value; null = lane does not enter this
   * tick (normal path proceeds). Budgets mirror live resolveHotEnter: halt
   * and trip-budget block; already-holding / non-hot-held / open-cap are
   * structurally satisfied while flat in the single-position driver
   * (maxOpen ≥ 1 assumed — a 0 cap blocks). Trigger A only: measured datapi
   * 1h ratio from the tick's captured windows (live datapiStats analogue);
   * flash spike trigger B is NOT mirrored (see BacktestConfig docs).
   */
  /** Hot ENTER budgets (live resolveHotEnter): halt + trip budget + open cap. */
  function hotEnterBudgetsAllow(tick: HistoryTick): boolean {
    if (hotCfg === null || hotCfg.maxOpen <= 0) return false;
    if (isHotHalted(tick.pool.timestamp)) return false;
    const dayKey = hotWindowDayKey(tick.pool.timestamp);
    return (hotTripsByDay.get(dayKey) ?? 0) < hotCfg.maxTripsPerDay;
  }

  type HotWindowEnterResult =
    | { readonly kind: "entered"; readonly portfolioValueUsd: number }
    | { readonly kind: "min-ticket" }
    | { readonly kind: "rejected"; readonly tag: string };

  interface HotWindowEntryRange {
    readonly lowerBinId: number;
    readonly upperBinId: number;
    readonly solBid: boolean;
  }

  /**
   * Entry band for a hot-window ENTER. With the opt-in single-sided SOL bid
   * lane on, the band comes from the hot-window `StrategyLane.sizeAndRange`
   * dispatch (the same pure geometry live uses); null means the lane refused
   * the plan (non-SOL quote or infeasible width) and the ENTER is skipped.
   * With the knob off the driver's symmetric range is unchanged.
   */
  function resolveHotWindowEntryRange(
    tick: HistoryTick,
    metrics: ReturnType<typeof strategy.computeMetrics>,
  ): HotWindowEntryRange | null {
    if (!hotSolBidCfg.enabled) {
      return {
        lowerBinId: tick.pool.activeBinId - effectiveHalfWidth,
        upperBinId: tick.pool.activeBinId + effectiveHalfWidth,
        solBid: false,
      };
    }
    const pool = buildQuantizedPoolFacts({
      poolAddress: tick.pool.address,
      pool: tick.pool,
      metrics,
      activeBinId: tick.pool.activeBinId,
    });
    const policy = buildQuantizedDecisionPolicy({
      lane: "hot-window",
      hotWindow: {
        config: hotCfg!,
        halted: isHotHalted(tick.pool.timestamp),
        solBid: hotSolBidCfg,
      },
    });
    const context = buildQuantizedPoolContext({ pool, policy });
    const range = matchStrategyLane(context).sizeAndRange(context);
    if (range.lowerBinId === null || range.upperBinId === null) return null;
    return { lowerBinId: range.lowerBinId, upperBinId: range.upperBinId, solBid: true };
  }

  function tryHotWindowEnter(
    tick: HistoryTick,
    portfolioValueUsd: number,
    metrics: ReturnType<typeof strategy.computeMetrics>,
  ): HotWindowEnterResult | null {
    if (hotCfg === null || hasPosition || !hotEnterBudgetsAllow(tick)) return null;
    const ratio =
      tick.pool.statsSource === "datapi" ? (tick.pool.feeYieldWindows?.["1h"] ?? null) : null;
    const verdict = evaluateHotWindowEnter({
      config: hotCfg,
      feeTvlRatio1h: ratio,
      tvlUsd: tick.pool.tvlUsd,
    });
    if (!verdict.qualify) return null;
    const range = resolveHotWindowEntryRange(tick, metrics);
    if (range === null) return { kind: "rejected", tag: "[hot-window-sol-bid]" };
    const openedValue = openHotPosition(
      tick,
      verdict.sizeUsd,
      hotWindowDayKey(tick.pool.timestamp),
      portfolioValueUsd,
      range,
    );
    if (openedValue === null) {
      recordRejection("[min-ticket]");
      return { kind: "min-ticket" };
    }
    return { kind: "entered", portfolioValueUsd: openedValue };
  }

  /** Open a hot-window position: ENTER settlement mirroring the kernel path. */
  function openHotPosition(
    tick: HistoryTick,
    sizeUsd: number,
    dayKey: string,
    portfolioValueUsd: number,
    range: HotWindowEntryRange,
  ): number | null {
    const minTicketUsd = dynamicMinEntrySizeUsd({
      equityUsd: portfolioValueUsd,
      minEntrySizeUsd: cfg.minEntrySizeUsd,
      minEntrySizePct: cfg.minEntrySizePct,
    });
    if (isBelowMinTicket(sizeUsd, minTicketUsd)) return null;
    hasPosition = true;
    positionMode = "hot-window";
    positionSingleSidedY = range.solBid;
    positionSingleSidedX = false;
    positionEntryDistribution = "spot";
    lastRangeChangeAtMs = tick.pool.timestamp;
    outOfRangeSinceMs = null;
    launchPeakFees1hUsd = null;
    positionEntryActiveBinId = tick.pool.activeBinId;
    hotSolBidFilled = false;
    positionTpTargetPrice = null;
    positionSizeUsd = sizeUsd;
    positionPeakUsd = sizeUsd;
    trailingBreachCount = 0;
    currentLowerBinId = range.lowerBinId;
    currentUpperBinId = range.upperBinId;
    const totalCashOutUsd = bookEntryAccounting(tick, sizeUsd, range.solBid);
    entryAprPct = captureEntryAprPct(tick);
    admitted++;
    enterAttempts++;
    hotTripsByDay.set(dayKey, (hotTripsByDay.get(dayKey) ?? 0) + 1);
    referencePrice = tick.pool.currentPrice;
    referenceBinId = tick.pool.activeBinId;
    return portfolioValueUsd - totalCashOutUsd;
  }

  /** Persist a below-market SOL bid fill once evidence (in-band/deep tick or fees) exists. */
  function updateHotSolBidFill(tick: HistoryTick): void {
    if (!hasPosition || !positionSingleSidedY || hotSolBidFilled) return;
    if (positionFeesUsd > 0) {
      hotSolBidFilled = true;
      return;
    }
    const active = tick.pool.activeBinId;
    const lower =
      hotSolBidCfg.exitOnBelowRange === false ? Number.MIN_SAFE_INTEGER : currentLowerBinId;
    if (active >= lower && active <= currentUpperBinId) hotSolBidFilled = true;
  }

  // ── Paper SOL deep-bid research lane (`SOL_BID_RESEARCH_ENABLED`) ──────────
  /**
   * Resolve the deep flat SOL bid band the live research lane opens (live
   * `resolveSolBidBand` with the Blood `sol-bid` width verdict; replay's
   * width check is the kernel's fallback predicate over the same candidate).
   */
  function resolveResearchBand(tick: HistoryTick) {
    const depthPct = cfg.solBidResearchDepthPct ?? SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT;
    const maxWidthBins = Math.max(3, Math.floor(cfg.maxRebalanceRangeBins ?? 200) + 1);
    const input = { binStep: tick.pool.binStep, depthPct, maxWidthBins };
    const candidate = solBidBandCandidate(input);
    return resolveSolBidBand(
      input,
      (required, cap) =>
        candidate !== null &&
        candidate.binCount === required &&
        candidate.maxWidthBins === cap &&
        required <= cap,
    );
  }

  type ResearchEnterResult =
    | { readonly kind: "entered"; readonly portfolioValueUsd: number }
    | { readonly kind: "rejected"; readonly tag: string };

  /**
   * Launch-lane research ENTER (driver-side, mirroring the live launch lane's
   * SOL deep-bid path). Live admits only pools on the launch radar / market
   * runner list; replay has no discovery state, so the replayed pool is
   * treated as launch-admitted when `launchExecutionEnabled` is on. The live
   * launch net-yield / token-risk / allocation overlays are not reproduced.
   */
  // oxlint-disable-next-line complexity -- quote/drift/band/sizing entry gate chain.
  function trySolBidResearchEnter(
    tick: HistoryTick,
    portfolioValueUsd: number,
    netDriftBins: number,
    driftKnown: boolean,
    known24hChange: number | null,
  ): ResearchEnterResult | null {
    if (!researchActive || hasPosition || cfg.launchExecutionEnabled !== true) return null;
    if (tick.pool.tokenY !== SOL_MINT) {
      recordRejection("[sol-bid-research]");
      return { kind: "rejected", tag: "[sol-bid-research]" };
    }
    const driftFloor = cfg.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS;
    const hasNonMajorLeg = !(
      isMajorLeg(tick.pool.tokenX, tick.pool.tokenXSymbol) &&
      isMajorLeg(tick.pool.tokenY, tick.pool.tokenYSymbol)
    );
    const knownKnife = isKnownFallingKnife({
      driftKnown,
      changePct: known24hChange,
      hasNonMajorLeg,
    });
    if (netDriftBins < driftFloor || knownKnife) {
      recordRejection("[launch-drift-gate]");
      return { kind: "rejected", tag: "[launch-drift-gate]" };
    }
    const band = resolveResearchBand(tick);
    if (!band.feasible) {
      recordRejection("[sol-bid-range]");
      return { kind: "rejected", tag: "[sol-bid-range]" };
    }
    const rawSizeUsd = launchEntrySizeUsd({
      walletUsd: portfolioValueUsd,
      poolTvlUsd: tick.pool.tvlUsd,
      maxSizeUsd: cfg.launchPositionMaxSizeUsd ?? 100,
      walletFraction: cfg.entrySizeWalletFraction,
      tvlFraction: cfg.entrySizeTvlFraction,
    });
    const ceilingPct = cfg.maxEntrySizePct ?? 0;
    const sizeUsd =
      ceilingPct > 0 ? Math.min(rawSizeUsd, portfolioValueUsd * ceilingPct) : rawSizeUsd;
    const minTicketUsd = dynamicMinEntrySizeUsd({
      equityUsd: portfolioValueUsd,
      minEntrySizeUsd: cfg.minEntrySizeUsd,
      minEntrySizePct: cfg.minEntrySizePct,
    });
    if (isBelowMinTicket(sizeUsd, minTicketUsd)) {
      recordRejection("[min-ticket]");
      return { kind: "rejected", tag: "[min-ticket]" };
    }
    const openedValue = openResearchPosition(tick, sizeUsd, portfolioValueUsd, band);
    return { kind: "entered", portfolioValueUsd: openedValue };
  }

  /** Open the paper SOL deep-bid: launch-mode single-sided Y band below market. */
  function openResearchPosition(
    tick: HistoryTick,
    sizeUsd: number,
    portfolioValueUsd: number,
    band: { readonly binCount: number; readonly halfWidthBins: number },
  ): number {
    hasPosition = true;
    positionMode = "launch";
    positionSingleSidedY = true;
    positionSingleSidedX = false;
    positionEntryDistribution = "spot";
    lastRangeChangeAtMs = tick.pool.timestamp;
    solBidFilled = false;
    solBidAnchorBinId = tick.pool.activeBinId;
    solBidBandHalfWidthBins = band.halfWidthBins;
    launchPeakFees1hUsd = null;
    outOfRangeSinceMs = null;
    positionEntryActiveBinId = tick.pool.activeBinId;
    hotSolBidFilled = false;
    positionTpTargetPrice = null;
    positionSizeUsd = sizeUsd;
    positionPeakUsd = sizeUsd;
    trailingBreachCount = 0;
    currentLowerBinId = tick.pool.activeBinId - band.binCount;
    currentUpperBinId = tick.pool.activeBinId - 1;
    const totalCashOutUsd = bookEntryAccounting(tick, sizeUsd, true);
    entryAprPct = captureEntryAprPct(tick);
    admitted++;
    enterAttempts++;
    referencePrice = tick.pool.currentPrice;
    referenceBinId = tick.pool.activeBinId;
    return portfolioValueUsd - totalCashOutUsd;
  }

  /** Below-spot BidAsk fill evidence: an in-range tick while holding the bid. */
  function updateNormalBidAskFill(inRange: boolean): void {
    if (hasPosition && inRange && positionMode === "normal-bidask") normalBidaskEverInRange = true;
  }

  /** Sticky paper fill marker: fees booked or the active bin reached the band. */
  function updateSolBidFill(tick: HistoryTick): void {
    if (!researchActive || !hasPosition || positionMode !== "launch") return;
    if (!positionSingleSidedY || solBidFilled) return;
    if (positionFeesUsd > 0 || tick.pool.activeBinId <= currentUpperBinId) solBidFilled = true;
  }

  /** Rebalance/reshape overhead (tx + priority, no swap leg). */
  function rebalanceOverheadUsd(notionalUsd: number): CostSplit {
    if (entryCostIsLegacy(cfg)) return splitLegacyCost(cfg, notionalUsd, cfg.entryCostBps, true);
    const model = modelEntryOverhead({
      positionSizeUsd: notionalUsd,
      swapCostPct: 0,
      txCostUsd: cfg.paperTxCostUsd ?? DEFAULT_PAPER_TX_COST_USD,
      priorityFeeUsd: cfg.paperPriorityFeeUsd ?? DEFAULT_PAPER_PRIORITY_FEE_USD,
      rentLockLamports: 0,
      solPriceUsd: cfg.solPriceUsd ?? DEFAULT_SOL_PRICE_USD,
    });
    return {
      total: model.nonRefundableUsd,
      slippage: model.swapCostUsd,
      gasAndRent: model.txGasUsd + model.priorityFeeUsd,
    };
  }

  /**
   * Research lane chase-up reprice clock: an UNFILLED below-market bid whose
   * price rose `runnerChaseUpEveryBins` above its anchor is re-anchored up as
   * the same deep band at the current active bin (`planRunnerChaseUp`). A
   * filled bid never chases (the fill marker blocks it). Returns the updated
   * portfolio value, or null when no chase applies.
   */
  function maybeChaseResearchBid(
    tick: HistoryTick,
    tickIndex: number,
    portfolioValueUsd: number,
  ): number | null {
    if (!researchActive || !hasPosition || positionMode !== "launch") return null;
    if (!positionSingleSidedY || cfg.runnerChaseUpEnabled !== true || solBidFilled) return null;
    const halfWidthBins = solBidBandHalfWidthBins;
    const planned = planRunnerChaseUp({
      anchorBinId: solBidAnchorBinId,
      activeBinId: tick.pool.activeBinId,
      everyBins: cfg.runnerChaseUpEveryBins ?? 1,
      dipOffsetBins: -(halfWidthBins + 1),
      halfWidthBins,
    });
    if (planned === null) return null;
    const costSplit = rebalanceOverheadUsd(positionSizeUsd);
    const delta = -costSplit.total;
    totalSlippageAndShortfallUsd += costSplit.slippage;
    totalGasAndRentUsd += costSplit.gasAndRent;
    positionRebalanceCostsUsd += costSplit.total;
    positionSizeUsd = Math.max(0, positionSizeUsd + delta);
    positionPeakUsd = Math.max(positionSizeUsd, positionPeakUsd + delta);
    currentLowerBinId = planned.newLowerBinId;
    currentUpperBinId = planned.newUpperBinId;
    referencePrice = tick.pool.currentPrice;
    referenceBinId = tick.pool.activeBinId;
    positionEntryActiveBinId = tick.pool.activeBinId;
    solBidAnchorBinId = tick.pool.activeBinId;
    lastRangeChangeAtMs = tick.pool.timestamp;
    lastRebalanceTick = tickIndex;
    rebalances++;
    return portfolioValueUsd + delta;
  }

  /** Live `bidaskFlipHalfWidth` over the replay config slice. */
  function replayBidaskFlipHalfWidth(): number {
    const maxHalf = Math.max(1, Math.floor((cfg.maxRebalanceRangeBins ?? 200) / 2));
    const configuredHalf = cfg.bidaskFlipHalfWidthBins ?? 0;
    if (configuredHalf > 0) return Math.min(Math.floor(configuredHalf), maxHalf);
    return Math.min(Math.floor(effectiveHalfWidth), maxHalf);
  }

  /**
   * Bid-ask flip-up REBALANCE (`BIDASK_FLIP_ENABLED`): an OOR-below
   * `entryDistribution="bidask"` normal-lane position has its token bag
   * re-listed as an ask ladder wholly above the active bin. Live facts not
   * carried by replay: bonus-stage ownership is false (the bonus lane is not
   * modeled), the paper-row guard is satisfied (replay has no live pubkey).
   */
  // oxlint-disable-next-line complexity -- flip facts assembly across guards.
  function maybeApplyBidaskFlip(
    tick: HistoryTick,
    tickIndex: number,
    known24hChange: number | null,
    portfolioValueUsd: number,
  ): number | null {
    const flipMode = positionMode === "normal" || positionMode === "normal-bidask";
    if (cfg.bidaskFlipEnabled !== true || !hasPosition || !flipMode) return null;
    const decision = evaluateBidaskFlip({
      enabled: true,
      entryDistribution: positionEntryDistribution,
      positionMode,
      launchRunner: null,
      paperTrading: true,
      positionPubKey: null,
      staleRead: false,
      activeBinId: tick.pool.activeBinId,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      timeSinceRebalanceMs: lastRangeChangeAtMs > 0 ? tick.pool.timestamp - lastRangeChangeAtMs : 0,
      cooldownMs: cfg.bidaskFlipCooldownMs ?? 1_800_000,
      feeDensityPerDay: resolveFeeDensityPerDay(
        tick.pool.statsSource,
        tick.pool.tvlUsd,
        tick.pool.fees24hUsd,
      ),
      minFeeDensityPerDay: cfg.bidaskFlipMinFeeDensity ?? 0,
      known24hPriceChangePct: known24hChange,
      maxDrawdown24hPct: cfg.bidaskFlipMaxDrawdown24hPct ?? 0.25,
      bonusStageActive: false,
      halfWidthBins: replayBidaskFlipHalfWidth(),
      gapBins: cfg.bidaskFlipGapBins ?? 1,
    });
    if (!decision.flip || decision.range === null) return null;
    const val = clmmPositionValue({
      sizeUsd: positionSizeUsd,
      anchorPrice: referencePrice,
      anchorBinId: referenceBinId,
      currentPrice: tick.pool.currentPrice,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      binStep: tick.pool.binStep,
      ...positionEntryLegsUsd(),
    });
    const ilUsd = Math.max(0, val.hodlValueUsd - val.lpValueUsd);
    const costSplit = rebalanceOverheadUsd(val.lpValueUsd);
    const rebase = rebaseAfterEconomicRebalance({
      positionSizeUsd,
      lpValueUsd: val.lpValueUsd,
      costUsd: costSplit.total,
    });
    rebalances++;
    totalIl += ilUsd;
    totalSlippageAndShortfallUsd += costSplit.slippage;
    totalGasAndRentUsd += costSplit.gasAndRent;
    positionRebalanceCostsUsd += costSplit.total + Math.max(0, -rebase.markDeltaUsd);
    positionPeakUsd = Math.max(rebase.newPositionSizeUsd, positionPeakUsd + rebase.equityDeltaUsd);
    positionSizeUsd = rebase.newPositionSizeUsd;
    currentLowerBinId = decision.range.newLowerBinId;
    currentUpperBinId = decision.range.newUpperBinId;
    referencePrice = tick.pool.currentPrice;
    referenceBinId = tick.pool.activeBinId;
    positionEntryActiveBinId = tick.pool.activeBinId;
    // The withdrawn token bag is re-listed as a single-sided X ask ladder.
    positionSingleSidedX = true;
    positionSingleSidedY = false;
    lastRangeChangeAtMs = tick.pool.timestamp;
    lastRebalanceTick = tickIndex;
    return portfolioValueUsd + rebase.equityDeltaUsd;
  }

  /** Launch-lifecycle EXIT override (timebox > volume-decay > drawdown >
   *  fee-IL > stale-no-fee) via the `launch-exit` Blood kernel. The research
   *  lane's unfilled bid only chases upward — lifecycle exits arm on fill. */
  // oxlint-disable-next-line complexity -- launch lifecycle input assembly + reason projection.
  async function launchLifecycleExitReason(
    tick: HistoryTick,
    metrics: ReturnType<typeof strategy.computeMetrics>,
    replayPosition: ReturnType<typeof buildReplayPosition>,
  ): Promise<string | null> {
    if (!hasPosition || positionMode !== "launch") return null;
    if (researchActive && !solBidFilled) return null;
    const currentFees1hUsd = measureCurrentLaunchFees1h(
      tick.pool.statsSource,
      tick.pool.feeYieldWindows?.["1h"] ?? null,
      tick.pool.tvlUsd,
    );
    if (
      currentFees1hUsd !== null &&
      (launchPeakFees1hUsd === null || currentFees1hUsd > launchPeakFees1hUsd)
    ) {
      launchPeakFees1hUsd = currentFees1hUsd;
    }
    const currentValueUsd = replayPosition?.currentValueUsd ?? positionSizeUsd;
    const entryX = positionSingleSidedY ? 0 : positionSingleSidedX ? positionSizeUsd : null;
    const entryY = positionSingleSidedY ? positionSizeUsd : positionSingleSidedX ? 0 : null;
    const equityUsd = trailingEquityUsd({
      currentValueUsd,
      cumulativeFeesClaimedUsd: positionFeesUsd,
      cumulativeRewardsClaimedUsd: 0,
      depositedUsd: positionSizeUsd,
      entryAmountXUsd: entryX,
      entryAmountYUsd: entryY,
    });
    const tpPct = cfg.launchTakeProfitPct ?? 0;
    if (
      launchEquityTakeProfitTriggered({
        currentValueUsd,
        cumulativeFeesClaimedUsd: positionFeesUsd,
        cumulativeRewardsClaimedUsd: 0,
        depositedUsd: positionSizeUsd,
        thresholdPct: tpPct,
        denomination: "usd",
      })
    ) {
      return `[launch-tp] Equity PnL reached +${(tpPct * 100).toFixed(1)}% target (usd) — take profit`;
    }
    const feesMeasuredFresh = tick.pool.statsSource === "datapi" && feesMeasuredOf(metrics);
    const drawdownPct = resolveLaunchDrawdownPct(
      true,
      cfg.launchRunnerDrawdownPct,
      cfg.launchExitDrawdownPct,
    );
    const verdict = await kernelSession.run((resolver) => {
      const kernels = bloodReplayKernels(resolver);
      const feeIlExitFires =
        metrics.feeIlModel === null || metrics.feeIlModel === undefined
          ? false
          : kernels.feeIlExitFires(metrics.feeIlModel, {
              feesMeasured: feesMeasuredFresh,
              mature: true,
              binUtilizationKnown: metrics.binUtilizationKnown,
            });
      return kernels.launchExit({
        createdAtMs: entryTimestamp,
        nowMs: tick.pool.timestamp,
        timeboxHours: cfg.launchTimeboxHours ?? 6,
        volumeDecayExitPct: cfg.launchVolumeDecayExitPct ?? 0.1,
        drawdownPct,
        currentFees1hUsd,
        peakFees1hUsd: launchPeakFees1hUsd,
        currentValueUsd: equityUsd,
        peakValueUsd: Math.max(positionPeakUsd, positionSizeUsd),
        feeIlExitFires,
        staleExitMinutes: cfg.launchStaleExitMinutes ?? 20,
        outOfRangeSinceMs,
        feesMeasuredFresh,
      });
    });
    if (!verdict.exit || verdict.reason === null) return null;
    if (verdict.reason === "timebox") {
      return `[launch-timebox] Launch position held ${((tick.pool.timestamp - entryTimestamp) / 3_600_000).toFixed(1)}h >= ${cfg.launchTimeboxHours ?? 6}h timebox`;
    }
    if (verdict.reason === "volume-decay") {
      return `[launch-volume-decay] 1h fees $${(currentFees1hUsd ?? 0).toFixed(2)} below ${((cfg.launchVolumeDecayExitPct ?? 0.1) * 100).toFixed(0)}% of peak $${(launchPeakFees1hUsd ?? 0).toFixed(2)}`;
    }
    if (verdict.reason === "drawdown") {
      return `[launch-drawdown] value $${equityUsd.toFixed(2)} <= ${(1 - drawdownPct) * 100}% of peak $${Math.max(positionPeakUsd, positionSizeUsd).toFixed(2)}`;
    }
    if (verdict.reason === "fee-il") {
      return `[launch-fee-il] fee/IL ${metrics.feeIlRatio.toFixed(2)} < 0.5`;
    }
    return `[launch-stale-no-fee] out of range with measured 1h fees $${(currentFees1hUsd ?? 0).toFixed(2)} <= $0.01`;
  }

  /**
   * Resting-bid lifecycle EXIT override for the opt-in below-spot BidAsk lane
   * (live `normalBidAskAboveRangeExitReason`): an UNFILLED bid left above its
   * band exits on runaway (`NORMAL_BIDASK_RUNAWAY_PCT`) or timebox
   * (`NORMAL_BIDASK_MAX_HOLD_HOURS`). The single-sided above-range profit lock
   * is off in replay, so a filled bid keeps the existing exit chain.
   */
  async function normalBidAskLifecycleExitReason(tick: HistoryTick): Promise<string | null> {
    if (!hasPosition || positionMode !== "normal-bidask") return null;
    return normalBidAskAboveRangeExitReason({
      config: {
        normalBidaskRunawayPct: cfg.normalBidaskRunawayPct ?? 0,
        normalBidaskMaxHoldHours: cfg.normalBidaskMaxHoldHours ?? 0,
        singleSidedOorAboveExitEnabled: false,
        oorGracePeriodMs: undefined,
      },
      pos: {
        positionMode,
        upperBinId: currentUpperBinId,
        timestamp: entryTimestamp,
        outOfRangeSince: outOfRangeSinceMs,
        entryAmountXUsd: 0,
        entryAmountYUsd: positionSizeUsd,
        cumulativeFeesClaimedUsd: positionFeesUsd,
        cumulativeRewardsClaimedUsd: 0,
      },
      activeBinId: tick.pool.activeBinId,
      binStep: tick.pool.binStep,
      nowMs: tick.pool.timestamp,
      everInRange: normalBidaskEverInRange,
    });
  }

  /**
   * Projected net PnL of the open position at this tick's mark, the input the
   * live `[tp-target]` profit gate reads (`projectPositionNetPnlUsd`): mark +
   * banked fees − deployed size − prior entry/rebalance debits − modeled
   * close cost. Mirrors the replay TA-projection arithmetic.
   */
  function projectedNetPnlUsd(
    tick: HistoryTick,
    replayPosition: ReturnType<typeof buildReplayPosition>,
  ): number {
    if (replayPosition === undefined) return Number.NaN;
    const closeCost = resolveCloseCostUsd(cfg, {
      positionSizeUsd,
      exitNotionalUsd: replayPosition.currentValueUsd,
      grossFeesUsd: positionFeesUsd,
      tickTimestampMs: tick.pool.timestamp,
      entryTimestampMs: entryTimestamp,
      pool: tick.pool,
    });
    return (
      replayPosition.currentValueUsd +
      positionFeesUsd -
      positionSizeUsd -
      (positionEntryCostUsd + positionRebalanceCostsUsd) -
      closeCost
    );
  }

  /**
   * Live `evaluateTpTargetExit`: a normal-lane position carrying the armed TP
   * rung exits at confidence 1 when the tick price reaches the rung AND the
   * projected net PnL clears `TAKE_PROFIT_MIN_NET_USD` (0 disables the floor).
   */
  function tpTargetExitReason(
    tick: HistoryTick,
    replayPosition: ReturnType<typeof buildReplayPosition>,
  ): string | null {
    const tpMode = positionMode === "normal" || positionMode === "normal-bidask";
    if (positionTpTargetPrice === null || !tpMode) return null;
    const price = tick.pool.currentPrice;
    if (!(price >= positionTpTargetPrice)) return null;
    const baseReason = `[tp-target] Price ${price.toFixed(6)} reached target ${positionTpTargetPrice.toFixed(6)} — take profit`;
    const minNetUsd = cfg.takeProfitMinNetUsd ?? 0.05;
    if (!(Number.isFinite(minNetUsd) && minNetUsd > 0)) return baseReason;
    const netUsd = projectedNetPnlUsd(tick, replayPosition);
    if (!(Number.isFinite(netUsd) && netUsd >= minNetUsd)) return null;
    return `${baseReason} (projected net $${netUsd.toFixed(2)})`;
  }

  /** Driver-side EXIT override carrying a lifecycle exit reason. */
  function withLifecycleExit(
    replay: Awaited<ReturnType<typeof runReplayKernel>>,
    reasoning: string | null,
  ): Awaited<ReturnType<typeof runReplayKernel>> {
    if (reasoning === null) return replay;
    return {
      ...replay,
      riskApproved: true,
      decision: { ...replay.decision, action: "EXIT", confidence: 1, reasoning },
    };
  }

  /** Single-rung TP target armed at a normal-lane ENTER (null when disabled). */
  function armedTpTargetPrice(tick: HistoryTick): number | null {
    const tpLadder = resolveNormalEnterTpLadder(
      tick.pool.currentPrice,
      cfg.takeProfitEnabled,
      cfg.takeProfitPct,
      cfg.trailingStopPct,
    );
    return tpLadder?.ladder.rungs[0]?.targetPrice ?? null;
  }

  /**
   * Live `maybeArmTpRearm`: a verified winning `[tp-target]` close skips the
   * pool cooldown and stamps the re-arm window (driver memory = the persisted
   * `tp_rearm:<pool>` metadata). Returns true when the re-arm armed.
   */
  function maybeArmTpRearm(reasoning: string, realizedPnlUsd: number, atMs: number): boolean {
    if (cfg.tpRearmEnabled !== true) return false;
    if (exitReasonTag(reasoning) !== "tp-target") return false;
    const winReentryMinNetUsd = cfg.winReentryMinNetUsd ?? DEFAULT_WIN_REENTRY_MIN_NET_USD;
    if (!isTpRearmEligible(reasoning, realizedPnlUsd, winReentryMinNetUsd)) return false;
    tpRearmAtMs = atMs;
    return true;
  }

  /** Live `loadTpRearmPlan`: below-market dip offset for the next normal ENTER. */
  function resolveTpRearmPlanForTick(tick: HistoryTick) {
    if (cfg.tpRearmEnabled !== true) return null;
    return planTpRearm({
      rearmAtMs: tpRearmAtMs,
      nowMs: tick.pool.timestamp,
      windowMs: cfg.tpRearmWindowMs ?? 3_600_000,
      binStep: tick.pool.binStep,
      dipPct: cfg.tpRearmDipPct ?? 0.03,
      halfWidthBins: effectiveHalfWidth,
    });
  }

  // oxlint-disable-next-line complexity -- kernel input assembly across replay gates.
  async function runReplayKernel(
    tick: HistoryTick,
    metrics: ReturnType<typeof strategy.computeMetrics>,
    replayPosition: ReturnType<typeof buildReplayPosition>,
    portfolioValueUsd: number,
    netDriftBins: number,
    tickIndex: number,
  ) {
    const taInputs = buildTaInputs({
      cfg,
      ticks,
      tickIndex,
      hasPosition,
      entryTimestamp,
      positionSizeUsd,
      positionFeesUsd,
      replayPosition,
    });
    return await evaluateReplayPool(
      {
        poolAddress: tick.pool.address,
        activeBinId: tick.pool.activeBinId,
        metrics,
        position: replayPosition,
        openPositions: replayPosition ? [replayPosition] : [],
        portfolioValueUsd,
        recentPnlUsd: portfolioValueUsd - initialValue,
        trailingStopPct: cfg.trailingStopPct ?? 0.1,
        trailingStopConfirmCycles: cfg.trailingStopConfirmCycles ?? 2,
        maxPositionLossPct: cfg.maxPositionLossPct,
        trailingBreachCount,
        netDriftBins,
        momentumReferenceBins: cfg.momentumReferenceBins,
        momentumConfBoost: cfg.momentumConfBoost,
        minFeeIlRatio: cfg.minFeeIlRatio,
        weightedEntryScoreThreshold: cfg.weightedEntryScoreThreshold,
        maxNegativeDriftBins: cfg.maxNegativeDriftBins,
        minPoolTvlUsd: cfg.minPoolTvlUsd,
        // Cash = portfolio less the open position's deployed size (the driver
        // never debits size from portfolioValue — settlements move deltas —
        // so undeployed cash is derivable exactly).
        walletBalanceUsd: portfolioValueUsd - (hasPosition ? positionSizeUsd : 0),
        maxEntrySizeUsd: cfg.maxEntrySizeUsd,
        maxEntrySizePct: cfg.maxEntrySizePct,
        entrySizeFloorUsd: cfg.entrySizeFloorUsd,
        minEntrySizeUsd: cfg.minEntrySizeUsd,
        minEntrySizePct: cfg.minEntrySizePct,
        risk: {
          confidenceThreshold: cfg.confidenceThreshold ?? 0.65,
          // B4: real AppConfig risk/range params (CLI loads them) instead of
          // hardcoded divergent defaults; absent fields keep legacy fallbacks.
          maxRebalanceRangeBins: cfg.maxRebalanceRangeBins ?? effectiveHalfWidth * 2,
          stopLossPct: cfg.stopLossPct ?? 0.15,
          maxPerPoolAllocationPct: cfg.maxPerPoolAllocationPct ?? 0.4,
          maxPositionsPerPool: cfg.maxPositionsPerPool,
        },
        proposedSizeUsd: Math.min(portfolioValueUsd * 0.2, 2_000),
        ilProtectionEnabled: cfg.ilProtectionEnabled ?? true,
        ilDominanceExitFactor: cfg.ilDominanceExitFactor ?? 2,
        ilDominanceMinUsd: cfg.ilDominanceMinUsd ?? 5,
        taCloses: taInputs.taCloses,
        positionAgeMs: taInputs.positionAgeMs,
        taPolicy: taInputs.taPolicy,
        hotWindow:
          hotCfg === null
            ? undefined
            : { config: hotCfg, halted: isHotHalted(tick.pool.timestamp), solBid: hotSolBidCfg },
        // Lifetime debits the projection must carry: paid entry charge +
        // prior rebalance debits (settlement-aligned projection, BR8 review).
        taRebalanceCostsUsd: positionEntryCostUsd + positionRebalanceCostsUsd,
        taProjectionCloseCostUsd: taInputs.taProjectionCloseCostUsd,
        yieldEntryAprPct: entryAprPct,
        // Cost-aware economic maturity: the kernel runs the same composition
        // live does (break-even hold from one modeled round trip), so the
        // backtest no longer restates the formula per driver.
        closeCosts: {
          swapCostPct: cfg.taRoundTripSwapCostPct ?? 0.005,
          harvestCostUsd: cfg.taRoundTripHarvestCostUsd ?? 0.01,
          txCostUsd: cfg.taRoundTripTxCostUsd ?? 0.001,
        },
        minYieldExitAgeMs: cfg.minYieldExitAgeMs,
        volumeAuthThreshold: cfg.volumeAuthThreshold,
        entryVolumeAuthMin: cfg.entryVolumeAuthMin,
        yieldRegressionPct: cfg.yieldRegressionPct,
        holdBiasEnabled: cfg.holdBiasEnabled,
        feeDecayExitEnabled: cfg.feeDecayExitEnabled,
        feeDecayExitPct: cfg.feeDecayExitPct,
        feeDecayExitMinAgeMs: cfg.feeDecayExitMinAgeMs,
        feeDecayCurrentFees1hUsd: replayPosition === undefined ? null : feeDecayCurrentFees1hUsd,
        feeDecayPeakFees1hUsd: replayPosition === undefined ? null : feeDecayPeakFees1hUsd,
        // Expected-profit gates ENTER only; when a position is held the decision
        // is EXIT/HOLD and the field is never consulted (reject is discarded for
        // non-ENTER actions), so skip its empirical time-in-range/volatility work.
        expectedProfit:
          replayPosition === undefined
            ? buildExpectedProfitInputs({
                cfg,
                ticks,
                tick,
                tickIndex,
                effectiveHalfWidth,
              })
            : undefined,
      } satisfies ReplayEvaluationInput,
      kernelSession,
    );
  }

  /**
   * Post-decision drift handling gate (AX-P): live Phase1/Phase2 skip hot
   * positions — the driver's economic rebalance / drift-exit artifacts must
   * not manage a hot hold either. (After a hot EXIT settles, recordExit reset
   * the mode; the drift path then no-ops on hasPosition=false + exitedThisTick.)
   */
  function applyPostDecisionDrift(
    tick: HistoryTick,
    tickIndex: number,
    feesThisTick: number,
    known24hChange: number | null,
    portfolioValueUsd: number,
  ): number {
    if (isHotHeld()) return portfolioValueUsd;
    if (hasPosition && positionMode === "launch") {
      return maybeChaseResearchBid(tick, tickIndex, portfolioValueUsd) ?? portfolioValueUsd;
    }
    if (
      hasPosition &&
      shouldSkipGenericRebalanceForNormalBidAsk(
        {
          positionMode,
          upperBinId: currentUpperBinId,
          timestamp: entryTimestamp,
          outOfRangeSince: outOfRangeSinceMs,
        },
        tick.pool.activeBinId,
      )
    ) {
      // A resting bid above its band is never recentered onto spot.
      return portfolioValueUsd;
    }
    const flipped = maybeApplyBidaskFlip(tick, tickIndex, known24hChange, portfolioValueUsd);
    if (flipped !== null) return flipped;
    return applyRebalanceDriftOrReenter(tick, tickIndex, feesThisTick, portfolioValueUsd);
  }

  /**
   * Tick preamble (AX-P + pre-filter): a flat qualifying hot entry is booked
   * here and the normal path skipped this tick (live lane ownership — hot
   * ENTER suppresses the normal slot; held hot keeps the quality record
   * alive so pre-filter failure never suppresses hot exits). Returns true
   * when the tick is fully handled/skipped.
   */
  // oxlint-disable-next-line complexity -- lane entry dispatch + prefilter fallback.
  function skipTickForHotEnterOrPrefilter(
    tick: HistoryTick,
    metrics: ReturnType<typeof strategy.computeMetrics>,
    netDriftBins: number,
    driftKnown: boolean,
    known24hChange: number | null,
  ): boolean {
    if (researchActive) {
      const researchResult = trySolBidResearchEnter(
        tick,
        portfolioValue,
        netDriftBins,
        driftKnown,
        known24hChange,
      );
      if (researchResult !== null) {
        if (researchResult.kind === "entered") {
          portfolioValue = researchResult.portfolioValueUsd;
          previousTvl = tick.pool.tvlUsd;
          appendTickReturn(strategyReturns, prevPortfolioValue, portfolioValue);
          prevPortfolioValue = portfolioValue;
        } else {
          skipTick(tick);
        }
        return true;
      }
    }
    const hotResult = researchActive ? null : tryHotWindowEnter(tick, portfolioValue, metrics);
    if (hotResult !== null) {
      if (hotResult.kind === "entered") {
        portfolioValue = hotResult.portfolioValueUsd;
        previousTvl = tick.pool.tvlUsd;
        appendTickReturn(strategyReturns, prevPortfolioValue, portfolioValue);
        prevPortfolioValue = portfolioValue;
      } else {
        if (hotResult.kind === "rejected") recordRejection(hotResult.tag);
        skipTick(tick);
      }
      return true;
    }
    const rejectionTag = evaluateTickPreFilter(tick, metrics);
    const effectiveRejection = hasPosition && (isHotHeld() || researchActive) ? null : rejectionTag;
    return handlePrefilterRejection(tick, effectiveRejection);
  }

  for (let i = 0; i < ticks.length; i++) {
    const tick = ticks[i]!;
    while (
      driftWindowAnchorIdx < i &&
      ticks[driftWindowAnchorIdx]!.pool.timestamp < tick.pool.timestamp - DRIFT_WINDOW_MS
    ) {
      driftWindowAnchorIdx++;
    }
    // snapshotPriceDrift reads only element [0] (the window anchor), so
    // pass the anchor alone — O(1) per tick instead of O(window).
    const anchorTick = ticks[driftWindowAnchorIdx];
    const driftSnapshots = [
      { currentPrice: anchorTick!.pool.currentPrice, timestamp: anchorTick!.pool.timestamp },
    ];
    const previousTick = i > 0 ? ticks[i - 1]! : undefined;
    const { previousStatsComparable, feeRateBand } = await kernelSession.run((resolver) => {
      const kernels = bloodReplayKernels(resolver);
      return {
        previousStatsComparable: kernels.statsSourceComparable(
          { source: tick.pool.statsSource, provider: tick.pool.statsProvider },
          {
            source: tickStatsSource(previousTick),
            provider: previousTickStatsProvider(previousTick),
          },
        ),
        feeRateBand: kernels.volumeAuthFeeBandForPool(tick.pool),
      };
    });
    const metrics = strategy.computeMetrics(
      tick.pool,
      tick.binArray,
      previousTvl,
      snapshotPriceDrift(
        driftSnapshots,
        previousTick
          ? { currentPrice: previousTick.pool.currentPrice, timestamp: previousTick.pool.timestamp }
          : undefined,
      ),
      // Producer-aware comparability (v53): the live path refuses to compare
      // two secondary providers' TVL via the Blood provenance kernel, so this
      // frozen offline replay copy refuses the same pair.
      previousStatsComparable,
      feeRateBand,
    );

    // Net drift over the trailing ≤12-tick active-bin ring (live binHistory
    // cap = max(volatilityLookback 12, recovery 10, 2) — ticks are the ring).
    const driftRingStartIdx = Math.max(0, i - 11);
    const netDriftBins = tick.pool.activeBinId - ticks[driftRingStartIdx]!.pool.activeBinId;
    const known24hChange = windowPriceChangePct(
      driftSnapshots,
      previousTick
        ? { currentPrice: previousTick.pool.currentPrice, timestamp: previousTick.pool.timestamp }
        : undefined,
      tick.pool.currentPrice,
      tick.pool.timestamp,
    );

    if (skipTickForHotEnterOrPrefilter(tick, metrics, netDriftBins, i > 0, known24hChange)) {
      continue;
    }

    updateHotSolBidFill(tick);
    updateSolBidFill(tick);
    const inRange = isBinInRange(tick.pool.activeBinId, currentLowerBinId, currentUpperBinId);
    if (hasPosition) {
      if (!inRange && outOfRangeSinceMs === null) outOfRangeSinceMs = tick.pool.timestamp;
      else if (inRange) outOfRangeSinceMs = null;
    }
    updateNormalBidAskFill(inRange);
    // Live order (refreshPositionValue): ratchet the EQUITY peak on the
    // PRE-accrual equity first, THEN accrue this tick's paper fees. Ratcheting
    // post-accrual would record fee-driven peaks live never records and could
    // fire the trailing stop on a later dip live would have held.
    const preAccrualPosition = buildReplayPosition(tick, inRange);
    ratchetPeakPreAccrual(preAccrualPosition);
    const feesThisTick = accrueFees(i, inRange);
    const replayPosition = withAccruedFees(preAccrualPosition);
    // #575 fee-decay observation: normal-lane held positions only, measured
    // datapi 1h fees; the peak is updated before deciding this tick.
    const feeDecayObservation = await observeReplayFeeDecay(
      kernelSession,
      tick,
      hasPosition,
      isHotHeld(),
      feeDecayPeakFees1hUsd,
    );
    feeDecayPeakFees1hUsd = feeDecayObservation.peakFees1hUsd;
    feeDecayCurrentFees1hUsd = feeDecayObservation.currentFees1hUsd;
    // Net drift over the trailing ≤12-tick active-bin ring (live binHistory
    // cap = max(volatilityLookback 12, recovery 10, 2) — ticks are the ring).
    const kernelReplay = await runReplayKernel(
      tick,
      metrics,
      replayPosition,
      portfolioValue,
      netDriftBins,
      i,
    );
    // Launch-lifecycle, `[tp-target]` lifecycle exits preempt the kernel's
    // exit chain (live `checkLifecycleExit` runs before the deterministic /
    // economic gates).
    const launchLifecycleReason = await launchLifecycleExitReason(tick, metrics, replayPosition);
    const withLaunchExit = withLifecycleExit(kernelReplay, launchLifecycleReason);
    const normalBidAskReason = await normalBidAskLifecycleExitReason(tick);
    const withBidAskExit = withLifecycleExit(withLaunchExit, normalBidAskReason);
    const replay = withLifecycleExit(withBidAskExit, tpTargetExitReason(tick, replayPosition));
    trailingBreachCount = replay.trailingBreachCount;
    if (!replay.riskApproved) {
      recordRejection(replay.rejectTag ?? "[risk-gate]");
      skipTick(tick);
      continue;
    }
    portfolioValue = applyReplayDecision(replay, replayPosition, tick, i, portfolioValue);

    portfolioValue = applyPostDecisionDrift(tick, i, feesThisTick, known24hChange, portfolioValue);

    previousTvl = tick.pool.tvlUsd;
    appendTickReturn(strategyReturns, prevPortfolioValue, portfolioValue);
    prevPortfolioValue = portfolioValue;
  }

  // Replay decision application: ENTER opens the position (paying the entry
  // cost), EXIT realizes it (the IL-dominance exit ALSO realizes the IL it
  // capped — mirroring the live engine, where closing an out-of-range
  // position converts its IL into a realized loss), HOLD books nothing (the
  // peak ratchet already happened pre-kernel).
  function applyReplayDecision(
    replay: Awaited<ReturnType<typeof runReplayKernel>>,
    replayPosition: ReturnType<typeof buildReplayPosition>,
    tick: HistoryTick,
    tickIndex: number,
    portfolioValueUsd: number,
  ): number {
    if (replay.decision.action === "ENTER") {
      if (researchActive) {
        // Live research isolation: only the SOL deep-bid launch lane may open
        // positions; the normal lane stays silent.
        recordRejection("[sol-bid-research]");
        skipTick(tick);
        return portfolioValueUsd;
      }
      if (cooldowns.blocks(tick.pool.timestamp)) {
        // Live parity: a pool on cooldown never re-enters, so the tick is a
        // rejection (and the census sees it), not a phantom hold.
        recordRejection("[cooldown]");
        skipTick(tick);
        return portfolioValueUsd;
      }
      if (replayNormalBidAskQuoteSkip(tick, cfg) !== null) {
        // Live quote guard: a below-spot SOL bid never falls back to a
        // centered Spot entry on a non-SOL quote.
        recordRejection("[normal-bidask]");
        skipTick(tick);
        return portfolioValueUsd;
      }
      return enterReplayPosition(replay, tick, portfolioValueUsd);
    }
    if (replay.decision.action === "EXIT") {
      return settleReplayExit(replay, replayPosition, tick, tickIndex, portfolioValueUsd);
    }
    // HOLD: peak already ratcheted pre-kernel on pre-accrual equity (live
    // refreshPositionValue order) — nothing left to bookkeep here.
    return portfolioValueUsd;
  }

  /** Normal-lane ENTER settlement: funding geometry, costs, TP ladder, state. */
  function enterReplayPosition(
    replay: Awaited<ReturnType<typeof runReplayKernel>>,
    tick: HistoryTick,
    portfolioValueUsd: number,
  ): number {
    // Below-spot one-sided BidAsk entry (opt-in): a resting SOL bid wholly
    // below the active bin, stamped `normal-bidask` + `bidask` distribution.
    // Null (lane off, major pair, non-SOL quote, unusable geometry) keeps the
    // standard centered entry.
    const belowSpot = replayNormalBidAskPlan(tick, cfg, effectiveHalfWidth);
    hasPosition = true;
    positionMode = belowSpot !== null ? "normal-bidask" : "normal";
    // TP re-arm: inside the window after a winning `[tp-target]` close the
    // ENTER is a below-market single-sided Y bid ladder (live `planTpRearm`
    // dip offset + `[tp-rearm]` shape).
    const tpRearm = resolveTpRearmPlanForTick(tick);
    positionSingleSidedY = belowSpot !== null || tpRearm !== null;
    positionSingleSidedX = false;
    positionEntryDistribution = belowSpot !== null ? "bidask" : (cfg.entryDistribution ?? "spot");
    normalBidaskEverInRange = false;
    lastRangeChangeAtMs = tick.pool.timestamp;
    outOfRangeSinceMs = null;
    launchPeakFees1hUsd = null;
    positionEntryActiveBinId = tick.pool.activeBinId;
    hotSolBidFilled = false;
    positionSizeUsd = replay.adjustedSizeUsd;
    positionPeakUsd = positionSizeUsd;
    trailingBreachCount = 0;
    // Re-center the range on ENTER (live recommendBinRange at the active
    // bin): the range was initialized once at tick 0, so without this a
    // re-entry days later was marked/accrued against a stale range around
    // an old price — instant-OOR or wrong-shape IL arbitrarily far from live.
    const dipOffsetBins = tpRearm?.dipOffsetBins ?? 0;
    if (belowSpot !== null) {
      currentLowerBinId = belowSpot.lowerBinId;
      currentUpperBinId = belowSpot.upperBinId;
    } else {
      currentLowerBinId = tick.pool.activeBinId - effectiveHalfWidth + dipOffsetBins;
      currentUpperBinId = tick.pool.activeBinId + effectiveHalfWidth + dipOffsetBins;
    }
    const totalCashOutUsd = bookEntryAccounting(tick, positionSizeUsd, positionSingleSidedY);
    positionTpTargetPrice = armedTpTargetPrice(tick);
    entryAprPct = captureEntryAprPct(tick);
    admitted++;
    enterAttempts++;
    referencePrice = tick.pool.currentPrice;
    referenceBinId = tick.pool.activeBinId;
    return portfolioValueUsd - totalCashOutUsd;
  }

  /** EXIT settlement: mark-to-market delta, costs, cooldown / TP re-arm, census. */
  function settleReplayExit(
    replay: Awaited<ReturnType<typeof runReplayKernel>>,
    replayPosition: ReturnType<typeof buildReplayPosition>,
    tick: HistoryTick,
    tickIndex: number,
    portfolioValueUsd: number,
  ): number {
    // The IL-dominance exit fires EARLIER than the trail stop, so it caps
    // the unbounded OOR bleed instead of waiting for a drawn-down breach.
    // (Exit-kind census tags derive from the reasoning in exitReasonTag.)
    const exitNotionalUsd = resolveExitNotional(replayPosition?.currentValueUsd, positionSizeUsd);
    const { exit, rentRefundUsd } = bookExitAccounting(tick, exitNotionalUsd);
    // Settle the position at its exit value on EVERY exit kind: the
    // portfolio was never marked down during the hold (fees accrue in,
    // price moves don't), so the full (exitNotional − size) delta — token
    // depreciation AND IL — must land here. Previously only IL-dominance
    // exits deducted anything (and only the IL slice), so trailing-stop
    // sweeps reported stop exits as free.
    const ilUsd =
      replayPosition !== undefined
        ? Math.max(0, (replayPosition.hodlValueUsd ?? 0) - replayPosition.currentValueUsd)
        : 0;
    totalIl += ilUsd;
    // AX-P: feed the hot daily-loss halt ledger (live sums closed hot rows).
    if (isHotHeld()) {
      bookHotRealized(
        tick.pool.timestamp,
        exitNotionalUsd + positionFeesUsd - exit.total - entryDepositedUsd,
      );
    }
    const value =
      portfolioValueUsd + exitNotionalUsd - positionSizeUsd - exit.total + rentRefundUsd;
    const realizedExitUsd = exitNotionalUsd + positionFeesUsd - exit.total;
    const exitTag = exitReasonTag(replay.decision.reasoning);
    const realizedPnlUsd = realizedExitUsd - entryDepositedUsd;
    // A verified winning `[tp-target]` close arms the re-arm window and
    // skips the pool cooldown (live maybeArmTpRearm); every other exit
    // arms its cooldown as before.
    if (!maybeArmTpRearm(replay.decision.reasoning, realizedPnlUsd, tick.pool.timestamp)) {
      cooldowns.arm(exitTag, tick.pool.timestamp, realizedPnlUsd);
    }
    recordExit(exitTag, tickIndex, realizedExitUsd);
    hasPosition = false;
    positionSizeUsd = 0;
    positionPeakUsd = 0;
    trailingBreachCount = 0;
    return value;
  }

  /**
   * B1 fix: economic rebalance must realize the FULL mark-to-market move
   * (directional price change + IL) and the swap/tx rebalance cost, then
   * REBASE the position size to the post-cost value. The old code debited only
   * V_HODL − V_LP + a 5bp-of-portfolio charge while leaving positionSizeUsd
   * and the price anchor unchanged-sized — erasing every directional loss on
   * a −10% rebalance. Equity conservation: value delta === markDelta − cost,
   * and the embedded position is exactly newSize.
   */
  function applyEconomicRebalance(
    tick: HistoryTick,
    tickIndex: number,
    feesThisTick: number,
    value: number,
  ): number {
    const val = clmmPositionValue({
      sizeUsd: positionSizeUsd,
      anchorPrice: referencePrice,
      anchorBinId: referenceBinId,
      currentPrice: tick.pool.currentPrice,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      binStep: tick.pool.binStep,
      ...positionEntryLegsUsd(),
    });
    const ilCost = Math.max(0, val.hodlValueUsd - val.lpValueUsd);
    // Realistic rebalance cost (shared execution-reality model unless legacy
    // explicit bps flags are in play). No rent lock: the position account is
    // preserved by the atomic rebalance.
    const costSplit: CostSplit = entryCostIsLegacy(cfg)
      ? splitLegacyCost(cfg, Math.max(0, val.lpValueUsd), cfg.entryCostBps, true)
      : (() => {
          const model = modelEntryOverhead({
            positionSizeUsd: Math.max(0, val.lpValueUsd),
            swapCostPct: paperSwapCostPct(cfg),
            txCostUsd: cfg.paperTxCostUsd ?? DEFAULT_PAPER_TX_COST_USD,
            priorityFeeUsd: cfg.paperPriorityFeeUsd ?? DEFAULT_PAPER_PRIORITY_FEE_USD,
            rentLockLamports: 0,
            solPriceUsd: cfg.solPriceUsd ?? DEFAULT_SOL_PRICE_USD,
          });
          return {
            total: model.nonRefundableUsd,
            slippage: model.swapCostUsd,
            gasAndRent: model.txGasUsd + model.priorityFeeUsd,
          };
        })();
    const totalCost = costSplit.total;
    const expectedFeesAhead = feesThisTick * cfg.minHoldTicks * 0.7;
    const netBenefit = expectedFeesAhead - (ilCost + totalCost);
    if (!(netBenefit > cfg.minNetBenefitUsd)) return value;

    const rebase = rebaseAfterEconomicRebalance({
      positionSizeUsd,
      lpValueUsd: val.lpValueUsd,
      costUsd: totalCost,
    });
    const nextValue = value + rebase.equityDeltaUsd;
    rebalances++;
    totalIl += ilCost;
    totalSlippageAndShortfallUsd += costSplit.slippage;
    totalGasAndRentUsd += costSplit.gasAndRent;
    positionRebalanceCostsUsd += totalCost + Math.max(0, -rebase.markDeltaUsd);
    // Shift the equity peak by the same realized delta so the trailing stop
    // measures drawdown on the rebased position, never an erased loss.
    positionPeakUsd = Math.max(rebase.newPositionSizeUsd, positionPeakUsd + rebase.equityDeltaUsd);
    positionSizeUsd = rebase.newPositionSizeUsd;
    currentLowerBinId = tick.pool.activeBinId - effectiveHalfWidth;
    currentUpperBinId = tick.pool.activeBinId + effectiveHalfWidth;
    referencePrice = tick.pool.currentPrice;
    referenceBinId = tick.pool.activeBinId;
    lastRebalanceTick = tickIndex;
    lastRangeChangeAtMs = tick.pool.timestamp;
    return nextValue;
  }

  // Post-decision drift handling: economic rebalance (full mark + cost vs
  // expected fees) or drift exit. B11: the invented `shouldReenterAfterDrift`
  // heuristic was removed — live only enters through the decision kernel.
  function applyRebalanceDriftOrReenter(
    tick: HistoryTick,
    tickIndex: number,
    feesThisTick: number,
    portfolioValueUsd: number,
  ): number {
    let value = portfolioValueUsd;
    const positionCenter = (currentLowerBinId + currentUpperBinId) / 2;
    const positionHalfWidth = positionHalfWidthOf(currentLowerBinId, currentUpperBinId);
    const binDrift = Math.abs(tick.pool.activeBinId - positionCenter) / positionHalfWidth;

    if (
      shouldRebalancePosition(
        hasPosition,
        rebalances,
        cfg.maxRebalances,
        tickIndex,
        lastRebalanceTick,
        cfg.minHoldTicks,
        binDrift,
        cfg.driftThreshold,
      )
    ) {
      return applyEconomicRebalance(tick, tickIndex, feesThisTick, value);
    }
    if (shouldExitOnDrift(binDrift, hasPosition)) {
      const val = clmmPositionValue({
        sizeUsd: positionSizeUsd,
        anchorPrice: referencePrice,
        anchorBinId: referenceBinId,
        currentPrice: tick.pool.currentPrice,
        lowerBinId: currentLowerBinId,
        upperBinId: currentUpperBinId,
        binStep: tick.pool.binStep,
        ...positionEntryLegsUsd(),
      });
      const driftIlUsd = Math.max(0, val.hodlValueUsd - val.lpValueUsd);
      const driftExitNotionalUsd = hasPosition ? val.lpValueUsd : positionSizeUsd;
      const { exit, rentRefundUsd } = bookExitAccounting(tick, driftExitNotionalUsd);
      const driftExitRealizedUsd = driftExitNotionalUsd + positionFeesUsd - exit.total;
      totalIl += driftIlUsd;
      value += driftExitNotionalUsd - positionSizeUsd - exit.total + rentRefundUsd;
      cooldowns.arm("drift", tick.pool.timestamp, driftExitRealizedUsd - entryDepositedUsd);
      recordExit("drift", tickIndex, driftExitRealizedUsd);
      hasPosition = false;
      positionSizeUsd = 0;
      positionPeakUsd = 0;
      trailingBreachCount = 0;
      return value;
    }
    return value;
  }

  const sharpe = computeSharpeRatio(strategyReturns, ticksPerYear);

  const { winrateByExitReason, avgHoldHoursByExitReason } = summarizeExitStats(
    exitCounts,
    exitWins,
    exitHoldHours,
  );
  const totalExits = Object.values(exitCounts).reduce((sum, n) => sum + n, 0);
  const netPnlUsd = portfolioValue - initialValue;
  const ilAndLvrUsd = netPnlUsd - totalFees + totalSlippageAndShortfallUsd + totalGasAndRentUsd;
  const pnlDecomposition = decomposePnl({
    grossFeesUsd: totalFees,
    swapFeesUsd: totalFees,
    farmRewardsUsd: 0,
    ilAndLvrUsd,
    slippageAndShortfallUsd: totalSlippageAndShortfallUsd,
    gasAndRentUsd: totalGasAndRentUsd,
  });

  return {
    poolAddress: ticks[0]!.pool.address,
    startDate: ticks[0]!.pool.timestamp,
    endDate: ticks[ticks.length - 1]!.pool.timestamp,
    initialValueUsd: initialValue,
    finalValueUsd: portfolioValue,
    totalFeesUsd: totalFees,
    totalIlUsd: totalIl,
    netPnlUsd,
    totalRebalances: rebalances,
    // Realized-exit win rate (no lookahead): share of closed positions whose
    // realized value covered their deposited basis incl. entry cost.
    winRate:
      totalExits > 0 ? Object.values(exitWins).reduce((sum, n) => sum + n, 0) / totalExits : 0,
    sharpeRatio: sharpe,
    enterAttempts,
    admitted,
    rejectionsByReason: rejections,
    exitsByReason: exitCounts,
    winrateByExitReason,
    avgHoldHoursByExitReason,
    passiveBenchmarks: computePassiveBenchmarks(ticks, cfg),
    pnlDecomposition,
    tradePnls,
  };
}
