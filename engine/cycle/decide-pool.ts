/**
 * Shared pure decision gates over `QuantizedPoolContext` (#889 Slice 1).
 *
 * Live evaluation and the offline replay core both consume these gates. Every
 * Blood-backed gate takes its kernel verdict as a required argument: an omitted
 * verdict is a type error, never a silent fallback to TypeScript math. The
 * synchronous frozen replay copies live under `ops/backtest/replay/` and inject
 * their verdicts explicitly; the offline `decidePool` core itself lives there
 * alongside them.
 */
import { taggedExitReason } from "../exit-reason.js";
import type { CloseCostKnobs } from "../hold-policy.js";
import { economicExitMatureAt } from "../hold-policy-replay.js";
import type { CandidateGateFailure, CandidateGateKernelDecisions } from "../strategy-service.js";
import {
  evaluateCandidateGates,
  formatCandidateGateFailures,
  weightedEntryScore,
} from "../strategy-service.js";
import { computeTrailingDrawdown, trailingEquityUsd } from "./launch-helpers.js";
import { driftGateRejectedFromFacts } from "../pool-facts.js";
import {
  bpsToFraction,
  bpsToPercent,
  milliToRate,
  ppmToRate,
  quantizePpm,
  type QuantizedDecisionPolicy,
  type QuantizedCloseCosts,
  type QuantizedPoolContext,
  type QuantizedPoolFacts,
  type QuantizedPositionFacts,
} from "./quantized-pool-context.js";
import { microUsdToUsd } from "../fixed-usd.js";
import { entryDepositModeFromLegs } from "../entry-range-guard.js";
import { evaluateHotWindowSolBidExit } from "../hot-window-sol-bid.js";
import type { BinArray, PoolMetrics, PoolState, SignalWeights } from "../types.js";

export const CONFIDENCE_EXIT_CRITICAL_PPM = 1_000_000;
export const CONFIDENCE_EXIT_STRONG_PPM = 800_000;
export const CONFIDENCE_EXIT_FEE_IL_PPM = 750_000;

// ─── Shared verdict shapes ──────────────────────────────────────────────────

interface EnterGateReject {
  readonly tag: string;
  readonly reasoning: string;
}

export interface EnterCandidateVerdict {
  readonly passed: boolean;
  readonly tag: string | null;
  readonly reasoning: string | null;
  readonly failures: ReadonlyArray<CandidateGateFailure>;
  readonly entryScore: number | null;
  readonly entryScorePpm: number | null;
}

export interface ExitGateVerdict {
  readonly tag: string;
  readonly fires: boolean;
  readonly suppressedByHoldBias: boolean;
  readonly confidencePpm: number;
  readonly reasoning: string | null;
}

export interface TrailingExitGateVerdict extends ExitGateVerdict {
  readonly breachCount: number;
  readonly requiredCycles: number;
}

// ─── Dequantization boundary helpers (formula/display only) ─────────────────

function usdOf(micro: bigint | null): number {
  return micro === null ? Number.NaN : microUsdToUsd(micro);
}

function usdOrNull(micro: bigint | null): number | null {
  return micro === null ? null : microUsdToUsd(micro);
}

function closeCostsFromQuantized(costs: QuantizedCloseCosts): CloseCostKnobs {
  return {
    swapCostPct: bpsToFraction(costs.swapCostPctBps) ?? Number.NaN,
    harvestCostUsd: usdOf(costs.harvestCostMicro),
    txCostUsd: usdOf(costs.txCostMicro),
  };
}

function signalWeightsView(policy: QuantizedDecisionPolicy): SignalWeights {
  return {
    feeIlRatio: ppmToRate(policy.signalWeights.feeIlRatioPpm) ?? Number.NaN,
    volumeAuthenticity: ppmToRate(policy.signalWeights.volumeAuthenticityPpm) ?? Number.NaN,
    binUtilization: ppmToRate(policy.signalWeights.binUtilizationPpm) ?? Number.NaN,
    tvlUsd: ppmToRate(policy.signalWeights.tvlUsdPpm) ?? Number.NaN,
    tvlVelocity: ppmToRate(policy.signalWeights.tvlVelocityPpm) ?? Number.NaN,
    updatedAt: 0,
  };
}

/** Minimal PoolMetrics projection for the composite score/confidence formulas
 *  (every field comes from the quantized context; no raw source floats). */
// oxlint-disable-next-line complexity -- composite-score projection over the quantized pool facts.
function metricsView(pool: QuantizedPoolFacts): PoolMetrics {
  const tvlUsd = usdOf(pool.tvlMicro);
  // SAFETY: the composite formulas only read these projected fields; the
  // remaining PoolState fields are display/venue metadata unused by them.
  const poolView = {
    address: pool.address,
    tvlUsd,
    tvlUsdMicro:
      pool.tvlMicro !== null && Number.isSafeInteger(Number(pool.tvlMicro))
        ? Number(pool.tvlMicro)
        : undefined,
    binStep: pool.binStep ?? Number.NaN,
    statsSource: pool.statsSource === "unknown" ? undefined : pool.statsSource,
    volume24hUsd: usdOf(pool.volume24hMicro),
    fees24hUsd: usdOf(pool.fees24hMicro),
    activeBinId: pool.activeBinId ?? Number.NaN,
  } as PoolState;
  return {
    pool: poolView,
    // SAFETY: the composite score/confidence formulas never touch binArray.
    binArray: {} as BinArray,
    tvlVelocity: ppmToRate(pool.tvlVelocityPpm) ?? Number.NaN,
    feeIlRatio: ppmToRate(pool.feeIlRatioPpm) ?? Number.NaN,
    volumeAuthenticity: milliToRate(pool.volumeAuthMilli) ?? Number.NaN,
    volumeAuthenticityMilli: pool.volumeAuthMilli ?? undefined,
    binUtilization: ppmToRate(pool.binUtilizationPpm) ?? Number.NaN,
    binUtilizationActive: pool.binUtilizationActive ?? undefined,
    binUtilizationTotal: pool.binUtilizationTotal ?? undefined,
    provenance: pool.provenance,
    binUtilizationKnown: pool.known.binUtilization,
    farmAprPct: bpsToPercent(pool.farmAprPctBps),
    netDriftBins: pool.netDriftBins ?? 0,
  };
}

// ─── ENTER candidate gate (quantized, shared live + replay) ─────────────────

/** [fee-il-gate] hard ENTER floor. Callers pass the Blood kernel verdict
 *  (`kernelBlocked`); the offline replay core supplies its frozen copy. */
export function feeIlEnterFloorRejected(
  context: QuantizedPoolContext,
  kernelBlocked: boolean,
): boolean {
  const { pool, policy } = context;
  if (!policy.ilProtectionEnabled) return false;
  if (!pool.known.feesMeasured || pool.feeIlRatioPpm === null) return false;
  if (policy.feeIlHardFloorPpm === null) return false;
  return kernelBlocked;
}

/** [drift-gate] bps drift floor over the venue-normalized PoolFacts. */
export function driftEnterGateRejected(context: QuantizedPoolContext): boolean {
  const { pool, policy } = context;
  return driftGateRejectedFromFacts(pool.facts, policy.maxNegativeDriftBins);
}

/** Candidate gate inputs whose fee/IL leg is the required kernel verdict. */
export type EnterCandidateKernelDecisions = CandidateGateKernelDecisions & {
  readonly feeIlPasses: boolean;
};

// oxlint-disable-next-line complexity -- candidate gate argument projection onto the shared quantized oracle.
function candidateGateFailures(
  pool: QuantizedPoolFacts,
  policy: QuantizedDecisionPolicy,
  kernel: EnterCandidateKernelDecisions,
): ReadonlyArray<CandidateGateFailure> {
  const verdict = evaluateCandidateGates(
    pool.known.feesMeasured,
    ppmToRate(pool.feeIlRatioPpm) ?? Number.NaN,
    ppmToRate(policy.minFeeIlRatioPpm) ?? Number.NaN,
    pool.known.volumeMeasured,
    milliToRate(pool.volumeAuthMilli) ?? Number.NaN,
    milliToRate(policy.entryVolumeAuthFloorMilli) ?? Number.NaN,
    pool.known.binUtilization,
    ppmToRate(pool.binUtilizationPpm) ?? Number.NaN,
    usdOf(pool.tvlMicro),
    usdOf(policy.minPoolTvlMicro) ?? Number.NaN,
    pool.volumeAuthMilli ?? undefined,
    pool.binUtilizationActive ?? undefined,
    pool.binUtilizationTotal ?? undefined,
    undefined,
    policy.laneMinTvlMicro !== null ? (usdOf(policy.laneMinTvlMicro) ?? undefined) : undefined,
    {
      feeIlRatioPpm: pool.feeIlRatioPpm,
      minFeeIlRatioPpm: policy.minFeeIlRatioPpm,
      tvlMicro: pool.tvlMicro,
      candidateTvlFloorMicro: policy.candidateTvlFloorMicro,
    },
    kernel,
  );
  return verdict.failures;
}

/** Weighted entry score over the quantized metrics projection. */
function computeWeightedEntryScore(context: QuantizedPoolContext): number {
  return weightedEntryScore(metricsView(context.pool), signalWeightsView(context.policy), {
    referenceBins: context.policy.momentumReferenceBins ?? 20,
    scoreWeight: ppmToRate(context.policy.momentumScoreWeightPpm) ?? Number.NaN,
  });
}

/**
 * Measured candidate gates + weighted-score ordering, shared by live
 * `evaluateEnterCandidate` and the replay core. Pre-candidate gates (TA /
 * drift / fee-IL hard floor) run before this in both callers. The kernel
 * decisions (including the fee/IL candidate leg) are required.
 */
export function evaluateEnterCandidateVerdict(
  context: QuantizedPoolContext,
  kernel: EnterCandidateKernelDecisions,
): EnterCandidateVerdict {
  const failures = candidateGateFailures(context.pool, context.policy, kernel);
  if (failures.length > 0) {
    const detail = formatCandidateGateFailures(failures);
    return {
      passed: false,
      tag: "[candidate-gate]",
      reasoning: `[candidate-gate] ${detail}`,
      failures,
      entryScore: null,
      entryScorePpm: null,
    };
  }
  const entryScore = computeWeightedEntryScore(context);
  const entryScorePpm = quantizePpm(entryScore);
  const thresholdPpm = context.policy.weightedEntryScoreThresholdPpm;
  if (entryScorePpm === null || thresholdPpm === null || !(entryScorePpm > thresholdPpm)) {
    const threshold = ppmToRate(thresholdPpm) ?? Number.NaN;
    return {
      passed: false,
      tag: "[weighted-score]",
      reasoning: `[weighted-score] score ${entryScore.toFixed(3)} <= threshold ${threshold}`,
      failures,
      entryScore,
      entryScorePpm,
    };
  }
  return {
    passed: true,
    tag: null,
    reasoning: null,
    failures,
    entryScore,
    entryScorePpm,
  };
}

// ─── EXIT predicates (quantized, shared live + replay) ──────────────────────

function noExit(tag: string, confidencePpm: number): ExitGateVerdict {
  return {
    tag,
    fires: false,
    suppressedByHoldBias: false,
    confidencePpm,
    reasoning: null,
  };
}

function holdBiasSuppressed(tag: string, confidencePpm: number): ExitGateVerdict {
  return {
    tag,
    fires: false,
    suppressedByHoldBias: true,
    confidencePpm,
    reasoning: null,
  };
}

export function feeIlExitGateFlags(context: QuantizedPoolContext) {
  const { pool, position } = context;
  return {
    feesMeasured: pool.known.feesMeasured,
    mature: position === null ? false : economicExitMature(context, position),
    binUtilizationKnown: pool.known.binUtilization,
  };
}

export function economicExitMature(
  context: QuantizedPoolContext,
  position: QuantizedPositionFacts,
): boolean {
  const { policy } = context;
  if (policy.closeCosts === null || position.ageMs === null) return policy.yieldMature === true;
  return economicExitMatureAt({
    ageMs: position.ageMs,
    accruedFeesUsd: microUsdToUsd(position.cumulativeFeesMicro),
    positionSizeUsd: usdOf(position.depositedMicro),
    costs: closeCostsFromQuantized(policy.closeCosts),
    fallbackMs: policy.minYieldExitAgeMs ?? 43_200_000,
  });
}

/** Kernel decision consumed by the [volume-authenticity] EXIT predicate. */
export interface VolumeAuthExitKernelDecision {
  readonly fires: boolean;
}

/** [volume-authenticity] EXIT over quantized milli units. The Blood
 *  `volume-auth` kernel is primary; callers pass its verdict explicitly. */
export function evaluateVolumeAuthExit(
  context: QuantizedPoolContext,
  kernel: VolumeAuthExitKernelDecision,
): ExitGateVerdict {
  const tag = "volume-authenticity";
  const { pool, policy, position } = context;
  if (position === null) return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  if (!pool.known.volumeMeasured || pool.volumeAuthMilli === null) {
    return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  }
  if (policy.volumeAuthThresholdMilli === null) return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  const fires = kernel.fires;
  if (!fires) {
    return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  }
  if (policy.holdBiasEnabled && !position.outOfRange) {
    return holdBiasSuppressed(tag, CONFIDENCE_EXIT_STRONG_PPM);
  }
  const authenticity = milliToRate(pool.volumeAuthMilli) ?? Number.NaN;
  return {
    tag,
    fires: true,
    suppressedByHoldBias: false,
    confidencePpm: CONFIDENCE_EXIT_STRONG_PPM,
    reasoning: taggedExitReason(
      "volume-authenticity",
      `Volume authenticity ${authenticity.toFixed(2)} below threshold`,
    ),
  };
}

/** Kernel decision consumed by the [fee-il] EXIT predicate. The Blood
 *  `decide-guards` hold_bias kernel owns suppression; the offline replay core
 *  supplies its frozen copy. */
export interface FeeIlExitKernelDecision {
  readonly fires: boolean;
  readonly holdBiasSuppressed: boolean;
  /** True when `fires` comes from the fee/IL numeric-grid domain rejection
   *  (a protective out-of-domain fire), never a measured below-floor ratio. */
  readonly domainRejected?: boolean | undefined;
}

/** [fee-il] EXIT. Callers pass the Blood kernel verdicts (`fee-il` fire and
 *  `decide-guards` hold-bias); the offline replay core supplies its frozen
 *  copies explicitly. */
export function evaluateFeeIlExit(
  context: QuantizedPoolContext,
  kernel: FeeIlExitKernelDecision,
): ExitGateVerdict {
  const tag = "fee-il";
  const { pool } = context;
  if (context.position === null) return noExit(tag, CONFIDENCE_EXIT_FEE_IL_PPM);
  if (!kernel.fires) return noExit(tag, CONFIDENCE_EXIT_FEE_IL_PPM);
  if (kernel.holdBiasSuppressed) {
    return holdBiasSuppressed(tag, CONFIDENCE_EXIT_FEE_IL_PPM);
  }
  const ratio = ppmToRate(pool.feeIlRatioPpm) ?? Number.NaN;
  const reason =
    kernel.domainRejected === true
      ? "Fee/IL kernel numeric-grid domain rejection firing protective EXIT (model outside the integer micro-USD grid)"
      : `Fee/IL ratio ${ratio.toFixed(2)} below 0.5`;
  return {
    tag,
    fires: true,
    suppressedByHoldBias: false,
    confidencePpm: CONFIDENCE_EXIT_FEE_IL_PPM,
    reasoning: taggedExitReason("fee-il", reason),
  };
}

/** Kernel decision consumed by the [yield-regression] EXIT predicate. The
 *  Blood `decide-guards` kernel owns the eligibility, cross-multiply and
 *  hold-bias suppression; the offline replay core supplies its frozen copy. */
export interface YieldRegressionKernelDecision {
  readonly fires: boolean;
  readonly suppressedByHoldBias: boolean;
}

/** [yield-regression] EXIT over quantized percent-bps/ppm fields. */
export function evaluateYieldRegressionExit(
  context: QuantizedPoolContext,
  kernel: YieldRegressionKernelDecision,
): ExitGateVerdict {
  const tag = "yield-regression";
  if (!kernel.fires) {
    if (kernel.suppressedByHoldBias) {
      return holdBiasSuppressed(tag, CONFIDENCE_EXIT_CRITICAL_PPM);
    }
    return noExit(tag, CONFIDENCE_EXIT_CRITICAL_PPM);
  }
  const { pool, policy, position } = context;
  const currentAprBps = pool.feeAprPctBps;
  const entryAprBps = position?.entryAprPctBps ?? null;
  const regressionPpm = policy.yieldRegressionPpm;
  const currentAprPct = bpsToPercent(currentAprBps) ?? Number.NaN;
  const entryAprPct = bpsToPercent(entryAprBps) ?? Number.NaN;
  const regressionPct = ppmToRate(regressionPpm) ?? Number.NaN;
  return {
    tag,
    fires: true,
    suppressedByHoldBias: false,
    confidencePpm: CONFIDENCE_EXIT_CRITICAL_PPM,
    reasoning: `[yield-regression] APR ${currentAprPct.toFixed(0)}% < ${(regressionPct * 100).toFixed(0)}% of entry ${entryAprPct.toFixed(0)}%`,
  };
}

/** Trailing-stop fire predicate (kept exported for Lean parity tests). */
export function trailingStopFires(args: {
  readonly isLaunch: boolean;
  readonly drawdown: number;
  readonly thresholdPct: number;
  /** Breach count INCLUDING the current cycle. */
  readonly breaches: number;
  readonly requiredCycles: number;
}): boolean {
  return (
    !args.isLaunch && args.drawdown > args.thresholdPct && args.breaches >= args.requiredCycles
  );
}

/** Kernel decision consumed by the [trailing-stop] EXIT predicate. The breach
 *  counter transition and confirm predicate are the Blood `decide-guards`
 *  kernel's verdicts; the offline replay core supplies its frozen copies. */
export interface TrailingDrawdownKernelDecision {
  readonly breached: boolean;
  readonly breachCount: number;
  readonly confirmFires: boolean;
}

export interface TrailingDrawdownGuardInput {
  readonly currentValueUsd: number;
  readonly highestValueUsd: number | null;
  readonly depositedUsd: number;
  readonly trailingStopPct: number;
}

/** Project the trailing-stop guard operands for the Blood `capital` kernel
 *  (null when the verdict's own early exits already decide the position). */
export function trailingDrawdownGuardInput(
  context: QuantizedPoolContext,
): TrailingDrawdownGuardInput | null {
  const { policy, position } = context;
  if (position === null) return null;
  if (position.positionMode === "launch") return null;
  if (position.staleRead || (!position.poolStateFresh && position.valueMarkKnown !== true)) {
    return null;
  }
  const depositedUsd = usdOf(position.depositedMicro);
  const highestUsd = usdOrNull(position.highestValueMicro);
  const equityValueUsd = trailingEquityUsd({
    currentValueUsd: usdOf(position.currentValueMicro),
    cumulativeFeesClaimedUsd: microUsdToUsd(position.cumulativeFeesMicro),
    cumulativeRewardsClaimedUsd: microUsdToUsd(position.cumulativeRewardsMicro),
    depositedUsd,
    entryAmountXUsd: usdOrNull(position.entryAmountXMicro),
    entryAmountYUsd: usdOrNull(position.entryAmountYMicro),
  });
  return {
    currentValueUsd: equityValueUsd,
    highestValueUsd: highestUsd,
    depositedUsd,
    trailingStopPct: bpsToFraction(policy.trailingStopBps) ?? Number.NaN,
  };
}

/** [trailing-stop] EXIT over quantized equity/peak/bps fields. The Blood
 *  `capital` kernel verdict is required; the offline replay core supplies its
 *  frozen copy explicitly. */
export function evaluateTrailingStopExit(
  context: QuantizedPoolContext,
  kernel: TrailingDrawdownKernelDecision,
): TrailingExitGateVerdict {
  const tag = "trailing-stop";
  const { policy, position } = context;
  if (position === null) {
    return {
      ...noExit(tag, CONFIDENCE_EXIT_STRONG_PPM),
      breachCount: 0,
      requiredCycles: policy.trailingStopConfirmCycles,
    };
  }
  const prev = position.trailingBreachCount;
  const requiredCycles = policy.trailingStopConfirmCycles;
  const isLaunch = position.positionMode === "launch";
  if (isLaunch) {
    return {
      ...noExit(tag, CONFIDENCE_EXIT_STRONG_PPM),
      breachCount: prev,
      requiredCycles,
    };
  }
  // Stale / unverified mark: no breach vote and clear any prior count.
  if (position.staleRead || (!position.poolStateFresh && position.valueMarkKnown !== true)) {
    return {
      ...noExit(tag, CONFIDENCE_EXIT_STRONG_PPM),
      breachCount: 0,
      requiredCycles,
    };
  }
  const depositedUsd = usdOf(position.depositedMicro);
  const highestUsd = usdOrNull(position.highestValueMicro);
  const equityValueUsd = trailingEquityUsd({
    currentValueUsd: usdOf(position.currentValueMicro),
    cumulativeFeesClaimedUsd: microUsdToUsd(position.cumulativeFeesMicro),
    cumulativeRewardsClaimedUsd: microUsdToUsd(position.cumulativeRewardsMicro),
    depositedUsd,
    entryAmountXUsd: usdOrNull(position.entryAmountXMicro),
    entryAmountYUsd: usdOrNull(position.entryAmountYMicro),
  });
  const breachCount = kernel.breachCount;
  if (!kernel.confirmFires) {
    return {
      ...noExit(tag, CONFIDENCE_EXIT_STRONG_PPM),
      breachCount,
      requiredCycles,
    };
  }
  const { highest, drawdown } = computeTrailingDrawdown(equityValueUsd, highestUsd, depositedUsd);
  return {
    tag,
    fires: true,
    suppressedByHoldBias: false,
    confidencePpm: CONFIDENCE_EXIT_STRONG_PPM,
    reasoning: taggedExitReason(
      "trailing-stop",
      `value dropped ${(drawdown * 100).toFixed(1)}% from peak $${highest.toFixed(2)} (${breachCount}/${requiredCycles} cycles)${policy.trailingWindowSuffix}`,
    ),
    breachCount,
    requiredCycles,
  };
}

// ─── Remaining deterministic exit predicates (shared) ───────────────────────

export interface HotWindowExitVerdict {
  readonly fires: boolean;
  readonly tag:
    | "hot-window:halt"
    | "hot-window:oor"
    | "hot-window:runaway"
    | "hot-window:timebox"
    | null;
  readonly reasoning: string | null;
}

/**
 * Below-market single-sided-SOL bid exit verdict over the quantized facts
 * (halt ordering handled by the caller). Mirrors the live hot-window lane:
 * a bid opens above its own range, so the generic out-of-range rule would
 * close it before price reaches it; the geometric verdict instead holds an
 * unfilled resting bid above the band (unless a configured runaway reset
 * fires), stops a blown-through lower edge when `exitOnBelowRange`, and
 * exits a filled-and-recovered bag above the band.
 */
function hotWindowSolBidVerdict(
  context: QuantizedPoolContext,
  solBid: NonNullable<NonNullable<QuantizedPoolContext["policy"]["hotWindow"]>["solBid"]>,
): "oor" | "runaway" | null {
  const { position, pool } = context;
  if (position === null) return null;
  const lowerBinId = position.lowerBinId;
  const upperBinId = position.upperBinId;
  const activeBinId = pool.activeBinId;
  if (lowerBinId === null || upperBinId === null || activeBinId === null) return null;
  const oorSide =
    activeBinId > upperBinId ? "above" : activeBinId < lowerBinId ? "below" : undefined;
  return evaluateHotWindowSolBidExit({
    activeBinId,
    lowerBinId,
    upperBinId,
    filled: position.solBidFilled || position.cumulativeFeesMicro > 0n,
    binStep: pool.binStep ?? undefined,
    entryActiveBinId: position.entryActiveBinId,
    runawayPct: bpsToFraction(solBid.runawayPctBps) ?? undefined,
    exitOnBelowRange: solBid.exitOnBelowRange,
    oorSide,
  });
}

/** True when the position legs prove a forced single-sided-Y deposit. */
function isSingleSidedYPosition(position: QuantizedPositionFacts): boolean {
  return (
    entryDepositModeFromLegs(
      usdOrNull(position.entryAmountXMicro),
      usdOrNull(position.entryAmountYMicro),
    ) === "single-sided-y"
  );
}

/** Hot-window EXIT overlay over the quantized context (halt > oor > timebox,
 *  the `evaluateHotWindowExit` order). Shared by `decidePool` and the
 *  hot-window `StrategyLane` adapter. */
// oxlint-disable-next-line complexity -- halt/oor/timebox ordering with non-finite age fail-closed.
export function evaluateHotWindowExitVerdict(context: QuantizedPoolContext): HotWindowExitVerdict {
  const { position, policy } = context;
  const hot = policy.hotWindow;
  if (position === null || hot === null || position.positionMode !== "hot-window") {
    return { fires: false, tag: null, reasoning: null };
  }
  const ageMs = position.ageMs ?? Number.NaN;
  const holdMaxMs = hot.holdMaxMs ?? Number.NaN;
  const solBid =
    hot.solBid !== null && isSingleSidedYPosition(position)
      ? hotWindowSolBidVerdict(context, hot.solBid)
      : undefined;
  let reason: "halt" | "oor" | "runaway" | "timebox";
  if (hot.halted) reason = "halt";
  else if (solBid !== undefined) {
    if (solBid === null) {
      if (!Number.isFinite(ageMs) || ageMs >= holdMaxMs) reason = "timebox";
      else return { fires: false, tag: null, reasoning: null };
    } else {
      reason = solBid;
    }
  } else if (position.outOfRange) reason = "oor";
  else if (!Number.isFinite(ageMs) || ageMs >= holdMaxMs) reason = "timebox";
  else return { fires: false, tag: null, reasoning: null };
  const tag = `hot-window:${reason}` as const;
  const ageMin = Number.isFinite(ageMs) ? (ageMs / 60_000).toFixed(0) : "?";
  return {
    fires: true,
    tag,
    reasoning: taggedExitReason(
      tag,
      `${position.positionPubKey} (halted=${hot.halted}, age ${ageMin}m, hold ${(holdMaxMs / 60_000).toFixed(0)}m)`,
    ),
  };
}

export type { EnterGateReject };
