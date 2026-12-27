/**
 * Shared ENTER-side economic gates: the launch/runner `[entry-net-gate]` and
 * the normal-lane `[expected-profit]` gate. Lane dispatch evaluates them before
 * creating a decision, and the shared ENTER tail re-evaluates the applicable
 * gate when the planned-range depth cap shrinks the finalized ticket so a
 * smaller depth-capped size is never admitted on profitability computed for a
 * larger pre-cap size.
 */
import * as Effect from "effect/Effect";
import {
  expectedEnterProfitUsd,
  rangeActiveShare,
  resolveEnterDailyFeesUsd,
} from "../fee-capture.js";
import { expectedProfitRangeHalfWidth } from "../paper-ledger.js";
import { hasMeasuredFees } from "../types.js";
import { effectiveEntrySwapCostPct } from "../exit-impact.js";
import {
  DEFAULT_LVR_RISK_AVERSION_GAMMA,
  computeConcentratedLvr,
  computeInventorySkewRisk,
  computeRealizedDailyVol,
  evaluateLvrFeeHurdle,
} from "../lvr-model.js";
import type {
  ConcentratedLvrInput,
  ConcentratedLvrMetrics,
  InventorySkewRisk,
} from "../lvr-model.js";
import { resolveFrameValuedBins } from "./active-band-depth.js";
import { logger } from "./cycle-support.js";
import { resolveExpectedProfitHoldingDays } from "./paper-economics.js";
import { computePositionNetDailyPct } from "./program-policy.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

export type EntryEconomicGateResult =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly reason: string };

const PASS: EntryEconomicGateResult = { blocked: false };

function measuredExitSlippageNote(
  staticSwapCostPct: number,
  measuredExitSlippagePct: number | null | undefined,
): string {
  if (
    measuredExitSlippagePct === null ||
    measuredExitSlippagePct === undefined ||
    !Number.isFinite(measuredExitSlippagePct) ||
    !(measuredExitSlippagePct > staticSwapCostPct)
  ) {
    return "";
  }
  return ` (measured exit impact ${(measuredExitSlippagePct * 100).toFixed(2)}% used as swap cost vs static ${(staticSwapCostPct * 100).toFixed(2)}%)`;
}

/** `[entry-net-gate]` for launch/runner entries (true = blocked). */
export function evaluateLaunchEntryNetGate(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  launchSizeUsd: number,
  measuredExitSlippagePct?: number | null,
): Effect.Effect<EntryEconomicGateResult, never> {
  return Effect.gen(function* () {
    if (!(
      rt.config.marketScanRunnerEnabled === true &&
      hasMeasuredFees(frame.metrics) &&
      launchSizeUsd > 0
    )) {
      return PASS;
    }
    const entryStableDailyFees =
      resolveEnterDailyFeesUsd(
        frame.datapiStats,
        frame.pool.tvlUsd,
        frame.pool.statsSource,
        frame.pool.fees24hUsd,
      ) ?? frame.pool.fees24hUsd;
    const entryTimeInRangePct = rt.resolveEmpiricalTimeInRangePct(
      frame.recentBins,
      frame.rangeHalfWidth,
    );
    const valuedBins = yield* resolveFrameValuedBins(rt, frame);
    const launchHalfWidth = Math.round(frame.rangeHalfWidth);
    const activeBinShare = rangeActiveShare({
      positionSizeUsd: launchSizeUsd,
      poolTvlUsd: frame.pool.tvlUsd,
      binStep: frame.pool.binStep,
      activeBinId: frame.pool.activeBinId,
      lowerBinId: frame.pool.activeBinId - launchHalfWidth,
      upperBinId: frame.pool.activeBinId + launchHalfWidth,
      valuedBins,
    });
    const staticSwapCostPct = rt.config.runnerSwapCostPct;
    const swapCostPct = effectiveEntrySwapCostPct(staticSwapCostPct, measuredExitSlippagePct);
    const slippageNote = measuredExitSlippageNote(staticSwapCostPct, measuredExitSlippagePct);
    const entryNetPct = computePositionNetDailyPct(
      entryStableDailyFees,
      frame.pool.tvlUsd,
      launchSizeUsd,
      frame.rangeHalfWidth,
      frame.pool.binStep,
      frame.volatilityStddev,
      swapCostPct,
      rt.config.feeCaptureHarvestCostUsd,
      rt.config.feeCaptureConversionCostPct,
      rt.config.scanIntervalMs,
      entryTimeInRangePct,
      activeBinShare,
    );
    const floor = rt.config.runnerNetFloorPct ?? 1;
    if (entryNetPct >= floor) return PASS;
    const reason = `[entry-net-gate] net ${entryNetPct.toFixed(2)}%/day < ${floor}%/day${slippageNote}`;
    yield* rt.audit
      .recordDecision({
        timestamp: Date.now(),
        cycleId: frame.cycleId,
        poolAddress: frame.poolAddress,
        action: "ENTER",
        confidence: 0,
        reasoning: `[entry-net-gate] runner net ${entryNetPct.toFixed(2)}%/day < floor ${floor}%/day after churn/IL/swap/conversion cost${slippageNote} — entering would not be economical`,
        metrics: frame.metrics,
        riskResult: {
          approved: false,
          reason,
        },
        executed: false,
        paperTrading: rt.config.paperTrading,
      })
      .pipe(Effect.catch(() => Effect.void));
    return { blocked: true, reason };
  });
}

/** Starting token-X share of the planned deposit: a forced single-sided leg is
 *  fully one token; a two-sided entry starts at the balanced target. */
function plannedEntryTokenXShare(frame: LivePoolFrame): number {
  if (frame.poolTaDip?.singleSided === "x") return 1;
  if (frame.poolTaDip?.singleSided === "y") return 0;
  return 0.5;
}

/**
 * Measured (datapi) fee APR for the `[lvr-gate]`: the stable multi-window daily
 * fee when the Data API windows allow it, else the measured 24h fee total.
 * Null when the fee basis is unmeasured or unusable.
 */
function measuredFeeAprPct(frame: LivePoolFrame): number | null {
  const tvlUsd = frame.pool.tvlUsd;
  if (!(Number.isFinite(tvlUsd) && tvlUsd > 0)) return null;
  const dailyFeesUsd = resolveEnterDailyFeesUsd(
    frame.datapiStats,
    tvlUsd,
    frame.pool.statsSource,
    frame.pool.fees24hUsd,
  );
  if (dailyFeesUsd == null || !Number.isFinite(dailyFeesUsd) || dailyFeesUsd < 0) return null;
  return (dailyFeesUsd / tvlUsd) * 365 * 100;
}

interface LvrGateMeasurement {
  readonly lvrInput: ConcentratedLvrInput;
  readonly metrics: ConcentratedLvrMetrics | null;
  readonly skew: InventorySkewRisk | null;
}

/** Measure the model inputs once; null when any measured input is unavailable. */
function resolveLvrGateMeasurement(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): LvrGateMeasurement | null {
  if (!hasMeasuredFees(frame.metrics)) return null;
  const realizedDailyVol = computeRealizedDailyVol({
    binIds: frame.recentBins,
    binStep: frame.pool.binStep,
    stepMs: rt.config.scanIntervalMs,
  });
  if (realizedDailyVol === null) return null;
  const feeAprPct = measuredFeeAprPct(frame);
  if (feeAprPct === null) return null;
  const lvrInput: ConcentratedLvrInput = {
    realizedDailyVol,
    binStep: frame.pool.binStep,
    // The DLMM band spans 2 × halfWidth bin steps edge to edge.
    rangeWidthBins: Math.max(1, Math.round(frame.rangeHalfWidth * 2)),
    feeAprPct,
  };
  return {
    lvrInput,
    metrics: computeConcentratedLvr(lvrInput),
    skew: computeInventorySkewRisk({
      tokenXShare: plannedEntryTokenXShare(frame),
      targetShare: 0.5,
      realizedDailyVol,
      horizonDays: resolveExpectedProfitHoldingDays(rt.config),
      riskAversionGamma: DEFAULT_LVR_RISK_AVERSION_GAMMA,
    }),
  };
}

function logLvrMeasurement(
  frame: LivePoolFrame,
  measurement: LvrGateMeasurement,
  minFeeToLvrRatio: number,
): void {
  const { metrics, lvrInput, skew } = measurement;
  if (metrics === null) return;
  const skewNote =
    skew === null
      ? ""
      : ` skew q=${skew.inventoryImbalance.toFixed(2)} reservation=${(skew.reservationSkewPct * 100).toFixed(3)}%`;
  logger.info(
    `[lvr] ${frame.poolAddress} fee/LVR ${metrics.feeToLvrRatio.toFixed(2)} (floor ${minFeeToLvrRatio}, fee ${(metrics.feeDailyPct * 100).toFixed(3)}%/day, LVR ${(metrics.lvrDailyPct * 100).toFixed(3)}%/day, ${lvrInput.rangeWidthBins} bins ×${metrics.concentrationFactor.toFixed(2)}, σ ${(lvrInput.realizedDailyVol * 100).toFixed(2)}%/day)${skewNote}`,
  );
}

/**
 * `[lvr-gate]` — continuous concentrated-liquidity LVR hurdle (Milionis et al.,
 * `arXiv:2208.06046`). A tight band's value is more curved than a full-range
 * pool's, so continuous arbitrage bleeds `σ_daily²/8 · concentrationFactor` of
 * the position per day even when price ends the window flat. The gate rejects
 * when the MEASURED (datapi) fee yield cannot cover that LVR at
 * `MIN_FEE_TO_LVR_RATIO`. `MIN_FEE_TO_LVR_RATIO=0` (the shipped default) returns
 * before measuring anything, so the default path is unchanged; modeled/
 * fabricated fees, an unknown volatility series, or unusable model inputs all
 * fail open. The Avellaneda–Stoikov inventory skew is reported beside the
 * ratio (diagnostic only — it never votes).
 */
export function evaluateLvrFeeHurdleGate(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): Effect.Effect<EntryEconomicGateResult, never> {
  return Effect.gen(function* () {
    const minFeeToLvrRatio = rt.config.minFeeToLvrRatio ?? 0;
    if (!(Number.isFinite(minFeeToLvrRatio) && minFeeToLvrRatio > 0)) return PASS;
    const measurement = resolveLvrGateMeasurement(rt, frame);
    if (measurement === null) return PASS;
    const verdict = evaluateLvrFeeHurdle({
      ...measurement.lvrInput,
      minFeeToLvrRatio,
      metrics: measurement.metrics,
    });
    logLvrMeasurement(frame, measurement, minFeeToLvrRatio);
    if (verdict.allowed) return PASS;
    const reason = verdict.reasoning ?? "[lvr-gate] measured fee yield below concentrated LVR";
    yield* rt.audit
      .recordDecision({
        timestamp: Date.now(),
        cycleId: frame.cycleId,
        poolAddress: frame.poolAddress,
        action: "ENTER",
        confidence: 0,
        reasoning: reason,
        metrics: frame.metrics,
        riskResult: {
          approved: false,
          reason,
        },
        executed: false,
        paperTrading: rt.config.paperTrading,
      })
      .pipe(Effect.catch(() => Effect.void));
    return { blocked: true, reason };
  });
}

/** `[expected-profit]` for normal-lane entries (true = blocked). */
export function evaluateExpectedProfitGate(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  positionSizeUsd: number,
  measuredExitSlippagePct?: number | null,
): Effect.Effect<EntryEconomicGateResult, never> {
  return Effect.gen(function* () {
    if (!(positionSizeUsd > 0)) return PASS;
    const dailyFeesUsd = resolveEnterDailyFeesUsd(
      frame.datapiStats,
      frame.pool.tvlUsd,
      frame.pool.statsSource,
      frame.pool.fees24hUsd,
    );
    if (dailyFeesUsd == null) return PASS;
    const supportRangePlan = yield* frame.resolveSupportRangePlanForPool();
    const expectedProfitHalfWidthBins = expectedProfitRangeHalfWidth(
      supportRangePlan,
      frame.rangeHalfWidth,
    );
    // Intended holding period: no earlier than the first planned reshape
    // (rebalance interval) or economic-exit maturity — whichever is later.
    // Positions are built to hold days; a 4h-minimum hold can never amortize a
    // trip. EXPECTED_PROFIT_HOLDING_MS overrides the proxy with a measured hold
    // for paper A/B calibration.
    const holdingDays = resolveExpectedProfitHoldingDays(rt.config);
    const expectedTimeInRangePct = rt.resolveEmpiricalTimeInRangePct(
      frame.recentBins,
      expectedProfitHalfWidthBins,
    );
    const valuedBins = yield* resolveFrameValuedBins(rt, frame);
    const symmetricHalfWidth = Math.round(expectedProfitHalfWidthBins);
    const activeBinShare = rangeActiveShare({
      positionSizeUsd,
      poolTvlUsd: frame.pool.tvlUsd,
      binStep: frame.pool.binStep,
      activeBinId: frame.pool.activeBinId,
      lowerBinId: supportRangePlan?.lowerBinId ?? frame.pool.activeBinId - symmetricHalfWidth,
      upperBinId: supportRangePlan?.upperBinId ?? frame.pool.activeBinId + symmetricHalfWidth,
      valuedBins,
    });
    const staticSwapCostPct = rt.config.runnerSwapCostPct;
    const swapCostPct = effectiveEntrySwapCostPct(staticSwapCostPct, measuredExitSlippagePct);
    const slippageNote = measuredExitSlippageNote(staticSwapCostPct, measuredExitSlippagePct);
    const expected = expectedEnterProfitUsd({
      dailyFeesUsd,
      positionSizeUsd,
      poolTvlUsd: frame.pool.tvlUsd,
      rangeHalfWidthBins: expectedProfitHalfWidthBins,
      binStep: frame.pool.binStep,
      volatilityStddev: frame.volatilityStddev,
      holdingDays,
      swapCostPct,
      harvestCostUsd: rt.config.feeCaptureHarvestCostUsd,
      conversionCostPct: rt.config.feeCaptureConversionCostPct,
      txCostUsd: rt.config.harvestTxCostUsdEst,
      timeInRangePct: expectedTimeInRangePct,
      activeBinShare,
    });
    const derivedMinNetUsd = rt.expectedProfitMinNetUsdFor({
      sizeUsd: positionSizeUsd,
      holdingDays,
    });
    const minNetUsd = derivedMinNetUsd.value;
    if (expected == null || expected > minNetUsd) return PASS;
    const reason = `[expected-profit] net $${expected.toFixed(2)} <= min $${minNetUsd.toFixed(2)} over holding period${slippageNote}`;
    yield* rt.audit
      .recordDecision({
        timestamp: Date.now(),
        cycleId: frame.cycleId,
        poolAddress: frame.poolAddress,
        action: "ENTER",
        confidence: 0,
        reasoning: `[expected-profit] expected net $${expected.toFixed(2)} <= min $${minNetUsd.toFixed(2)} over ${(holdingDays * 24).toFixed(1)}h holding period (stable fees $${dailyFeesUsd.toFixed(2)}/day, size $${positionSizeUsd.toFixed(0)})${slippageNote} — fees do not cover entry/exit costs`,
        metrics: frame.metrics,
        riskResult: {
          approved: false,
          reason,
        },
        executed: false,
        paperTrading: rt.config.paperTrading,
      })
      .pipe(Effect.catch(() => Effect.void));
    return { blocked: true, reason };
  });
}
