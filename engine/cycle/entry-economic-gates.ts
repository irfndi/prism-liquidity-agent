/**
 * Shared ENTER-side economic gates: the launch/runner `[entry-net-gate]` and
 * the normal-lane `[expected-profit]` gate. Lane dispatch evaluates them before
 * creating a decision, and the shared ENTER tail re-evaluates the applicable
 * gate when the planned-range depth cap shrinks the finalized ticket so a
 * smaller depth-capped size is never admitted on profitability computed for a
 * larger pre-cap size.
 */
import { feesMeasuredOf } from "../fee-known-replay.js";
import * as Effect from "effect/Effect";
import { failOpenPromise } from "../promise-seam.js";
import {
  expectedEnterProfitUsd,
  rangeActiveShare,
  resolveEnterDailyFeesUsd,
} from "../fee-capture.js";
import { scoreNetEvEntry, type NetEvBreakdown } from "../net-ev-entry.js";
import { evaluateRiskRewardPayoff, type MaxPositionLossPctConfig } from "../position-loss-cap.js";
import type { BelowSpotBidAskPlan } from "../types.js";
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
import { expectedProfitMinNetUsdFor } from "./runtime-capital.js";
import { resolveEmpiricalTimeInRangePct } from "./runtime-lane-helpers.js";

export type EntryEconomicGateResult =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly reason: string };

const PASS: EntryEconomicGateResult = { blocked: false };

/** Default loss cap when `MAX_POSITION_LOSS_PCT` is unset (mirrors position-loss-cap). */
const DEFAULT_MAX_POSITION_LOSS_PCT = 0.35;

/**
 * The loss cap an entry will actually carry once open: the dedicated
 * single-sided cap when execution will force a single-sided deposit and
 * `SINGLE_SIDED_MAX_POSITION_LOSS_PCT > 0`, else the symmetric
 * `MAX_POSITION_LOSS_PCT` (default 0.35). Mirrors
 * `resolveEffectiveMaxPositionLossPct`; the caller supplies the EXECUTION-RESOLVED
 * shape (not just the TA dip) so a TP-rearm single-sided Y entry, a below-spot
 * BidAsk bid and a support-range band each price the cap the position will
 * really enforce.
 */
function resolveEntryEffectiveLossCapPct(
  config: MaxPositionLossPctConfig,
  singleSided: boolean,
): number {
  const configuredBase = config.maxPositionLossPct;
  const base =
    configuredBase != null && Number.isFinite(configuredBase)
      ? configuredBase
      : DEFAULT_MAX_POSITION_LOSS_PCT;
  const dedicated = config.singleSidedMaxPositionLossPct;
  if (singleSided && dedicated != null && Number.isFinite(dedicated) && dedicated > 0) {
    return dedicated;
  }
  return base;
}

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
      feesMeasuredOf(frame.metrics) &&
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
    const entryTimeInRangePct = resolveEmpiricalTimeInRangePct(
      rt,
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
  if (!feesMeasuredOf(frame.metrics)) return null;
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

function recordExpectedProfitReject(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  reason: string,
  reasoning: string,
): Effect.Effect<void, never> {
  return rt.audit
    .recordDecision({
      timestamp: Date.now(),
      cycleId: frame.cycleId,
      poolAddress: frame.poolAddress,
      action: "ENTER",
      confidence: 0,
      reasoning,
      metrics: frame.metrics,
      riskResult: {
        approved: false,
        reason,
      },
      executed: false,
      paperTrading: rt.config.paperTrading,
    })
    .pipe(Effect.catch(() => Effect.void));
}

interface ExpectedProfitFloorInput {
  readonly expectedNetUsd: number;
  readonly positionSizeUsd: number;
  readonly holdingDays: number;
  readonly dailyFeesUsd: number;
  readonly minNetUsd: number;
  readonly slippageNote: string;
  readonly effectiveLossCapPct: number;
  readonly minRiskRewardRatio: number;
}

/**
 * The two measured floors on the expected net, in priority order: the opt-in
 * asymmetric payoff ratio first (it can be the stricter structural bound), then
 * the derived one-round-trip minimum. Returns null when the entry clears both.
 */
function evaluateExpectedProfitFloor(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  input: ExpectedProfitFloorInput,
): Effect.Effect<EntryEconomicGateResult | null, never> {
  return Effect.gen(function* () {
    const {
      expectedNetUsd,
      positionSizeUsd,
      holdingDays,
      dailyFeesUsd,
      minNetUsd,
      slippageNote,
      effectiveLossCapPct,
      minRiskRewardRatio,
    } = input;
    // Opt-in asymmetric payoff floor: the expected net must cover a multiple of
    // the dollars the stop can actually lose. Inert at ratio 0 (shipped default)
    // or with a disabled/zero loss cap, so the default path is byte-identical.
    const payoff = yield* failOpenPromise(
      "entry.risk-reward",
      () =>
        evaluateRiskRewardPayoff({
          expectedNetUsd,
          positionSizeUsd,
          effectiveLossCapPct,
          minRiskRewardRatio,
        }),
      () => ({ blocked: false as const }),
    );
    if (payoff.blocked) {
      const reason = `[expected-profit] [risk-reward] expected net $${expectedNetUsd.toFixed(2)} < required $${payoff.requiredNetUsd.toFixed(2)} (${minRiskRewardRatio.toFixed(2)} × stop risk $${payoff.stopRiskUsd.toFixed(2)} on $${positionSizeUsd.toFixed(0)} at ${(effectiveLossCapPct * 100).toFixed(0)}% loss cap)${slippageNote}`;
      yield* recordExpectedProfitReject(
        rt,
        frame,
        reason,
        `[expected-profit] [risk-reward] expected net $${expectedNetUsd.toFixed(2)} below ${minRiskRewardRatio.toFixed(2)}× stop risk $${payoff.stopRiskUsd.toFixed(2)} = required $${payoff.requiredNetUsd.toFixed(2)} over ${(holdingDays * 24).toFixed(1)}h holding period (size $${positionSizeUsd.toFixed(0)}, ${(effectiveLossCapPct * 100).toFixed(0)}% loss cap)${slippageNote} — negative-asymmetry entry refused`,
      );
      return { blocked: true, reason };
    }
    if (expectedNetUsd > minNetUsd) return null;
    const reason = `[expected-profit] net $${expectedNetUsd.toFixed(2)} <= min $${minNetUsd.toFixed(2)} over holding period${slippageNote}`;
    yield* recordExpectedProfitReject(
      rt,
      frame,
      reason,
      `[expected-profit] expected net $${expectedNetUsd.toFixed(2)} <= min $${minNetUsd.toFixed(2)} over ${(holdingDays * 24).toFixed(1)}h holding period (stable fees $${dailyFeesUsd.toFixed(2)}/day, size $${positionSizeUsd.toFixed(0)})${slippageNote} — fees do not cover entry/exit costs`,
    );
    return { blocked: true, reason };
  });
}

/** `[expected-profit]` for normal-lane entries (true = blocked). `singleSided`
 *  is the EXECUTION-RESOLVED deposit shape (below-spot BidAsk / TA dip /
 *  TP-rearm), so the payoff floor prices the loss cap the position will carry.
 *  `bidAskPlan` (below-spot BidAsk) makes the fee/range geometry use the
 *  EXPLICIT band actually submitted instead of a phantom centered range. */
export function evaluateExpectedProfitGate(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  positionSizeUsd: number,
  measuredExitSlippagePct: number | null | undefined,
  singleSided: boolean,
  bidAskPlan?: BelowSpotBidAskPlan | null,
): Effect.Effect<EntryEconomicGateResult, never> {
  // oxlint-disable-next-line complexity -- measured/unmeasured gates + explicit bid geometry + payoff floor.
  return Effect.gen(function* () {
    if (!(positionSizeUsd > 0)) return PASS;
    const dailyFeesUsd = resolveEnterDailyFeesUsd(
      frame.datapiStats,
      frame.pool.tvlUsd,
      frame.pool.statsSource,
      frame.pool.fees24hUsd,
    );
    if (dailyFeesUsd == null) return PASS;
    const expectedProfitHalfWidthBins =
      bidAskPlan != null ? Math.max(0, (bidAskPlan.bandBins - 1) / 2) : frame.rangeHalfWidth;
    // Intended holding period: no earlier than the first planned reshape
    // (rebalance interval) or economic-exit maturity — whichever is later.
    // Positions are built to hold days; a 4h-minimum hold can never amortize a
    // trip. EXPECTED_PROFIT_HOLDING_MS overrides the proxy with a measured hold
    // for paper A/B calibration.
    const holdingDays = resolveExpectedProfitHoldingDays(rt.config);
    const expectedTimeInRangePct = resolveEmpiricalTimeInRangePct(
      rt,
      frame.recentBins,
      expectedProfitHalfWidthBins,
    );
    const valuedBins = yield* resolveFrameValuedBins(rt, frame);
    const symmetricHalfWidth = Math.round(expectedProfitHalfWidthBins);
    // A below-spot bid sits ABOVE its own band at ENTER; its capture is priced
    // at the near edge (the first point price actually reaches the bid), on
    // the real band, never as a centered range around today's active bin.
    const captureActiveBinId = bidAskPlan != null ? bidAskPlan.upperBinId : frame.pool.activeBinId;
    const activeBinShare = rangeActiveShare({
      positionSizeUsd,
      poolTvlUsd: frame.pool.tvlUsd,
      binStep: frame.pool.binStep,
      activeBinId: captureActiveBinId,
      lowerBinId: bidAskPlan?.lowerBinId ?? frame.pool.activeBinId - symmetricHalfWidth,
      upperBinId: bidAskPlan?.upperBinId ?? frame.pool.activeBinId + symmetricHalfWidth,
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
    const derivedMinNetUsd = expectedProfitMinNetUsdFor(rt, {
      sizeUsd: positionSizeUsd,
      holdingDays,
    });
    const minNetUsd = derivedMinNetUsd.value;
    // Unmeasured fees fail open, exactly like before: the payoff ratio cannot
    // vote on an expected net it does not have.
    if (expected == null) return PASS;
    const floorVerdict = yield* evaluateExpectedProfitFloor(rt, frame, {
      expectedNetUsd: expected,
      positionSizeUsd,
      holdingDays,
      dailyFeesUsd,
      minNetUsd,
      slippageNote,
      effectiveLossCapPct: resolveEntryEffectiveLossCapPct(rt.config, singleSided),
      minRiskRewardRatio: rt.config.expectedProfitMinRiskRewardRatio ?? 0,
    });
    return floorVerdict ?? PASS;
  });
}

/**
 * `[net-ev]` — opt-in unified Net-EV ENTER scorer (`NET_EV_ENTRY_GATE_ENABLED`,
 * default false for paper A/B first). Prices the expected fee capture over
 * `NET_EV_HOLD_HOURS` from MEASURED (datapi) stable daily fees and the
 * position's range share, minus the expected concentrated-liquidity IL from
 * the measured daily volatility and the FINALIZED entry band geometry
 * (geometric DLMM ratio), minus the MEASURED round-trip cost from the
 * exit-impact quote (scaled to ticket-level notional) plus the entry swap
 * cost. Rejects under `NET_EV_MIN_USD` or under
 * `NET_EV_MIN_FEE_TO_COST_RATIO`; fails CLOSED (`unknown-ev`) when fees,
 * volatility, range geometry or costs are unmeasured. The audit row names
 * netEvUsd, expectedFeesUsd, expectedIlUsd and roundTripCostUsd.
 *
 * `measuredExitTicketCostPct` is the exit quote's shortfall as a fraction of
 * the WHOLE ticket (the caller scales the sell-leg impact by
 * `sellAmountUsd / ticketSizeUsd`); a premium quote clamps to 0 (a measured
 * zero cost, never unknown). `entryHalfWidthBins` / `entryRangeBounds` are
 * the finalized dispatch band (runner geometry / support range), not the
 * symmetric frame range.
 */
export function evaluateNetEvEntryGate(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  positionSizeUsd: number,
  measuredExitTicketCostPct: number | null | undefined,
  entryHalfWidthBins?: number | null,
  entryRangeBounds?: { readonly lowerBinId: number; readonly upperBinId: number } | null,
): Effect.Effect<EntryEconomicGateResult, never> {
  // oxlint-disable-next-line complexity -- measured-input assembly + fail-closed scorer.
  return Effect.gen(function* () {
    if (rt.config.netEvEntryGateEnabled !== true) return PASS;
    if (!(positionSizeUsd > 0)) return PASS;
    const holdHours = rt.config.netEvHoldHours ?? 4;
    const measuredFeesUsd = feesMeasuredOf(frame.metrics)
      ? resolveEnterDailyFeesUsd(
          frame.datapiStats,
          frame.pool.tvlUsd,
          frame.pool.statsSource,
          frame.pool.fees24hUsd,
        )
      : null;
    const realizedDailyVol = computeRealizedDailyVol({
      binIds: frame.recentBins,
      binStep: frame.pool.binStep,
      stepMs: rt.config.scanIntervalMs,
    });
    const priceVolBps = realizedDailyVol === null ? null : realizedDailyVol * 10_000;
    const boundsWidthBins =
      entryRangeBounds != null && entryRangeBounds.upperBinId > entryRangeBounds.lowerBinId
        ? entryRangeBounds.upperBinId - entryRangeBounds.lowerBinId
        : null;
    const halfWidthBins =
      boundsWidthBins !== null
        ? Math.round(boundsWidthBins / 2)
        : Math.round(entryHalfWidthBins ?? frame.rangeHalfWidth);
    const rangeWidthBins =
      Number.isFinite(halfWidthBins) && halfWidthBins > 0 ? halfWidthBins * 2 : null;
    const valuedBins = yield* resolveFrameValuedBins(rt, frame);
    const rangeShare =
      rangeWidthBins === null
        ? 0
        : rangeActiveShare({
            positionSizeUsd,
            poolTvlUsd: frame.pool.tvlUsd,
            binStep: frame.pool.binStep,
            activeBinId: frame.pool.activeBinId,
            lowerBinId: frame.pool.activeBinId - halfWidthBins,
            upperBinId: frame.pool.activeBinId + halfWidthBins,
            valuedBins,
          });
    const measuredExit =
      measuredExitTicketCostPct === null || measuredExitTicketCostPct === undefined
        ? null
        : measuredExitTicketCostPct;
    const clampedExit =
      measuredExit !== null && Number.isFinite(measuredExit) ? Math.max(0, measuredExit) : null;
    const roundTripCostBps =
      clampedExit === null
        ? null
        : (clampedExit + effectiveEntrySwapCostPct(rt.config.runnerSwapCostPct, clampedExit)) *
          10_000;
    const verdict = scoreNetEvEntry({
      measuredStableDailyFeesUsd: measuredFeesUsd,
      rangeShare,
      holdHours,
      priceVolBps,
      binStepBps: frame.pool.binStep,
      rangeWidthBins,
      ticketSizeUsd: positionSizeUsd,
      roundTripCostBps,
      minNetUsd: rt.config.netEvMinUsd ?? 0.05,
      minFeeToCostRatio: rt.config.netEvMinFeeToCostRatio ?? 1.5,
    });
    const breakdown: NetEvBreakdown = verdict.breakdown;
    const fmt = (value: number | null) => (value === null ? "unknown" : value.toFixed(4));
    logger.info(
      `[net-ev] ${frame.poolAddress} ${verdict.outcome} netEvUsd=${fmt(breakdown.netEvUsd)} expectedFeesUsd=${fmt(breakdown.expectedFeesUsd)} expectedIlUsd=${fmt(breakdown.expectedIlUsd)} roundTripCostUsd=${fmt(breakdown.roundTripCostUsd)}`,
    );
    if (verdict.outcome === "allow") return PASS;
    const reason = verdict.reason;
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
