import { evaluateRisk, type RiskConfig } from "../risk-service.js";
import type { ActionType, AgentDecision, PoolMetrics, Position, SignalWeights } from "../types.js";
import { hasMeasuredFees, hasMeasuredVolume } from "../types.js";
import type { RiskContext } from "../services.js";
import {
  driftGateRejected,
  entryConfidenceForMetrics,
  passesMeasuredCandidateGates,
  weightedEntryScore,
} from "../strategy-service.js";
import { computeEntrySizeUsd, ENTRY_SIZE_FLOOR_USD } from "../entry-sizing.js";

/** Default signal weights (all-1.0, as the live program seeds evolution). */
const DEFAULT_SIGNAL_WEIGHTS: SignalWeights = {
  feeIlRatio: 1,
  volumeAuthenticity: 1,
  binUtilization: 1,
  tvlUsd: 1,
  tvlVelocity: 1,
  updatedAt: 0,
};

export interface ReplayPosition {
  readonly positionPubKey: string;
  readonly poolAddress: string;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly highestValueUsd: number;
  /**
   * IL-dominance fast-EXIT inputs, mirroring the live engine's W15 seam. All
   * optional so legacy replay callers (which don't mark a position with IL
   * context) behave exactly as before — the exit simply never fires.
   */
  readonly outOfRange?: boolean;
  /** HODL benchmark value at the current price (see engine/pnl.ts). */
  readonly hodlValueUsd?: number;
  /** Cumulative swap fees claimed over the position's lifecycle (USD). */
  readonly cumulativeFeesClaimedUsd?: number;
}

export interface ReplayEvaluationInput {
  readonly poolAddress: string;
  readonly activeBinId: number;
  readonly metrics: PoolMetrics;
  readonly position: ReplayPosition | undefined;
  readonly openPositions: readonly ReplayPosition[];
  readonly portfolioValueUsd: number;
  readonly recentPnlUsd: number;
  readonly trailingStopPct: number;
  /**
   * ENTER quality chain inputs (live parity). All optional with live
   * defaults so legacy kernel callers keep the pre-chain behavior ONLY
   * where a field is absent — the driver always supplies them.
   */
  /** Net active-bin drift over the recent ring (driver-stamped, like live). */
  readonly netDriftBins?: number | undefined;
  /** Momentum reference/boost for confidence + score (live defaults 20 / 0.05). */
  readonly momentumReferenceBins?: number | undefined;
  readonly momentumConfBoost?: number | undefined;
  /** Hard fee/IL ENTER floor + candidate multiple base (live default 1.2). */
  readonly minFeeIlRatio?: number | undefined;
  readonly weightedEntryScoreThreshold?: number | undefined;
  readonly signalWeights?: SignalWeights | undefined;
  readonly maxNegativeDriftBins?: number | undefined;
  readonly minPoolTvlUsd?: number | undefined;
  /**
   * Cash available for sizing. When present, ENTER size comes from
   * `computeEntrySizeUsd` (live formula) instead of `proposedSizeUsd`.
   */
  readonly walletBalanceUsd?: number | undefined;
  readonly maxEntrySizeUsd?: number | undefined;
  readonly entrySizeFloorUsd?: number | undefined;
  readonly risk: RiskConfig;
  readonly proposedSizeUsd: number;
  /** Master switch for the IL-dominance fast EXIT (default false = off). */
  readonly ilProtectionEnabled?: boolean;
  /** Multiply cumulative fees: exit when IL exceeds fees × factor. */
  readonly ilDominanceExitFactor?: number;
  /** Absolute USD floor before the IL-dominance exit may fire. */
  readonly ilDominanceMinUsd?: number;
}

export interface ReplayEvaluation {
  readonly decision: AgentDecision;
  readonly riskApproved: boolean;
  readonly riskReason: string;
  readonly adjustedSizeUsd: number;
  /**
   * Audit tag for the admit/reject census, set only when riskApproved is false.
   * Speaks the live chain's tag vocabulary where the gates overlap
   * ([alloc-gate] for allocation/cap/dust), [risk-gate] otherwise.
   */
  readonly rejectTag?: string;
}

/** Mutable build of a ReplayEvaluation, for conditional reject-tag attachment. */
interface RiskAssessmentBuild {
  decision: AgentDecision;
  riskApproved: boolean;
  riskReason: string;
  adjustedSizeUsd: number;
  rejectTag?: string;
}

function tagRiskRejection(reason: string): string {
  // Allocation, exposure-cap, position-cap, and dust rejections map to the live
  // [alloc-gate] audit tag so the replay census groups identically to the live
  // chain; the replay kernel's other rejections (confidence, drawdown,
  // stop-loss, non-finite data) have no live ENTER-tag equivalent and get the
  // generic [risk-gate].
  return /allocat|exposure|position cap|open positions|entry size|headroom/i.test(reason)
    ? "[alloc-gate]"
    : "[risk-gate]";
}

const toRiskPosition = (position: ReplayPosition): Position => ({
  id: position.positionPubKey,
  poolAddress: position.poolAddress,
  poolName: position.poolAddress,
  lowerBinId: position.lowerBinId,
  upperBinId: position.upperBinId,
  liquidityShares: 0n,
  depositedUsd: position.depositedUsd,
  currentValueUsd: position.currentValueUsd,
  unrealizedPnlUsd: position.currentValueUsd - position.depositedUsd,
  feesEarnedUsd: 0,
  openedAt: 0,
});

/** W15 IL-dominance seam: reason string when cumulative fees no longer cover
 *  the out-of-range bleed, null otherwise (fail-open on missing inputs). */
function resolveIlDominanceReason(
  position: ReplayPosition | undefined,
  ilEnabled: boolean,
  factor: number,
  minUsd: number,
): string | null {
  if (
    !ilEnabled ||
    position === undefined ||
    position.outOfRange !== true ||
    position.hodlValueUsd === undefined ||
    position.currentValueUsd < 0
  ) {
    return null;
  }
  const ilUsd = position.hodlValueUsd - position.currentValueUsd;
  const feesUsd = position.cumulativeFeesClaimedUsd ?? 0;
  if (ilUsd > 0 && ilUsd > feesUsd * factor && ilUsd > minUsd) {
    return `IL dominance: $${ilUsd.toFixed(2)} IL exceeds ${factor}× cumulative fees ($${feesUsd.toFixed(2)}) while out of range`;
  }
  return null;
}

/** Trailing-stop exit beats HOLD beats ENTER; IL dominance exits first. */
function resolveReplayAction(
  position: ReplayPosition | undefined,
  drawdown: number,
  trailingStopPct: number,
  ilDominanceReason: string | null,
): ActionType {
  if (ilDominanceReason !== null) return "EXIT";
  if (position !== undefined && drawdown > trailingStopPct) return "EXIT";
  if (position !== undefined) return "HOLD";
  return "ENTER";
}

interface EnterGateReject {
  readonly tag: string;
  readonly reasoning: string;
}

/**
 * Live ENTER quality chain in live order (drift → fee/IL hard floor →
 * measured candidate conditions → weighted score), returning the first
 * rejection in live tag vocabulary, or null when the slot may proceed to
 * confidence/sizing/risk. Expected-profit gating is wired separately
 * (needs captured fee windows; see ops/backtest honest-accrual notes).
 */
function resolveMeasuredGateReject(
  input: ReplayEvaluationInput,
  minFeeIlRatio: number,
): EnterGateReject | null {
  const metrics = input.metrics;
  const netDriftBins = input.netDriftBins ?? 0;
  if (driftGateRejected(netDriftBins, input.maxNegativeDriftBins ?? -8)) {
    return {
      tag: "[drift-gate]",
      reasoning: `[drift-gate] net drift ${netDriftBins} bins below floor — falling price, no momentum entry`,
    };
  }
  if (
    input.ilProtectionEnabled === true &&
    hasMeasuredFees(metrics) &&
    metrics.feeIlRatio < minFeeIlRatio
  ) {
    return {
      tag: "[fee-il-gate]",
      reasoning: `[fee-il-gate] Fee/IL ratio ${metrics.feeIlRatio.toFixed(2)} below minimum ${minFeeIlRatio}`,
    };
  }
  if (
    !passesMeasuredCandidateGates(
      hasMeasuredFees(metrics),
      metrics.feeIlRatio,
      minFeeIlRatio,
      hasMeasuredVolume(metrics),
      metrics.volumeAuthenticity,
      metrics.binUtilizationKnown,
      metrics.binUtilization,
      metrics.pool.tvlUsd,
      input.minPoolTvlUsd ?? 50_000,
    )
  ) {
    return {
      tag: "[candidate-gate]",
      reasoning: "[candidate-gate] measured candidate conditions not met",
    };
  }
  return null;
}

function resolveEnterGateReject(
  input: ReplayEvaluationInput,
  momentumMetrics: PoolMetrics,
): EnterGateReject | null {
  const minFeeIlRatio = input.minFeeIlRatio ?? 1.2;
  const measuredReject = resolveMeasuredGateReject(input, minFeeIlRatio);
  if (measuredReject !== null) return measuredReject;
  const entryScore = weightedEntryScore(
    momentumMetrics,
    input.signalWeights ?? DEFAULT_SIGNAL_WEIGHTS,
    {
      referenceBins: input.momentumReferenceBins ?? 20,
      scoreWeight: 0.15,
    },
  );
  const scoreThreshold = input.weightedEntryScoreThreshold ?? 1.8;
  if (!(entryScore > scoreThreshold)) {
    return {
      tag: "[weighted-score]",
      reasoning: `[weighted-score] score ${entryScore.toFixed(3)} <= threshold ${scoreThreshold}`,
    };
  }
  return null;
}

interface PreparedEnter {
  readonly confidence: number;
  readonly proposedSizeUsd: number;
  readonly reject: EnterGateReject | null;
}

/** Confidence + gate chain + cash sizing for a replay ENTER slot. */
function prepareReplayEnter(
  input: ReplayEvaluationInput,
  momentumMetrics: PoolMetrics,
): PreparedEnter {
  const confidence = entryConfidenceForMetrics(momentumMetrics, {
    referenceBins: input.momentumReferenceBins ?? 20,
    confBoost: input.momentumConfBoost ?? 0.05,
  });
  const gateReject = resolveEnterGateReject(input, momentumMetrics);
  if (gateReject !== null) {
    return { confidence, proposedSizeUsd: input.proposedSizeUsd, reject: gateReject };
  }
  if (input.walletBalanceUsd === undefined) {
    return { confidence, proposedSizeUsd: input.proposedSizeUsd, reject: null };
  }
  const proposedSizeUsd = computeEntrySizeUsd({
    walletBalanceUsd: input.walletBalanceUsd,
    tvlUsd: input.metrics.pool.tvlUsd,
    maxSizeUsd: input.maxEntrySizeUsd,
    floorUsd: input.entrySizeFloorUsd,
  });
  const floorUsd = input.entrySizeFloorUsd ?? ENTRY_SIZE_FLOOR_USD;
  if (proposedSizeUsd < floorUsd) {
    return {
      confidence,
      proposedSizeUsd,
      reject: {
        tag: "[entry-size]",
        reasoning: `[entry-size] proposed $${proposedSizeUsd.toFixed(2)} < floor $${floorUsd}`,
      },
    };
  }
  return { confidence, proposedSizeUsd, reject: null };
}

/** Human-readable reasoning mirroring the live engine's decision vocabulary. */
function describeReplayDecision(
  action: ActionType,
  ilDominanceReason: string | null,
  drawdown: number,
): string {
  if (ilDominanceReason !== null) return ilDominanceReason;
  if (action === "EXIT") {
    return `Trailing stop: value dropped ${(drawdown * 100).toFixed(1)}% from peak`;
  }
  if (action === "ENTER") return "Replay entry passed strategy gates";
  return "Replay position remains within trailing-stop limit";
}

interface ReplayExitContext {
  readonly ilDominanceReason: string | null;
  readonly drawdown: number;
  readonly action: ActionType;
}

/** IL-dominance + trailing-stop prelude (live exit order: IL first). */
function resolveReplayExitContext(input: ReplayEvaluationInput): ReplayExitContext {
  const position = input.position;
  // Mirrors the live engine: fires only when IL protection is on, the position
  // is actively out of range (fees stopped accruing → pure bleed), IL is real
  // (HODL > LP value), and it exceeds both cumulative fees × factor and the USD
  // floor. Skipped (fail-open) whenever any input is missing or off  — the
  // default for legacy replay callers.
  const ilEnabled = input.ilProtectionEnabled === true;
  const factor = input.ilDominanceExitFactor ?? 2;
  const minUsd = input.ilDominanceMinUsd ?? 5;
  const ilDominanceReason = resolveIlDominanceReason(position, ilEnabled, factor, minUsd);
  const drawdown = position
    ? Math.max(0, (position.highestValueUsd - position.currentValueUsd) / position.highestValueUsd)
    : 0;
  const action = resolveReplayAction(position, drawdown, input.trailingStopPct, ilDominanceReason);
  return { ilDominanceReason, drawdown, action };
}

export function evaluateReplayPool(input: ReplayEvaluationInput): ReplayEvaluation {
  const { ilDominanceReason, drawdown, action } = resolveReplayExitContext(input);
  // Provenance-aware confidence on the drift-stamped metrics copy (live:
  // momentumMetrics). The invented 0.75-constant formula is gone — replay
  // confidence is the same number live would mint for the same metrics.
  const momentumMetrics: PoolMetrics = { ...input.metrics, netDriftBins: input.netDriftBins ?? 0 };
  const prepared = prepareReplayEnter(input, momentumMetrics);
  const confidence = prepared.confidence;
  const proposedSizeUsd = prepared.proposedSizeUsd;
  if (action === "ENTER" && prepared.reject !== null) {
    return {
      decision: {
        action,
        poolAddress: input.poolAddress,
        confidence,
        reasoning: prepared.reject.reasoning,
        positionSizeUsd: proposedSizeUsd,
      },
      riskApproved: false,
      riskReason: prepared.reject.reasoning,
      adjustedSizeUsd: proposedSizeUsd,
      rejectTag: prepared.reject.tag,
    };
  }
  const decision: AgentDecision = {
    action,
    poolAddress: input.poolAddress,
    confidence,
    reasoning: describeReplayDecision(action, ilDominanceReason, drawdown),
    ...(action === "ENTER" && { positionSizeUsd: proposedSizeUsd }),
  };
  // Live tail parity: HOLD executes nothing, so risk gates are SKIPPED for
  // HOLD decisions (program.ts execution tail). Evaluating risk on HOLD let
  // the stop-loss gate strand held positions on exactly the worst ticks.
  if (action === "HOLD") {
    return {
      decision,
      riskApproved: true,
      riskReason: "HOLD executes nothing — risk gates skipped (live parity)",
      adjustedSizeUsd: proposedSizeUsd,
    };
  }
  const openPositions = input.openPositions.map(toRiskPosition);
  const context: RiskContext = {
    openPositions,
    portfolioValueUsd: input.portfolioValueUsd,
    recentPnlUsd: input.recentPnlUsd,
    poolAddress: input.poolAddress,
    activeBinId: input.activeBinId,
  };
  const riskResult = evaluateRisk(input.risk, decision, context);
  const result: RiskAssessmentBuild = {
    decision,
    riskApproved: riskResult.approved,
    riskReason: riskResult.reason,
    adjustedSizeUsd: riskResult.adjustedSizeUsd ?? proposedSizeUsd,
  };
  if (!riskResult.approved) {
    result.rejectTag = tagRiskRejection(riskResult.reason);
  }
  return result;
}
