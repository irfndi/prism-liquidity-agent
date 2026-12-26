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
import { resolveFrameValuedBins } from "./active-band-depth.js";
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
