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
import { computeTrailingDrawdown, trailingEquityUsd } from "./launch-helpers.js";
import { taggedExitReason } from "../exit-reason.js";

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
  /**
   * EQUITY peak (mark + banked net recompounded), already ratcheted by the
   * caller on PRE-accrual equity this cycle (live refreshPositionValue
   * order). The driver seeds it to the deposited size at ENTER — the replay
   * equivalent of live's `highestValueUsd ?? depositedUsd` fallback.
   */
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
  /** Cumulative farm rewards claimed (USD); absent = 0 (replay accrues none). */
  readonly cumulativeRewardsClaimedUsd?: number;
  /**
   * Entry-leg USD values for the trailing-equity recompounded netting.
   * Absent/null legs = legacy row: recompounded counts as 0 (live parity).
   */
  readonly entryAmountXUsd?: number | null;
  readonly entryAmountYUsd?: number | null;
  /** Launch-mode positions are exempt from the generic trailing stop. */
  readonly positionMode?: "launch" | "normal";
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
   * Consecutive breach cycles required before the trailing stop fires
   * (live TRAILING_STOP_CONFIRM_CYCLES, default 2). Absent = 1 (legacy
   * immediate-fire for pre-confirm kernel callers; the driver supplies it).
   */
  readonly trailingStopConfirmCycles?: number | undefined;
  /** Driver-owned breach counter BEFORE this tick (live map semantics). */
  readonly trailingBreachCount?: number | undefined;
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
   * Breach counter AFTER this tick (0 when not breaching; passes through
   * untouched for launch-exempt positions, mirroring live). The driver
   * persists it back as the next tick's `trailingBreachCount` — the kernel
   * stays stateless like the live per-cycle evaluation.
   */
  readonly trailingBreachCount: number;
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
  trailingBreachCount: number;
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

/**
 * Trailing-stop fire predicate (live checkTrailingStopExit): launch positions
 * are exempt, the drawdown must STRICTLY exceed the threshold, and the
 * confirmed breach count (including the current cycle) must have reached the
 * required consecutive cycles. Bend kernel: `trailing_fires`.
 */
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

/** Human-readable reasoning mirroring the live engine's decision vocabulary. */
function describeReplayDecision(
  action: ActionType,
  ilDominanceReason: string | null,
  trailingReason: string | null,
): string {
  if (ilDominanceReason !== null) return ilDominanceReason;
  if (trailingReason !== null) return trailingReason;
  if (action === "ENTER") return "Replay entry passed strategy gates";
  return "Replay position remains within trailing-stop limit";
}

interface ReplayExitContext {
  readonly ilDominanceReason: string | null;
  readonly trailingReason: string | null;
  /** EXIT confidence override (live: IL 1.0, trailing 0.8); null = entry conf. */
  readonly exitConfidence: number | null;
  /** Breach counter after this tick (driver persists it). */
  readonly trailingBreachCount: number;
  readonly action: ActionType;
}

/**
 * Counter transition (Bend `next_breach_count`): breach increments, recovery
 * resets. Launch positions pass through untouched — live returns before
 * touching the counter, and an exempt position can never fire on it.
 */
export function nextTrailingBreachCount(
  isLaunch: boolean,
  breached: boolean,
  previous: number,
): number {
  if (isLaunch) return previous;
  return breached ? previous + 1 : 0;
}

interface TrailingStopOutcome {
  readonly reason: string | null;
  /** Breach counter after this tick (passes through untouched for launch). */
  readonly breachCount: number;
}

/**
 * Required consecutive breach cycles, clamped to the live config domain
 * [1, 10] integers (config-service validatedNumber). Absent = 1 (legacy
 * immediate-fire); programmatic 0/fractional values clamp instead of
 * silently disabling or over-counting the confirmation.
 */
function resolveConfirmCycles(input: ReplayEvaluationInput): number {
  const raw = input.trailingStopConfirmCycles ?? 1;
  return Math.min(10, Math.max(1, Math.floor(raw)));
}

/**
 * Equity trailing stop (live parity): equity = mark + banked fees/rewards
 * net of recompounded vs the EQUITY peak in `position.highestValueUsd`.
 * The CALLER owns the peak ratchet — live ratchets on PRE-accrual equity
 * (refreshPositionValue runs before paper fee accrual), so the driver
 * ratchets `positionPeakUsd` before accruing this tick's fees and the
 * kernel consumes the already-ratcheted peak. The fee-blind mark-only
 * drawdown crystallized round trips on fee-positive positions.
 */
function resolveTrailingStop(
  position: ReplayPosition,
  input: ReplayEvaluationInput,
): TrailingStopOutcome {
  const equityValueUsd = trailingEquityUsd({
    currentValueUsd: position.currentValueUsd,
    cumulativeFeesClaimedUsd: position.cumulativeFeesClaimedUsd ?? 0,
    cumulativeRewardsClaimedUsd: position.cumulativeRewardsClaimedUsd ?? 0,
    depositedUsd: position.depositedUsd,
    entryAmountXUsd: position.entryAmountXUsd ?? null,
    entryAmountYUsd: position.entryAmountYUsd ?? null,
  });
  const { drawdown } = computeTrailingDrawdown(
    equityValueUsd,
    position.highestValueUsd,
    position.depositedUsd,
  );
  const isLaunch = position.positionMode === "launch";
  const breachCount = nextTrailingBreachCount(
    isLaunch,
    drawdown > input.trailingStopPct,
    input.trailingBreachCount ?? 0,
  );
  const requiredCycles = resolveConfirmCycles(input);
  const fires = trailingStopFires({
    isLaunch,
    drawdown,
    thresholdPct: input.trailingStopPct,
    breaches: breachCount,
    requiredCycles,
  });
  return {
    reason: fires
      ? taggedExitReason(
          "trailing-stop",
          `value dropped ${(drawdown * 100).toFixed(1)}% from peak $${position.highestValueUsd.toFixed(2)} (${breachCount}/${requiredCycles} cycles)`,
        )
      : null,
    breachCount,
  };
}

/**
 * Trailing outcome selection (live parity): deterministic exits short-circuit
 * via the ?? chain in decidePositionExit — when IL-dominance fires, the
 * trailing check never runs and the breach counter is left UNTOUCHED
 * (neither incremented nor reset), exactly like the launch pass-through.
 */
function resolveTrailingOutcome(
  position: ReplayPosition | undefined,
  ilDominanceReason: string | null,
  input: ReplayEvaluationInput,
): TrailingStopOutcome {
  if (position === undefined) return { reason: null, breachCount: 0 };
  if (ilDominanceReason !== null) {
    return { reason: null, breachCount: input.trailingBreachCount ?? 0 };
  }
  return resolveTrailingStop(position, input);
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
  const trailing = resolveTrailingOutcome(position, ilDominanceReason, input);
  const action =
    ilDominanceReason !== null || trailing.reason !== null
      ? "EXIT"
      : position !== undefined
        ? "HOLD"
        : "ENTER";
  return {
    ilDominanceReason,
    trailingReason: trailing.reason,
    exitConfidence: ilDominanceReason !== null ? 1 : trailing.reason !== null ? 0.8 : null,
    trailingBreachCount: trailing.breachCount,
    action,
  };
}

export function evaluateReplayPool(input: ReplayEvaluationInput): ReplayEvaluation {
  const { ilDominanceReason, trailingReason, exitConfidence, trailingBreachCount, action } =
    resolveReplayExitContext(input);
  // Provenance-aware confidence on the drift-stamped metrics copy (live:
  // momentumMetrics). The invented 0.75-constant formula is gone — replay
  // confidence is the same number live would mint for the same metrics.
  // Deterministic EXITs carry their live confidences (IL 1.0, trailing 0.8).
  const momentumMetrics: PoolMetrics = { ...input.metrics, netDriftBins: input.netDriftBins ?? 0 };
  const prepared = prepareReplayEnter(input, momentumMetrics);
  const confidence = exitConfidence ?? prepared.confidence;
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
      trailingBreachCount,
      rejectTag: prepared.reject.tag,
    };
  }
  const decision: AgentDecision = {
    action,
    poolAddress: input.poolAddress,
    confidence,
    reasoning: describeReplayDecision(action, ilDominanceReason, trailingReason),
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
      trailingBreachCount,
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
    trailingBreachCount,
  };
  if (!riskResult.approved) {
    result.rejectTag = tagRiskRejection(riskResult.reason);
  }
  return result;
}
