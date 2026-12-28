/**
 * Unified pure `decidePool` core over `QuantizedPoolContext` (#889 Slice 1).
 *
 * One pure value-in → value-out kernel shared by:
 *   - offline replay/backtest (`evaluateReplayPool` in `evaluate-pool.ts`),
 *   - live evaluation (`live-evaluate-pool.ts` / `live-entry-gates.ts` /
 *     `live-exit-evaluation.ts`) for the covered slice below.
 *
 * Covered slice (Slice 1 — normal + hot-window lanes, launch position-mode
 * exit flags):
 *   - ENTER ordering: [ta-gate] → [drift-gate] → [fee-il-gate] →
 *     [candidate-gate] (fee/IL ×1.5, volume-auth inclusive floor, bin
 *     utilization, TVL) → [weighted-score] → entry-size floor → allocation
 *     headroom cap → [min-ticket] → [expected-profit].
 *   - EXIT ordering: hot-window → [position-loss-cap] → [ta-exhaustion] →
 *     IL dominance → [volume-authenticity] → [fee-decay] → [fee-il] →
 *     [yield-regression] → [trailing-stop], with the live confidence ladder
 *     and trailing breach-counter transition (short-circuit leaves the counter
 *     untouched).
 *   - HOLD: no risk gates (risk verdict skipped, matching live).
 *   - Risk/accounting: `evaluateRisk` over the quantized account facts;
 *     EXIT always approved, ENTER rejected/adjusted by the shared risk chain.
 *
 * NOT unified in Slice 1 (explicit remaining work): live lifecycle exits
 * (launch/fallen-angel/TP/support-range), bonus-stage, fee-death, W15
 * depeg/drain, stale-read forced exits, RWA market-hours, TVL-drop, age/
 * starvation, volatility/rebalance Phase 2, all ENTER lane ladders/rotation/
 * scale-in/chase-up, and `systemone` advisory persistence. Those keep their
 * existing live paths and are listed in docs/architecture-evolution-slice1.md.
 */
import { replayTrailingDrawdownBreached } from "../capital-exit-replay.js";
import { ENTRY_SIZE_CAP_USD } from "../entry-sizing.js";
import {
  computeEntrySizeUsd,
  dynamicMaxEntrySizeUsd,
  dynamicMinEntrySizeUsd,
} from "../entry-sizing.js";
import { taggedExitReason } from "../exit-reason.js";
import { describeFeeDecayExit, isFeeDecayNormalLane } from "../fee-decay-exit.js";
import { replayFeeDecayFires } from "../fee-decay-replay.js";
import {
  replayFeeIlCandidatePasses,
  replayFeeIlEnterBlocked,
  replayFeeIlExitFires,
} from "../fee-il-replay.js";
import { expectedEnterProfitUsd } from "../fee-capture.js";
import { usdBelowUsdThreshold } from "../fixed-usd.js";
import type { CloseCostKnobs } from "../hold-policy.js";
import { economicExitMatureAt } from "../hold-policy-replay.js";
import { positionLossCapReasoning } from "../position-loss-cap.js";
import { evaluateRisk, type RiskConfig } from "../risk-service.js";
import {
  entryConfidenceForMetrics,
  evaluateCandidateGates,
  formatCandidateGateFailures,
  weightedEntryScore,
  type CandidateGateFailure,
  type CandidateGateKernelDecisions,
} from "../strategy-service.js";
import { taExhaustionReasoning } from "../ta-exhaustion.js";
import {
  replayTaExhaustionLabel,
  replayTaExhaustionNetPnlUsd,
  replayTaExhaustionVote,
} from "../ta-exhaustion-replay.js";
import {
  replayTaExhaustionEffectiveMinNetUsd,
  replayTaExhaustionPnlGateSatisfied,
} from "../ta-profit-floor-replay.js";
import {
  type ActionType,
  type AgentDecision,
  type BinArray,
  type PoolMetrics,
  type PoolState,
  type SignalWeights,
} from "../types.js";
import { computeTrailingDrawdown, trailingEquityUsd } from "./launch-helpers.js";
import { driftGateRejectedFromFacts } from "../pool-facts.js";
import {
  bpsToFraction,
  bpsToPercent,
  milliToRate,
  ppmToRate,
  priceFixedToUsd,
  quantizeMicroUsd,
  quantizePpm,
  type QuantizedAccountFacts,
  type QuantizedCloseCosts,
  type QuantizedDecisionPolicy,
  type QuantizedPoolContext,
  type QuantizedPoolFacts,
  type QuantizedPositionFacts,
} from "./quantized-pool-context.js";
import { microUsdToUsd } from "../fixed-usd.js";
import type { RiskContext } from "../services.js";

const CONFIDENCE_EXIT_CRITICAL_PPM = 1_000_000;
const CONFIDENCE_EXIT_STRONG_PPM = 800_000;
const CONFIDENCE_EXIT_FEE_IL_PPM = 750_000;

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

interface EconomicExitVerdicts {
  readonly volumeAuth: ExitGateVerdict;
  readonly feeDecay: ExitGateVerdict;
  readonly feeIl: ExitGateVerdict;
  readonly yieldRegression: ExitGateVerdict;
  readonly trailing: TrailingExitGateVerdict;
  readonly fired: ExitGateVerdict | null;
  readonly trailingBreachCount: number;
}

interface DecidePoolExitSummary {
  readonly hotReason: string | null;
  readonly lossCapReason: string | null;
  readonly taReason: string | null;
  readonly ilDominanceReason: string | null;
  readonly volumeAuthReason: string | null;
  readonly feeDecayReason: string | null;
  readonly feeIlReason: string | null;
  readonly yieldReason: string | null;
  readonly trailingReason: string | null;
  readonly exitConfidencePpm: number | null;
  readonly trailingBreachCount: number;
}

export interface DecidePoolResult {
  readonly action: ActionType;
  readonly confidencePpm: number | null;
  readonly reasoning: string;
  readonly positionSizeMicro: bigint | null;
  readonly riskApproved: boolean;
  readonly riskReason: string;
  readonly adjustedSizeMicro: bigint | null;
  readonly trailingBreachCount: number;
  readonly rejectTag: string | null;
  readonly exit: DecidePoolExitSummary;
  readonly enter: EnterCandidateVerdict;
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

/** [fee-il-gate] hard ENTER floor. Live callers pass the Blood kernel verdict
 *  (`kernelBlocked`); the synchronous replay core evaluates the frozen integer
 *  model. A measured ratio with no integer model fails closed. */
export function feeIlEnterFloorRejected(
  context: QuantizedPoolContext,
  kernelBlocked?: boolean,
): boolean {
  const { pool, policy } = context;
  if (!policy.ilProtectionEnabled) return false;
  if (!pool.known.feesMeasured || pool.feeIlRatioPpm === null) return false;
  if (policy.feeIlHardFloorPpm === null) return false;
  if (kernelBlocked !== undefined) return kernelBlocked;
  if (pool.feeIlModel === null) return true;
  return replayFeeIlEnterBlocked(
    pool.feeIlModel,
    { feesMeasured: true, ilProtectionEnabled: true },
    BigInt(policy.feeIlHardFloorPpm) * 1000n,
  );
}

/** [drift-gate] bps drift floor over the venue-normalized PoolFacts. */
export function driftEnterGateRejected(context: QuantizedPoolContext): boolean {
  const { pool, policy } = context;
  return driftGateRejectedFromFacts(pool.facts, policy.maxNegativeDriftBins);
}

// oxlint-disable-next-line complexity -- candidate gate argument projection onto the shared quantized oracle.
function candidateGateFailures(
  pool: QuantizedPoolFacts,
  policy: QuantizedDecisionPolicy,
  kernel?: CandidateGateKernelDecisions,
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
    { ...kernel, feeIlPasses: feeIlCandidateLegPasses(pool, policy, kernel?.feeIlPasses) },
  );
  return verdict.failures;
}

function feeIlCandidateLegPasses(
  pool: QuantizedPoolFacts,
  policy: QuantizedDecisionPolicy,
  kernelPasses: boolean | undefined,
): boolean | undefined {
  if (kernelPasses !== undefined) return kernelPasses;
  if (!pool.known.feesMeasured) return true;
  if (pool.feeIlModel === null || policy.minFeeIlRatioPpm === null) return false;
  return replayFeeIlCandidatePasses(pool.feeIlModel, true, BigInt(policy.minFeeIlRatioPpm) * 1500n);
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
 * drift / fee-IL hard floor) run before this in both callers.
 */
export function evaluateEnterCandidateVerdict(
  context: QuantizedPoolContext,
  kernel?: CandidateGateKernelDecisions,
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

function holdBiasInRangeNonUnderwater(
  position: QuantizedPositionFacts,
  policy: QuantizedDecisionPolicy,
): boolean {
  if (!policy.holdBiasEnabled || position.outOfRange) return false;
  if (position.currentValueMicro === null || position.depositedMicro === null) return false;
  // current >= deposited × 0.9  ⇔  10 × current >= 9 × deposited.
  return position.currentValueMicro * 10n >= position.depositedMicro * 9n;
}

export function feeIlExitGateFlags(context: QuantizedPoolContext) {
  const { pool, position } = context;
  return {
    feesMeasured: pool.known.feesMeasured,
    mature: position === null ? false : economicExitMature(context, position),
    binUtilizationKnown: pool.known.binUtilization,
  };
}

function economicExitMature(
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
 *  `volume-auth` kernel is primary; the synchronous (replay) fallback compares
 *  the exact milli rates against the projected threshold. */
// oxlint-disable-next-line complexity -- optional primary kernel decision adds one branch.
export function evaluateVolumeAuthExit(
  context: QuantizedPoolContext,
  kernel?: VolumeAuthExitKernelDecision,
): ExitGateVerdict {
  const tag = "volume-authenticity";
  const { pool, policy, position } = context;
  if (position === null) return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  if (!pool.known.volumeMeasured || pool.volumeAuthMilli === null) {
    return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  }
  if (policy.volumeAuthThresholdMilli === null) return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  const fires =
    kernel !== undefined
      ? kernel.fires
      : (milliToRate(pool.volumeAuthMilli) ?? Number.NaN) <
        (milliToRate(policy.volumeAuthThresholdMilli) ?? Number.NaN);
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

/** [fee-decay] normal-lane 1h-fee decay EXIT over quantized micro/ppm inputs. */
// oxlint-disable-next-line complexity -- quantized fee-decay input projection onto the shared predicate.
function evaluateFeeDecayExit(context: QuantizedPoolContext): ExitGateVerdict {
  const tag = "fee-decay";
  const { policy, position } = context;
  if (position === null) return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  if (!policy.feeDecayExitEnabled) return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  const currentFees1hUsd = usdOrNull(position.feeDecayCurrentFees1hMicro);
  const peakFees1hUsd = usdOrNull(position.feeDecayPeakFees1hMicro);
  const decayPct = ppmToRate(policy.feeDecayExitPpm) ?? Number.NaN;
  const ageMs = position.ageMs ?? Number.NaN;
  const nonUnderwater =
    position.currentValueMicro !== null &&
    position.depositedMicro !== null &&
    position.currentValueMicro * 10n >= position.depositedMicro * 9n;
  const fires = replayFeeDecayFires({
    enabled: true,
    normalLane: isFeeDecayNormalLane(position.positionMode),
    ageMs,
    minAgeMs: policy.feeDecayExitMinAgeMs ?? Number.NaN,
    decayPct,
    currentFees1hUsd,
    peakFees1hUsd,
    holdBiasEnabled: policy.holdBiasEnabled,
    inRange: !position.outOfRange,
    nonUnderwater,
  });
  if (!fires || currentFees1hUsd === null || peakFees1hUsd === null) {
    return noExit(tag, CONFIDENCE_EXIT_STRONG_PPM);
  }
  return {
    tag,
    fires: true,
    suppressedByHoldBias: false,
    confidencePpm: CONFIDENCE_EXIT_STRONG_PPM,
    reasoning: taggedExitReason(
      "fee-decay",
      describeFeeDecayExit({
        currentFees1hUsd,
        peakFees1hUsd,
        decayPct,
        ageMs: Number.isFinite(ageMs) ? ageMs : 0,
      }),
    ),
  };
}

/** [fee-il] EXIT. Live callers pass the Blood kernel verdict (`kernelFires`);
 *  the synchronous replay core evaluates the frozen integer model (a missing
 *  model fails safe — never exit). */
export function evaluateFeeIlExit(
  context: QuantizedPoolContext,
  kernelFires?: boolean,
): ExitGateVerdict {
  const tag = "fee-il";
  const { pool, policy, position } = context;
  if (position === null) return noExit(tag, CONFIDENCE_EXIT_FEE_IL_PPM);
  const mature = economicExitMature(context, position);
  const fires =
    kernelFires ??
    (pool.feeIlModel === null
      ? false
      : replayFeeIlExitFires(pool.feeIlModel, {
          feesMeasured: pool.known.feesMeasured,
          mature,
          binUtilizationKnown: pool.known.binUtilization,
        }));
  if (!fires) return noExit(tag, CONFIDENCE_EXIT_FEE_IL_PPM);
  if (holdBiasInRangeNonUnderwater(position, policy)) {
    return holdBiasSuppressed(tag, CONFIDENCE_EXIT_FEE_IL_PPM);
  }
  const ratio = ppmToRate(pool.feeIlRatioPpm) ?? Number.NaN;
  return {
    tag,
    fires: true,
    suppressedByHoldBias: false,
    confidencePpm: CONFIDENCE_EXIT_FEE_IL_PPM,
    reasoning: taggedExitReason("fee-il", `Fee/IL ratio ${ratio.toFixed(2)} below 0.5`),
  };
}

/** [yield-regression] EXIT over quantized percent-bps/ppm fields. */
// oxlint-disable-next-line complexity -- yield-regression guard/compare ladder over quantized fields.
export function evaluateYieldRegressionExit(context: QuantizedPoolContext): ExitGateVerdict {
  const tag = "yield-regression";
  const { pool, policy, position } = context;
  if (position === null) return noExit(tag, CONFIDENCE_EXIT_CRITICAL_PPM);
  if (!economicExitMature(context, position)) return noExit(tag, CONFIDENCE_EXIT_CRITICAL_PPM);
  if (position.positionMode === "launch") return noExit(tag, CONFIDENCE_EXIT_CRITICAL_PPM);
  if (pool.statsSource !== "datapi") return noExit(tag, CONFIDENCE_EXIT_CRITICAL_PPM);
  const currentAprBps = pool.feeAprPctBps;
  const entryAprBps = position.entryAprPctBps;
  const regressionPpm = policy.yieldRegressionPpm;
  if (
    currentAprBps === null ||
    currentAprBps <= 0 ||
    entryAprBps === null ||
    entryAprBps <= 0 ||
    regressionPpm === null
  ) {
    return noExit(tag, CONFIDENCE_EXIT_CRITICAL_PPM);
  }
  // current < entry × regression ⇔ currentBps × 1e6 < entryBps × regressionPpm.
  const fires = currentAprBps * 1_000_000 < entryAprBps * regressionPpm;
  if (!fires) return noExit(tag, CONFIDENCE_EXIT_CRITICAL_PPM);
  if (holdBiasInRangeNonUnderwater(position, policy)) {
    return holdBiasSuppressed(tag, CONFIDENCE_EXIT_CRITICAL_PPM);
  }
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

/** Counter transition (Bend `next_breach_count`): breach increments, recovery
 *  resets. Launch positions pass through untouched. */
export function nextTrailingBreachCount(
  isLaunch: boolean,
  breached: boolean,
  previous: number,
): number {
  if (isLaunch) return previous;
  return breached ? previous + 1 : 0;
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

/** Kernel decision consumed by the [trailing-stop] EXIT predicate. */
export interface TrailingDrawdownKernelDecision {
  readonly breached: boolean;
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

/** [trailing-stop] EXIT over quantized equity/peak/bps fields. */
// oxlint-disable-next-line complexity -- optional primary kernel decision adds one branch around the replay predicate.
export function evaluateTrailingStopExit(
  context: QuantizedPoolContext,
  kernel?: TrailingDrawdownKernelDecision,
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
  const thresholdPct = bpsToFraction(policy.trailingStopBps) ?? Number.NaN;
  const breached =
    kernel?.breached ??
    replayTrailingDrawdownBreached({
      currentValueUsd: equityValueUsd,
      highestValueUsd: highestUsd,
      depositedUsd,
      trailingStopPct: thresholdPct,
    });
  const breachCount = nextTrailingBreachCount(isLaunch, breached, prev);
  if (!breached || breachCount < requiredCycles) {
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

/** Ordered normal-lane economic exit chain (volume-auth → fee-decay →
 *  fee-IL → yield-regression → trailing), short-circuiting so the trailing
 *  counter transitions only when trailing is actually reached. */
// oxlint-disable-next-line complexity -- ordered short-circuit exit chain over quantized verdicts.
function evaluateEconomicExitChain(context: QuantizedPoolContext): EconomicExitVerdicts {
  const position = context.position;
  const prevBreach = position?.trailingBreachCount ?? 0;
  const volumeAuth = evaluateVolumeAuthExit(context);
  const feeDecay = volumeAuth.fires
    ? noExit("fee-decay", CONFIDENCE_EXIT_STRONG_PPM)
    : evaluateFeeDecayExit(context);
  const feeIl =
    volumeAuth.fires || feeDecay.fires
      ? noExit("fee-il", CONFIDENCE_EXIT_FEE_IL_PPM)
      : evaluateFeeIlExit(context);
  const yieldRegression =
    volumeAuth.fires || feeDecay.fires || feeIl.fires
      ? noExit("yield-regression", CONFIDENCE_EXIT_CRITICAL_PPM)
      : evaluateYieldRegressionExit(context);
  const trailingReached = !(
    volumeAuth.fires ||
    feeDecay.fires ||
    feeIl.fires ||
    yieldRegression.fires
  );
  const trailing: TrailingExitGateVerdict = trailingReached
    ? evaluateTrailingStopExit(context)
    : {
        ...noExit("trailing-stop", CONFIDENCE_EXIT_STRONG_PPM),
        breachCount: prevBreach,
        requiredCycles: context.policy.trailingStopConfirmCycles,
      };
  const fired =
    [volumeAuth, feeDecay, feeIl, yieldRegression, trailing].find((v) => v.fires) ?? null;
  return {
    volumeAuth,
    feeDecay,
    feeIl,
    yieldRegression,
    trailing,
    fired,
    trailingBreachCount: trailingReached ? trailing.breachCount : prevBreach,
  };
}

// ─── Remaining deterministic exit predicates (replay chain) ─────────────────

export interface HotWindowExitVerdict {
  readonly fires: boolean;
  readonly tag: "hot-window:halt" | "hot-window:oor" | "hot-window:timebox" | null;
  readonly reasoning: string | null;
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
  let reason: "halt" | "oor" | "timebox";
  if (hot.halted) reason = "halt";
  else if (position.outOfRange) reason = "oor";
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

function resolveHotWindowReason(context: QuantizedPoolContext): string | null {
  return evaluateHotWindowExitVerdict(context).reasoning;
}

function resolveLossCapReason(context: QuantizedPoolContext): string | null {
  const { position, policy } = context;
  if (position === null || policy.maxPositionLossBps === null) return null;
  const floorBps = Math.min(policy.maxPositionLossBps, 10_000);
  if (floorBps <= 0) return null;
  if (
    position.depositedMicro === null ||
    position.depositedMicro <= 0n ||
    position.currentValueMicro === null ||
    position.cumulativeFeesMicro < 0n ||
    position.cumulativeRewardsMicro < 0n
  ) {
    return null;
  }
  const pnlMicro =
    position.currentValueMicro +
    position.cumulativeFeesMicro +
    position.cumulativeRewardsMicro -
    position.depositedMicro;
  // pnl <= -(deposited × floorBps / 10000)  ⇔  pnl × 10000 <= -deposited × floorBps.
  if (pnlMicro * 10_000n > -position.depositedMicro * BigInt(floorBps)) return null;
  return positionLossCapReasoning({
    depositedUsd: microUsdToUsd(position.depositedMicro),
    currentValueUsd: microUsdToUsd(position.currentValueMicro),
    cumulativeFeesClaimedUsd: microUsdToUsd(position.cumulativeFeesMicro),
    cumulativeRewardsClaimedUsd: microUsdToUsd(position.cumulativeRewardsMicro),
    maxLossPct: floorBps / 10_000,
  });
}

function decodeTaPolicy(taPolicy: NonNullable<QuantizedDecisionPolicy["taPolicy"]>): Parameters<
  typeof replayTaExhaustionEffectiveMinNetUsd
>[0] & {
  readonly enabled: boolean;
  readonly rsiThreshold: number;
  readonly minHoldMs: number;
} {
  return {
    enabled: taPolicy.enabled,
    rsiThreshold: ppmToRate(taPolicy.rsiThresholdPpm) ?? Number.NaN,
    minHoldMs: taPolicy.minHoldMs ?? 0,
    minNetUsd: taPolicy.minNetMicro !== null ? microUsdToUsd(taPolicy.minNetMicro) : 0,
    minNetPct: ppmToRate(taPolicy.minNetPctPpm) ?? 0,
  };
}

function effectiveTaMinNetUsd(
  context: QuantizedPoolContext,
  taPolicy: Parameters<typeof replayTaExhaustionEffectiveMinNetUsd>[0],
): number {
  const depositedMicro = context.position?.depositedMicro ?? null;
  const depositedUsd = depositedMicro === null ? undefined : microUsdToUsd(depositedMicro);
  return replayTaExhaustionEffectiveMinNetUsd(taPolicy, depositedUsd);
}

function resolveTaExitReason(context: QuantizedPoolContext): string | null {
  const { position, policy } = context;
  if (position === null) return null;
  if (position.taClosesFixed === null || policy.taPolicy === null || position.ageMs === null) {
    return null;
  }
  const closes = position.taClosesFixed.map((close) => priceFixedToUsd(close));
  const ageMs = position.ageMs;
  const taPolicy = decodeTaPolicy(policy.taPolicy);
  const vote = replayTaExhaustionVote({ closes, ageMs, policy: taPolicy });
  if (vote === null) return null;
  const netPnlUsd = replayTaNetPnlUsd(context, ageMs);
  if (!replayTaExhaustionPnlGateSatisfied(netPnlUsd, effectiveTaMinNetUsd(context, taPolicy))) {
    return null;
  }
  return taExhaustionReasoning(vote, netPnlUsd, replayTaExhaustionLabel(netPnlUsd));
}

// oxlint-disable-next-line complexity -- TA projection branches on projection-cost/close-cost presence.
function replayTaNetPnlUsd(context: QuantizedPoolContext, ageMs: number): number {
  const { position, policy } = context;
  if (position === null) return Number.NaN;
  const currentMicro = position.currentValueMicro;
  const depositedMicro = position.depositedMicro;
  if (currentMicro === null || depositedMicro === null) return Number.NaN;
  const rebalanceMicro = policy.taRebalanceCostsMicro ?? 0n;
  if (policy.taProjectionCloseCostMicro !== null) {
    const grossMicro =
      currentMicro +
      position.cumulativeFeesMicro +
      position.cumulativeRewardsMicro -
      depositedMicro -
      rebalanceMicro;
    const netMicro = grossMicro - policy.taProjectionCloseCostMicro;
    return microUsdToUsd(netMicro);
  }
  const closeCosts = policy.taCloseCosts;
  return replayTaExhaustionNetPnlUsd({
    depositedUsd: microUsdToUsd(depositedMicro),
    currentValueUsd: microUsdToUsd(currentMicro),
    cumulativeFeesClaimedUsd: microUsdToUsd(position.cumulativeFeesMicro),
    cumulativeRewardsClaimedUsd: microUsdToUsd(position.cumulativeRewardsMicro),
    pendingFeesUsd: 0,
    pendingRewardsUsd: 0,
    rebalanceCostsUsd: microUsdToUsd(rebalanceMicro),
    markKnown: true,
    entryOverheadKnown: true,
    transferFeeKnown: true,
    ageMs,
    paperTrading: true,
    swapCostPct: closeCosts ? (bpsToFraction(closeCosts.swapCostPctBps) ?? undefined) : undefined,
    harvestCostUsd: closeCosts ? (usdOrNull(closeCosts.harvestCostMicro) ?? undefined) : undefined,
    conversionCostPct: closeCosts
      ? (bpsToFraction(closeCosts.conversionCostPctBps) ?? undefined)
      : undefined,
    txCostUsd: closeCosts ? (usdOrNull(closeCosts.txCostMicro) ?? undefined) : undefined,
  });
}

// oxlint-disable-next-line complexity -- IL-dominance quantized guard ladder.
function resolveIlDominanceReason(context: QuantizedPoolContext): string | null {
  const { position, policy } = context;
  if (!policy.ilProtectionEnabled || position === null) return null;
  if (!position.outOfRange) return null;
  if (
    position.hodlValueMicro === null ||
    position.currentValueMicro === null ||
    position.currentValueMicro < 0n
  ) {
    return null;
  }
  const factorPpm = policy.ilDominanceExitFactorPpm;
  const minMicro = policy.ilDominanceMinMicro;
  if (factorPpm === null || minMicro === null) return null;
  const ilMicro = position.hodlValueMicro - position.currentValueMicro;
  const feesMicro = position.cumulativeFeesMicro;
  // il > fees × factor  ⇔  ilMicro × 1e6 > feesMicro × factorPpm.
  if (ilMicro > 0n && ilMicro * 1_000_000n > feesMicro * BigInt(factorPpm) && ilMicro > minMicro) {
    const ilUsd = microUsdToUsd(ilMicro);
    const feesUsd = microUsdToUsd(feesMicro);
    const factor = ppmToRate(factorPpm) ?? Number.NaN;
    return `IL dominance: $${ilUsd.toFixed(2)} IL exceeds ${factor}× cumulative fees ($${feesUsd.toFixed(2)}) while out of range`;
  }
  return null;
}

// ─── ENTER sizing + gates (replay semantics) ────────────────────────────────

function replayMaxEntrySizeUsd(context: QuantizedPoolContext): number | undefined {
  const { policy, account } = context;
  if (policy.maxEntrySizeMicro === null && policy.maxEntrySizePctBps === null) return undefined;
  return dynamicMaxEntrySizeUsd({
    equityUsd: usdOf(account.portfolioValueMicro),
    maxEntrySizeUsd:
      policy.maxEntrySizeMicro !== null
        ? microUsdToUsd(policy.maxEntrySizeMicro)
        : ENTRY_SIZE_CAP_USD,
    maxEntrySizePct: bpsToFraction(policy.maxEntrySizePctBps),
  });
}

interface ReplayEntrySize {
  readonly sizeMicro: bigint | null;
  readonly reject: EnterGateReject | null;
}

function replayEntrySize(context: QuantizedPoolContext): ReplayEntrySize {
  const { policy, account } = context;
  const walletMicro = account.walletBalanceMicro;
  const proposedMicro = account.proposedSizeMicro;
  const maxUsd = replayMaxEntrySizeUsd(context);
  let rawSizeUsd: number;
  if (walletMicro === null) {
    rawSizeUsd = usdOf(proposedMicro);
  } else {
    rawSizeUsd = computeEntrySizeUsd({
      walletBalanceUsd: microUsdToUsd(walletMicro),
      tvlUsd: usdOf(context.pool.tvlMicro),
      maxSizeUsd: maxUsd,
      floorUsd:
        policy.entrySizeFloorMicro !== null ? microUsdToUsd(policy.entrySizeFloorMicro) : undefined,
    });
  }
  const sizeUsd = maxUsd !== undefined ? Math.min(rawSizeUsd, maxUsd) : rawSizeUsd;
  const sizeMicro = quantizeMicroUsd(sizeUsd);
  if (walletMicro !== null) {
    const floorUsd =
      policy.entrySizeFloorMicro !== null ? microUsdToUsd(policy.entrySizeFloorMicro) : 10;
    if (usdBelowUsdThreshold(sizeUsd, undefined, floorUsd)) {
      return {
        sizeMicro,
        reject: {
          tag: "[entry-size]",
          reasoning: `[entry-size] proposed $${sizeUsd.toFixed(2)} < floor $${floorUsd}`,
        },
      };
    }
  }
  return { sizeMicro, reject: null };
}

function replayMinTicketReject(
  context: QuantizedPoolContext,
  proposedSizeUsd: number,
): EnterGateReject | null {
  const { policy, account } = context;
  const equityUsd = usdOf(account.portfolioValueMicro);
  const minEntrySizeUsd =
    policy.minEntrySizeMicro !== null ? microUsdToUsd(policy.minEntrySizeMicro) : undefined;
  const minEntrySizePct = bpsToFraction(policy.minEntrySizePctBps) ?? undefined;
  const effectiveMin = dynamicMinEntrySizeUsd({
    equityUsd,
    minEntrySizeUsd,
    minEntrySizePct,
  });
  return proposedSizeUsd > 0 && usdBelowUsdThreshold(proposedSizeUsd, undefined, effectiveMin)
    ? {
        tag: "[min-ticket]",
        reasoning: `[min-ticket] proposed $${proposedSizeUsd.toFixed(2)} < minimum ticket $${effectiveMin.toFixed(2)} — skipped, not raised`,
      }
    : null;
}

// oxlint-disable-next-line complexity -- expected-profit input projection + quantized gate.
function resolveExpectedProfitReject(
  context: QuantizedPoolContext,
  proposedSizeUsd: number,
): EnterGateReject | null {
  const ep = context.policy.expectedProfit;
  if (ep === null) return null;
  const dailyFeesUsd = usdOrNull(ep.dailyFeesMicro);
  if (dailyFeesUsd === null || !(proposedSizeUsd > 0)) return null;
  const holdingDays = ppmToRate(ep.holdingDaysPpm) ?? Number.NaN;
  const expected = expectedEnterProfitUsd({
    dailyFeesUsd,
    positionSizeUsd: proposedSizeUsd,
    poolTvlUsd: usdOf(context.pool.tvlMicro),
    rangeHalfWidthBins: ep.rangeHalfWidthBins ?? Number.NaN,
    binStep: context.pool.binStep ?? Number.NaN,
    volatilityStddev: ppmToRate(ep.volatilityStddevPpm) ?? Number.NaN,
    holdingDays,
    swapCostPct: bpsToFraction(ep.swapCostPctBps) ?? undefined,
    harvestCostUsd: usdOrNull(ep.harvestCostMicro) ?? undefined,
    conversionCostPct: bpsToFraction(ep.conversionCostPctBps) ?? undefined,
    txCostUsd: usdOrNull(ep.txCostMicro) ?? undefined,
    timeInRangePct: bpsToFraction(ep.timeInRangePctBps) ?? Number.NaN,
  });
  const minNetUsd = ep.minNetMicro !== null ? microUsdToUsd(ep.minNetMicro) : 0;
  if (expected === null || expected > minNetUsd) return null;
  return {
    tag: "[expected-profit]",
    reasoning: `[expected-profit] expected net $${expected.toFixed(2)} over ${(holdingDays * 24).toFixed(1)}h holding period (stable fees $${dailyFeesUsd.toFixed(2)}/day, size $${proposedSizeUsd.toFixed(0)}) — fees do not cover entry/exit costs`,
  };
}

function resolvePreCandidateGateReject(context: QuantizedPoolContext): EnterGateReject | null {
  const { pool, policy } = context;
  if (policy.taEnterBlocked) {
    return {
      tag: "[ta-gate]",
      reasoning: "[ta-gate] extended top or broken support — no momentum entry",
    };
  }
  const netDriftBins = pool.netDriftBins ?? 0;
  if (driftEnterGateRejected(context)) {
    return {
      tag: "[drift-gate]",
      reasoning: `[drift-gate] net drift ${netDriftBins} bins below floor — falling price, no momentum entry`,
    };
  }
  if (feeIlEnterFloorRejected(context)) {
    const ratio = ppmToRate(pool.feeIlRatioPpm) ?? Number.NaN;
    const minimum = ppmToRate(policy.feeIlHardFloorPpm) ?? Number.NaN;
    return {
      tag: "[fee-il-gate]",
      reasoning: `[fee-il-gate] Fee/IL ratio ${ratio.toFixed(2)} below minimum ${minimum}`,
    };
  }
  return null;
}

interface PreparedEnter {
  readonly confidencePpm: number | null;
  readonly proposedSizeMicro: bigint | null;
  readonly reject: EnterGateReject | null;
  readonly candidate: EnterCandidateVerdict;
}

// oxlint-disable-next-line complexity -- ENTER sizing/gate preparation sequence.
function prepareEnter(context: QuantizedPoolContext): PreparedEnter {
  const metrics = metricsView(context.pool);
  const confidence = entryConfidenceForMetrics(metrics, {
    referenceBins: context.policy.momentumReferenceBins ?? 20,
    confBoost: ppmToRate(context.policy.momentumConfBoostPpm) ?? Number.NaN,
  });
  const confidencePpm = quantizePpm(confidence);
  const candidate = evaluateEnterCandidateVerdict(context);
  const preGateReject = resolvePreCandidateGateReject(context);
  if (preGateReject !== null) {
    return {
      confidencePpm,
      proposedSizeMicro: context.account.proposedSizeMicro,
      reject: preGateReject,
      candidate,
    };
  }
  if (!candidate.passed) {
    return {
      confidencePpm,
      proposedSizeMicro: context.account.proposedSizeMicro,
      reject: {
        tag: candidate.tag ?? "[candidate-gate]",
        reasoning: candidate.reasoning ?? "",
      },
      candidate,
    };
  }
  const sized = replayEntrySize(context);
  if (sized.reject !== null) {
    return {
      confidencePpm,
      proposedSizeMicro: sized.sizeMicro,
      reject: sized.reject,
      candidate,
    };
  }
  // Allocation basis: expected-profit prices the CAPPED deposit, not the
  // pre-allocation proposal.
  const portfolioUsd = usdOf(context.account.portfolioValueMicro);
  const allocPct = bpsToFraction(context.policy.risk.maxPerPoolAllocationBps) ?? Number.NaN;
  const exposureUsd = usdOf(context.account.poolExposureMicro);
  const headroomUsd = Math.max(portfolioUsd * allocPct - exposureUsd, 0);
  const sizedUsd = sized.sizeMicro !== null ? microUsdToUsd(sized.sizeMicro) : Number.NaN;
  const proposedSizeUsd = Math.min(sizedUsd, headroomUsd);
  const proposedSizeMicro = quantizeMicroUsd(proposedSizeUsd);
  const minTicketReject = replayMinTicketReject(context, proposedSizeUsd);
  if (minTicketReject !== null) {
    return { confidencePpm, proposedSizeMicro, reject: minTicketReject, candidate };
  }
  const profitReject = resolveExpectedProfitReject(context, proposedSizeUsd);
  if (profitReject !== null) {
    return { confidencePpm, proposedSizeMicro, reject: profitReject, candidate };
  }
  return { confidencePpm, proposedSizeMicro, reject: null, candidate };
}

// ─── Exit context assembly ──────────────────────────────────────────────────

interface ResolvedExitContext {
  readonly summary: DecidePoolExitSummary;
  readonly action: ActionType;
  readonly hotWindowOwnsPool: boolean;
}

function emptyExitSummary(trailingBreachCount: number): DecidePoolExitSummary {
  return {
    hotReason: null,
    lossCapReason: null,
    taReason: null,
    ilDominanceReason: null,
    volumeAuthReason: null,
    feeDecayReason: null,
    feeIlReason: null,
    yieldReason: null,
    trailingReason: null,
    exitConfidencePpm: null,
    trailingBreachCount,
  };
}

// oxlint-disable-next-line complexity -- ordered exit-context resolution across hot-window/deterministic/economic chains.
function resolveExitContext(context: QuantizedPoolContext): ResolvedExitContext {
  const position = context.position;
  if (position === null) {
    return {
      summary: emptyExitSummary(0),
      action: "ENTER",
      hotWindowOwnsPool: false,
    };
  }
  const hotWindowOwnsPool =
    position.positionMode === "hot-window" && context.policy.hotWindow !== null;
  if (hotWindowOwnsPool) {
    const hotReason = resolveHotWindowReason(context);
    const summary: DecidePoolExitSummary = {
      ...emptyExitSummary(position.trailingBreachCount),
      hotReason,
      exitConfidencePpm: hotReason !== null ? CONFIDENCE_EXIT_CRITICAL_PPM : null,
    };
    return {
      summary,
      action: hotReason !== null ? "EXIT" : "HOLD",
      hotWindowOwnsPool: true,
    };
  }
  const lossCapReason = resolveLossCapReason(context);
  const taReason = lossCapReason !== null ? null : resolveTaExitReason(context);
  const ilDominanceReason =
    lossCapReason !== null || taReason !== null ? null : resolveIlDominanceReason(context);
  const priorDeterministic =
    lossCapReason !== null || taReason !== null || ilDominanceReason !== null;
  const chain = priorDeterministic
    ? {
        volumeAuth: noExit("volume-authenticity", CONFIDENCE_EXIT_STRONG_PPM),
        feeDecay: noExit("fee-decay", CONFIDENCE_EXIT_STRONG_PPM),
        feeIl: noExit("fee-il", CONFIDENCE_EXIT_FEE_IL_PPM),
        yieldRegression: noExit("yield-regression", CONFIDENCE_EXIT_CRITICAL_PPM),
        trailing: {
          ...noExit("trailing-stop", CONFIDENCE_EXIT_STRONG_PPM),
          breachCount: position.trailingBreachCount,
          requiredCycles: context.policy.trailingStopConfirmCycles,
        },
        fired: null,
        trailingBreachCount: position.trailingBreachCount,
      }
    : evaluateEconomicExitChain(context);
  const volumeAuthReason = chain.volumeAuth.fires ? chain.volumeAuth.reasoning : null;
  const feeDecayReason = chain.feeDecay.fires ? chain.feeDecay.reasoning : null;
  const feeIlReason = chain.feeIl.fires ? chain.feeIl.reasoning : null;
  const yieldReason = chain.yieldRegression.fires ? chain.yieldRegression.reasoning : null;
  const trailingReason = chain.trailing.fires ? chain.trailing.reasoning : null;
  // Confidence ladder in live chain order (only one reason fires).
  const ladder: ReadonlyArray<readonly [string | null, number]> = [
    [lossCapReason, CONFIDENCE_EXIT_CRITICAL_PPM],
    [taReason, CONFIDENCE_EXIT_CRITICAL_PPM],
    [ilDominanceReason, CONFIDENCE_EXIT_CRITICAL_PPM],
    [yieldReason, CONFIDENCE_EXIT_CRITICAL_PPM],
    [feeDecayReason, CONFIDENCE_EXIT_STRONG_PPM],
    [feeIlReason, CONFIDENCE_EXIT_FEE_IL_PPM],
    [volumeAuthReason, CONFIDENCE_EXIT_STRONG_PPM],
    [trailingReason, CONFIDENCE_EXIT_STRONG_PPM],
  ];
  const fired = ladder.find(([reason]) => reason !== null);
  const action: ActionType = fired !== undefined ? "EXIT" : "HOLD";
  const summary: DecidePoolExitSummary = {
    hotReason: null,
    lossCapReason,
    taReason,
    ilDominanceReason,
    volumeAuthReason,
    feeDecayReason,
    feeIlReason,
    yieldReason,
    trailingReason,
    exitConfidencePpm: fired?.[1] ?? null,
    trailingBreachCount: chain.trailingBreachCount,
  };
  return { summary, action, hotWindowOwnsPool: false };
}

function describeReplayDecision(
  action: ActionType,
  ...reasons: ReadonlyArray<string | null>
): string {
  const fired = reasons.find((reason) => reason !== null);
  if (fired !== undefined) return fired;
  if (action === "ENTER") return "Replay entry passed strategy gates";
  return "Replay position remains within trailing-stop limit";
}

// ─── Risk/accounting verdict over quantized facts ───────────────────────────

function riskConfigFromPolicy(policy: QuantizedDecisionPolicy): RiskConfig {
  const r = policy.risk;
  const config: RiskConfig = {
    confidenceThreshold: ppmToRate(r.confidenceThresholdPpm) ?? Number.NaN,
    maxRebalanceRangeBins: r.maxRebalanceRangeBins ?? Number.NaN,
    stopLossPct: bpsToFraction(r.stopLossBps) ?? Number.NaN,
    maxPerPoolAllocationPct: bpsToFraction(r.maxPerPoolAllocationBps) ?? Number.NaN,
    maxPositionsPerPool: r.maxPositionsPerPool ?? Number.NaN,
  };
  return r.entrySizeFloorMicro !== null
    ? { ...config, entrySizeFloorUsd: microUsdToUsd(r.entrySizeFloorMicro) }
    : config;
}

function riskContextFromAccount(
  context: QuantizedPoolContext,
  account: QuantizedAccountFacts,
): RiskContext {
  const openPositions = account.openPositions.map((position) => {
    const depositedUsd = usdOf(position.depositedMicro);
    const currentValueUsd = usdOf(position.currentValueMicro);
    return {
      id: position.positionId,
      poolAddress: position.poolAddress,
      poolName: position.poolAddress,
      lowerBinId: position.lowerBinId ?? 0,
      upperBinId: position.upperBinId ?? 0,
      liquidityShares: 0n,
      depositedUsd,
      currentValueUsd,
      unrealizedPnlUsd: currentValueUsd - depositedUsd,
      feesEarnedUsd: 0,
      openedAt: 0,
    };
  });
  return {
    openPositions,
    portfolioValueUsd: usdOf(account.portfolioValueMicro),
    recentPnlUsd: usdOf(account.recentPnlMicro),
    poolAddress: context.pool.address,
    activeBinId: account.activeBinId ?? context.pool.activeBinId ?? Number.NaN,
  };
}

function tagRiskRejection(reason: string): string {
  return /allocat|exposure|position cap|open positions|entry size|headroom/i.test(reason)
    ? "[alloc-gate]"
    : "[risk-gate]";
}

// ─── Unified pure decidePool core ───────────────────────────────────────────

/**
 * Pure pool-cycle decision over the edge-quantized context. Produces the
 * replay-equivalent decision (EXIT → HOLD/ENTER ordering, sizing, risk
 * verdict, trailing breach counter) and the structured verdicts the live
 * covered slice shares.
 */
export function decidePool(context: QuantizedPoolContext): DecidePoolResult {
  const exitContext = resolveExitContext(context);
  const prepared = prepareEnter(context);
  const exitConfidencePpm = exitContext.summary.exitConfidencePpm;
  const confidencePpm = exitConfidencePpm ?? prepared.confidencePpm;
  const action = exitContext.action;
  const proposedSizeMicro = prepared.proposedSizeMicro;
  const trailingBreachCount = exitContext.summary.trailingBreachCount;
  const exitSummary = exitContext.summary;
  if (action === "ENTER" && prepared.reject !== null) {
    return {
      action,
      confidencePpm,
      reasoning: prepared.reject.reasoning,
      positionSizeMicro: proposedSizeMicro,
      riskApproved: false,
      riskReason: prepared.reject.reasoning,
      adjustedSizeMicro: proposedSizeMicro,
      trailingBreachCount,
      rejectTag: prepared.reject.tag,
      exit: exitSummary,
      enter: prepared.candidate,
    };
  }
  const reasoning = describeReplayDecision(
    action,
    exitSummary.hotReason,
    exitSummary.lossCapReason,
    exitSummary.taReason,
    exitSummary.ilDominanceReason,
    exitSummary.volumeAuthReason,
    exitSummary.feeDecayReason,
    exitSummary.feeIlReason,
    exitSummary.yieldReason,
    exitSummary.trailingReason,
  );
  const decisionConfidence = ppmToRate(confidencePpm) ?? Number.NaN;
  const proposedSizeUsd = usdOf(proposedSizeMicro);
  const decision: AgentDecision = {
    action,
    poolAddress: context.pool.address,
    confidence: decisionConfidence,
    reasoning,
    ...(action === "ENTER" && { positionSizeUsd: proposedSizeUsd }),
  };
  if (action === "HOLD") {
    return {
      action,
      confidencePpm,
      reasoning,
      positionSizeMicro: proposedSizeMicro,
      riskApproved: true,
      riskReason: "HOLD executes nothing — risk gates skipped (live parity)",
      adjustedSizeMicro: proposedSizeMicro,
      trailingBreachCount,
      rejectTag: null,
      exit: exitSummary,
      enter: prepared.candidate,
    };
  }
  const riskResult = evaluateRisk(
    riskConfigFromPolicy(context.policy),
    decision,
    riskContextFromAccount(context, context.account),
  );
  const adjustedSizeMicro =
    riskResult.adjustedSizeUsd !== undefined
      ? quantizeMicroUsd(riskResult.adjustedSizeUsd)
      : proposedSizeMicro;
  return {
    action,
    confidencePpm,
    reasoning,
    positionSizeMicro: proposedSizeMicro,
    riskApproved: riskResult.approved,
    riskReason: riskResult.reason,
    adjustedSizeMicro,
    trailingBreachCount,
    rejectTag: riskResult.approved ? null : tagRiskRejection(riskResult.reason),
    exit: exitSummary,
    enter: prepared.candidate,
  };
}

/** Export the dequantized reasoning helper surface for tests/adapters. */
interface ReplayDecisionFields {
  readonly confidence: number;
  readonly positionSizeUsd: number;
  readonly adjustedSizeUsd: number;
}

export function decidePoolResultToReplayFields(result: DecidePoolResult): ReplayDecisionFields {
  return {
    confidence: ppmToRate(result.confidencePpm) ?? Number.NaN,
    positionSizeUsd: usdOf(result.positionSizeMicro),
    adjustedSizeUsd: usdOf(result.adjustedSizeMicro),
  };
}
