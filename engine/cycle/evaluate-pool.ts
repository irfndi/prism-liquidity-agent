import { usdBelowUsdThreshold } from "../fixed-usd.js";
import { evaluateRisk, type RiskConfig } from "../risk-service.js";
import { trailingDrawdownBreached } from "../capital-exit-guards.js";
import type { ActionType, AgentDecision, PoolMetrics, Position, SignalWeights } from "../types.js";
import { hasMeasuredFees, hasMeasuredVolume } from "../types.js";
import type { RiskContext } from "../services.js";
import {
  driftGateRejected,
  entryConfidenceForMetrics,
  evaluateCandidateGates,
  formatCandidateGateFailures,
  weightedEntryScore,
} from "../strategy-service.js";
import {
  computeEntrySizeUsd,
  dynamicMaxEntrySizeUsd,
  dynamicMinEntrySizeUsd,
  ENTRY_SIZE_CAP_USD,
  ENTRY_SIZE_FLOOR_USD,
  belowEffectiveMinTicket,
} from "../entry-sizing.js";
import { computeTrailingDrawdown, trailingEquityUsd } from "./launch-helpers.js";
import { taggedExitReason } from "../exit-reason.js";
import {
  describeFeeDecayExit,
  feeDecayExitFires,
  isFeeDecayNormalLane,
} from "../fee-decay-exit.js";
import { FEE_IL_EXIT_FLOOR, feeIlExitFires } from "../fee-il-exit.js";
import { isPositionLossCapBreached, positionLossCapReasoning } from "../position-loss-cap.js";
import { DEFAULT_ENTRY_VOLUME_AUTH_MIN, DEFAULT_VOLUME_AUTH_THRESHOLD } from "../config/parse.js";
import {
  volumeAuthBelowFloor,
  volumeAuthFloorMilli,
  volumeAuthMilliOf,
} from "../volume-auth-floor.js";
import {
  taExhaustionNetPnlUsd,
  taExhaustionPnlGateSatisfied,
  taExhaustionReasoning,
  taExhaustionVote,
  type TaExhaustionPolicy,
} from "../ta-exhaustion.js";
import { economicExitMatureAt, type CloseCostKnobs, yieldRegressionFires } from "../hold-policy.js";
import { expectedEnterProfitUsd } from "../fee-capture.js";
import { evaluateHotWindowExit, type HotWindowConfig } from "../hot-window.js";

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
  readonly positionMode?: "launch" | "normal" | "hot-window";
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
   * Position loss cap (live `[position-loss-cap]`, AX-X): mark PnL at or below
   * −(deposited × pct) forces EXIT age-free. Absent/0 = off (historical replay
   * behaviour). The replay driver passes `MAX_POSITION_LOSS_PCT`.
   */
  readonly maxPositionLossPct?: number | undefined;
  /**
   * Consecutive breach cycles required before the trailing stop fires
   * (live TRAILING_STOP_CONFIRM_CYCLES, default 2). Absent = 1 (legacy
   * immediate-fire for pre-confirm kernel callers; the driver supplies it).
   */
  readonly trailingStopConfirmCycles?: number | undefined;
  /** Driver-owned breach counter BEFORE this tick (live map semantics). */
  readonly trailingBreachCount?: number | undefined;
  /**
   * TA-exhaustion inputs (BR8, live parity). All optional: absent closes =
   * no vote (cold start, fail-open like live). The driver supplies the
   * measured-source closes ring, position age, and the EFFECTIVE policy
   * (base policy with the dynamic maturity floor already composed via
   * hold-policy resolveTaMaturityFloorMs, mirroring program taPolicy).
   */
  readonly taCloses?: readonly number[] | undefined;
  readonly positionAgeMs?: number | undefined;
  readonly taPolicy?: TaExhaustionPolicy | undefined;
  /**
   * Bear-lane TA ENTER damper verdict (live [ta-gate]): true only when the
   * live signal was known AND (extended top OR broken support). Absent =
   * no block (fail-open cold start, like live). Drivers that replay the
   * bear lane compute it via assessTaSignal + isTaEnterBlocked.
   */
  readonly taEnterBlocked?: boolean | undefined;
  /**
   * TA projection inputs (BR8 review): prior modeled rebalance costs the
   * settlement path debits (live paper parity) and close-cost overrides
   * mirroring live fee-capture config. Absent = 0 costs / internal defaults
   * (which equal the live populated defaults).
   */
  readonly taRebalanceCostsUsd?: number | undefined;
  /**
   * Volume-authenticity EXIT threshold (BR11). Absent = live static default
   * 0.7 (evolved live thresholds are NOT replayed — documented divergence,
   * same as ENTER-chain evolution).
   */
  readonly volumeAuthThreshold?: number | undefined;
  /**
   * Volume-authenticity ENTER floor (config `ENTRY_VOLUME_AUTH_MIN`). Absent =
   * the shipped default, which is also what the live candidate gate uses, so a
   * replay of a default-config run reproduces live candidacy exactly.
   */
  readonly entryVolumeAuthMin?: number | undefined;
  /**
   * Yield-regression inputs (BR9). Absent entry baseline = no vote (fail-open
   * like live). The driver captures the measured entry APR at ENTER.
   * Fee/IL and yield-regression exits both gate on `economicExitMature`.
   */
  readonly yieldEntryAprPct?: number | null | undefined;
  /**
   * Economic maturity for the fee/IL and yield-regression exits. Preferred:
   * supply `closeCosts` (the live close-cost knobs) and `positionAgeMs`, and
   * the kernel computes the SAME cost-aware maturity live runs
   * (`economicExitMatureAt` in hold-policy) from this position's own fee rate.
   * `yieldMature` stays the explicit verdict for archives that carry no cost
   * model; it is ignored when the cost-aware inputs are present.
   */
  readonly yieldMature?: boolean | undefined;
  /** Live close-cost knobs (swap leg, per-claim tx, entry/exit tx). With
   *  `positionAgeMs` this makes the maturity gate cost-aware, matching live. */
  readonly closeCosts?: CloseCostKnobs | undefined;
  /** MIN_YIELD_EXIT_AGE_MS — the static maturity fallback when the position's
   *  own rate is unmeasurable (live default 12 h). */
  readonly minYieldExitAgeMs?: number | undefined;
  readonly yieldRegressionPct?: number | undefined;
  readonly holdBiasEnabled?: boolean | undefined;
  /**
   * Normal-lane fee-decay EXIT (#575) inputs, mirroring live
   * checkFeeDecayExit. Current/peak are measured datapi 1h fees USD (peak is
   * driver-owned, seeded at the first post-entry observation); absent/null
   * values fail closed. Position age reuses `positionAgeMs` above.
   */
  readonly feeDecayExitEnabled?: boolean | undefined;
  readonly feeDecayExitPct?: number | undefined;
  readonly feeDecayExitMinAgeMs?: number | undefined;
  readonly feeDecayCurrentFees1hUsd?: number | null | undefined;
  readonly feeDecayPeakFees1hUsd?: number | null | undefined;
  /**
   * Expected-profit ENTER gate inputs (BR10). Absent = no gate (legacy
   * callers); dailyFeesUsd null = unmeasurable → fail open (live parity).
   */
  readonly expectedProfit?:
    | {
        readonly dailyFeesUsd: number | null;
        readonly holdingDays: number;
        readonly rangeHalfWidthBins: number;
        readonly volatilityStddev: number;
        /** Explicit empirical/prior time-in-range fraction in [0, 1]. */
        readonly timeInRangePct: number;
        readonly swapCostPct?: number | undefined;
        readonly harvestCostUsd?: number | undefined;
        readonly conversionCostPct?: number | undefined;
        readonly txCostUsd?: number | undefined;
        readonly minNetUsd?: number | undefined;
      }
    | undefined;
  /**
   * Settlement-aligned close cost (BR8 review): when supplied, the TA
   * projection debits EXACTLY what the driver's settlement will charge
   * (resolveCloseCostUsd incl. bps/fixed overrides) instead of the modeled
   * paper defaults — projection and settlement can never disagree.
   */
  readonly taProjectionCloseCostUsd?: number | undefined;
  readonly taCloseCosts?:
    | {
        readonly swapCostPct?: number | undefined;
        readonly harvestCostUsd?: number | undefined;
        readonly conversionCostPct?: number | undefined;
        readonly txCostUsd?: number | undefined;
      }
    | undefined;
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
  readonly maxEntrySizePct?: number | undefined;
  readonly entrySizeFloorUsd?: number | undefined;
  /** AX-X min ticket (live default 0 = off): a positive finalized size below
   *  this is rejected, never raised. Mirrors the live tail gate. */
  readonly minEntrySizeUsd?: number | undefined;
  /** Dynamic percentage floor/ceiling twins (0/absent = off). */
  readonly minEntrySizePct?: number | undefined;
  readonly risk: RiskConfig;
  readonly proposedSizeUsd: number;
  /**
   * Hot-window EXIT inputs (AX-P replay parity): the resolved lane config +
   * today's daily-loss-halt verdict. Absent = no hot-window exit evaluation
   * (legacy callers; a hot-mode position without config falls through to the
   * generic chain — the driver always supplies it when the lane is on).
   */
  readonly hotWindow?: { readonly config: HotWindowConfig; readonly halted: boolean } | undefined;
  /** Master switch for the IL-dominance fast EXIT (default false = off). */
  readonly ilProtectionEnabled?: boolean;
  /** Multiply cumulative fees: exit when IL exceeds fees × factor. */
  readonly ilDominanceExitFactor?: number;
  /** Absolute USD floor before the IL-dominance exit may fire. */
  readonly ilDominanceMinUsd?: number;
}

interface ReplayEvaluation {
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
  // [ta-gate] first, mirroring live order (after runner/regime, before drift).
  if (input.taEnterBlocked === true) {
    return {
      tag: "[ta-gate]",
      reasoning: "[ta-gate] extended top or broken support — no momentum entry",
    };
  }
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
  const candidateVerdict = evaluateCandidateGates(
    hasMeasuredFees(metrics),
    metrics.feeIlRatio,
    minFeeIlRatio,
    hasMeasuredVolume(metrics),
    metrics.volumeAuthenticity,
    entryVolumeAuthFloor(input),
    metrics.binUtilizationKnown,
    metrics.binUtilization,
    metrics.pool.tvlUsd,
    input.minPoolTvlUsd ?? 50_000,
    volumeAuthMilliOf(metrics),
    metrics.binUtilizationActive,
    metrics.binUtilizationTotal,
    metrics.pool.tvlUsdMicro,
  );
  if (!candidateVerdict.passed) {
    return {
      tag: "[candidate-gate]",
      reasoning: `[candidate-gate] ${formatCandidateGateFailures(candidateVerdict.failures)}`,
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

function replayMaxEntrySizeUsd(input: ReplayEvaluationInput): number | undefined {
  if (input.maxEntrySizeUsd === undefined && input.maxEntrySizePct === undefined) return undefined;
  return dynamicMaxEntrySizeUsd({
    equityUsd: input.portfolioValueUsd,
    // The percentage cap must stay active when the explicit USD value is
    // omitted; the default $500 remains the absolute safety ceiling.
    maxEntrySizeUsd: input.maxEntrySizeUsd ?? ENTRY_SIZE_CAP_USD,
    maxEntrySizePct: input.maxEntrySizePct,
  });
}

interface ReplayEntrySize {
  readonly sizeUsd: number;
  readonly reject: EnterGateReject | null;
}

function replayEntrySize(input: ReplayEvaluationInput): ReplayEntrySize {
  const rawSize =
    input.walletBalanceUsd === undefined
      ? input.proposedSizeUsd
      : computeEntrySizeUsd({
          walletBalanceUsd: input.walletBalanceUsd,
          tvlUsd: input.metrics.pool.tvlUsd,
          maxSizeUsd: replayMaxEntrySizeUsd(input),
          floorUsd: input.entrySizeFloorUsd,
        });
  const maxUsd = replayMaxEntrySizeUsd(input);
  const sizeUsd = maxUsd !== undefined ? Math.min(rawSize, maxUsd) : rawSize;
  if (input.walletBalanceUsd !== undefined) {
    // Live order (BR10 review): entry-size floor → per-pool allocation cap
    // → expected-profit. The floor tags first on dust sizes (census parity).
    const floorUsd = input.entrySizeFloorUsd ?? ENTRY_SIZE_FLOOR_USD;
    if (usdBelowUsdThreshold(sizeUsd, undefined, floorUsd)) {
      return {
        sizeUsd,
        reject: {
          tag: "[entry-size]",
          reasoning: `[entry-size] proposed $${sizeUsd.toFixed(2)} < floor $${floorUsd}`,
        },
      };
    }
  }
  return { sizeUsd, reject: null };
}

function replayMinTicketReject(
  input: ReplayEvaluationInput,
  proposedSizeUsd: number,
): EnterGateReject | null {
  const minEntrySizeUsd = dynamicMinEntrySizeUsd({
    equityUsd: input.portfolioValueUsd,
    minEntrySizeUsd: input.minEntrySizeUsd,
    minEntrySizePct: input.minEntrySizePct,
  });
  return belowEffectiveMinTicket(proposedSizeUsd, {
    minEntrySizeUsd: input.minEntrySizeUsd,
    minEntrySizePct: input.minEntrySizePct,
    equityUsd: input.portfolioValueUsd,
  })
    ? {
        tag: "[min-ticket]",
        reasoning: `[min-ticket] proposed $${proposedSizeUsd.toFixed(2)} < minimum ticket $${minEntrySizeUsd.toFixed(2)} — skipped, not raised`,
      }
    : null;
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
  const sized = replayEntrySize(input);
  if (sized.reject !== null) {
    return { confidence, proposedSizeUsd: sized.sizeUsd, reject: sized.reject };
  }
  // Allocation basis (live evaluatePerPoolAllocation): expected-profit
  // prices the CAPPED deposit, not the pre-allocation proposal. Apply the
  // known portfolio headroom to cash-sized and explicit replay proposals.
  // Count caps stay in evaluateRisk (gate 2); only the size cap applies here.
  const poolExposureUsd = input.openPositions
    .filter((p) => p.poolAddress === input.poolAddress)
    .reduce((sum, p) => sum + p.currentValueUsd, 0);
  const headroomUsd = Math.max(
    input.portfolioValueUsd * input.risk.maxPerPoolAllocationPct - poolExposureUsd,
    0,
  );
  const proposedSizeUsd = Math.min(sized.sizeUsd, headroomUsd);
  // AX-X min ticket on the allocation-capped (finalized) size — live order
  // is the shared-tail gate after every cap; replay has no System One halve, so
  // the allocation-capped size is the final one.
  const minTicketReject = replayMinTicketReject(input, proposedSizeUsd);
  if (minTicketReject !== null) {
    return { confidence, proposedSizeUsd, reject: minTicketReject };
  }
  // Expected-profit on the allocation-capped size (live order: after
  // allocation, before System One halve). Lean frontier: expected_profit_blocks.
  const profitReject = resolveExpectedProfitReject(input, proposedSizeUsd);
  if (profitReject !== null) {
    return { confidence, proposedSizeUsd, reject: profitReject };
  }
  return { confidence, proposedSizeUsd, reject: null };
}

/**
 * Expected-profit gate (BR10): blocks when the modeled net over the holding
 * period is measurable and ≤ minNet (default 0). Unmeasurable (null daily
 * fees or invalid inputs → expected null) fails open, like live.
 */
function resolveExpectedProfitReject(
  input: ReplayEvaluationInput,
  proposedSizeUsd: number,
): EnterGateReject | null {
  const ep = input.expectedProfit;
  if (ep === undefined || ep.dailyFeesUsd === null || !(proposedSizeUsd > 0)) return null;
  const expected = expectedEnterProfitUsd({
    dailyFeesUsd: ep.dailyFeesUsd,
    positionSizeUsd: proposedSizeUsd,
    poolTvlUsd: input.metrics.pool.tvlUsd,
    rangeHalfWidthBins: ep.rangeHalfWidthBins,
    binStep: input.metrics.pool.binStep,
    volatilityStddev: ep.volatilityStddev,
    holdingDays: ep.holdingDays,
    swapCostPct: ep.swapCostPct,
    harvestCostUsd: ep.harvestCostUsd,
    conversionCostPct: ep.conversionCostPct,
    txCostUsd: ep.txCostUsd,
    timeInRangePct: ep.timeInRangePct,
  });
  // Mirror live validatedNumber sanitization: non-finite → default 0
  // (a NaN comparison would otherwise block every measurable ENTER).
  const minNetUsd = ep.minNetUsd !== undefined && Number.isFinite(ep.minNetUsd) ? ep.minNetUsd : 0;
  if (expected === null || expected > minNetUsd) return null;
  return {
    tag: "[expected-profit]",
    reasoning: `[expected-profit] expected net $${expected.toFixed(2)} over ${(ep.holdingDays * 24).toFixed(1)}h holding period (stable fees $${ep.dailyFeesUsd.toFixed(2)}/day, size $${proposedSizeUsd.toFixed(0)}) — fees do not cover entry/exit costs`,
  };
}

/**
 * Trailing-stop fire predicate (live checkTrailingStopExit): launch positions
 * are exempt, the drawdown must STRICTLY exceed the threshold, and the
 * confirmed breach count (including the current cycle) must have reached the
 * required consecutive cycles. Lean kernel: `trailing_fires`.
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
  ...reasons: ReadonlyArray<string | null>
): string {
  // Chain order is the caller's (hot → loss-cap → TA → IL → volume-auth →
  // fee-decay → fee/IL → yield → trailing): the first fired reason wins.
  const fired = reasons.find((reason) => reason !== null);
  if (fired !== undefined) return fired;
  if (action === "ENTER") return "Replay entry passed strategy gates";
  return "Replay position remains within trailing-stop limit";
}

/**
 * Hot-window EXIT (AX-P, live parity): for a hot-mode position the lane owns
 * the pool — live Phase1/Phase2 skip hot positions entirely, so ONLY the
 * hot-window lifecycle (halt > oor > timebox, evaluateHotWindowExit order)
 * may exit it; the generic TA/IL/fee/yield/trailing chain never runs.
 * Age comes from the driver (positionAgeMs); a missing age is non-finite and
 * evaluateHotWindowExit fails closed to a timebox exit, exactly like live.
 * OOR is the driver's tick verdict (any out-of-range tick arms the exit —
 * live persists outOfRangeSince and exits on the first OOR cycle too).
 */
function resolveHotWindowReason(
  position: ReplayPosition,
  input: ReplayEvaluationInput,
): string | null {
  if (position.positionMode !== "hot-window" || input.hotWindow === undefined) return null;
  const ageMs = input.positionAgeMs ?? Number.NaN;
  const verdict = evaluateHotWindowExit({
    config: input.hotWindow.config,
    ageMs,
    outOfRangeSince: position.outOfRange === true ? ageMs : null,
    halted: input.hotWindow.halted,
  });
  if (!verdict.exit || verdict.reason === undefined) return null;
  const ageMin = Number.isFinite(ageMs) ? (ageMs / 60_000).toFixed(0) : "?";
  return taggedExitReason(
    `hot-window:${verdict.reason}`,
    `${position.positionPubKey} (halted=${input.hotWindow.halted}, age ${ageMin}m, hold ${(input.hotWindow.config.holdMaxMs / 60_000).toFixed(0)}m)`,
  );
}

/**
 * TA-exhaustion EXIT (BR8, live parity): pure vote preflight, then the
 * P&L-honest projection (paper accounting: accruals already booked in
 * cumulativeFeesClaimedUsd, pending = 0 exactly like live paper) and the
 * profit-only P&L gate. Confidence 1.0 via maybeTaExhaustionExit semantics.
 * Returns the live-shaped `[ta-exhaustion]` reasoning or null.
 */
function resolveTaExitReason(
  position: ReplayPosition,
  input: ReplayEvaluationInput,
): string | null {
  // Age is required context: defaulting a missing age to 0 would let a
  // minHold-0 policy vote on a newborn position (BR8 review).
  if (
    input.taCloses === undefined ||
    input.taPolicy === undefined ||
    input.positionAgeMs === undefined
  ) {
    return null;
  }
  const ageMs = input.positionAgeMs;
  const vote = taExhaustionVote({ closes: input.taCloses, ageMs, policy: input.taPolicy });
  if (vote === null) return null;
  const netPnlUsd = replayTaNetPnlUsd(position, input, ageMs);
  if (!taExhaustionPnlGateSatisfied(netPnlUsd)) {
    return null;
  }
  return taExhaustionReasoning(vote, netPnlUsd);
}

/**
 * Paper-accounting projection (replay is paper-only by construction; the
 * live hybrid PAPER_MODE_EXIT_LIVE projection is unmodeled — documented
 * scope): pending reads are 0 exactly like live paper, marks are known.
 */
function replayTaNetPnlUsd(
  position: ReplayPosition,
  input: ReplayEvaluationInput,
  ageMs: number,
): number {
  const cumulativeFees = position.cumulativeFeesClaimedUsd ?? 0;
  const cumulativeRewards = position.cumulativeRewardsClaimedUsd ?? 0;
  const rebalanceCosts = input.taRebalanceCostsUsd ?? 0;
  if (input.taProjectionCloseCostUsd !== undefined) {
    const gross =
      position.currentValueUsd +
      cumulativeFees +
      cumulativeRewards -
      position.depositedUsd -
      rebalanceCosts;
    return Number.isFinite(gross) ? gross - input.taProjectionCloseCostUsd : Number.NaN;
  }
  return taExhaustionNetPnlUsd({
    depositedUsd: position.depositedUsd,
    currentValueUsd: position.currentValueUsd,
    cumulativeFeesClaimedUsd: cumulativeFees,
    cumulativeRewardsClaimedUsd: cumulativeRewards,
    pendingFeesUsd: 0,
    pendingRewardsUsd: 0,
    rebalanceCostsUsd: rebalanceCosts,
    markKnown: true,
    entryOverheadKnown: true,
    transferFeeKnown: true,
    ageMs,
    paperTrading: true,
    swapCostPct: input.taCloseCosts?.swapCostPct,
    harvestCostUsd: input.taCloseCosts?.harvestCostUsd,
    conversionCostPct: input.taCloseCosts?.conversionCostPct,
    txCostUsd: input.taCloseCosts?.txCostUsd,
  });
}

/**
 * Yield-regression EXIT (BR9, live parity): measured fee APR decayed below
 * regressionPct × the entry-time baseline, after the economic maturity
 * window. Launch positions excluded (own lifecycle); modeled sources never
 * vote (datapi only, like live). Hold-bias suppresses in-range positions
 * not materially underwater. Confidence 1.0 (live).
 */
/** Current measured APR when the source qualifies for yield-regression. */
/**
 * Economic maturity (live `economicExitMature` parity). When the driver
 * supplies the close-cost knobs and the position age, this is the live
 * composition over this position's accrued fees — the same break-even hold
 * from one modeled round trip. Otherwise the caller's explicit verdict stands
 * (archives without a cost model), which is a caller contract rather than a
 * second policy: nothing here falls back to a *number*.
 */
function economicExitMature(position: ReplayPosition, input: ReplayEvaluationInput): boolean {
  const ageMs = input.positionAgeMs;
  if (input.closeCosts === undefined || ageMs === undefined || !Number.isFinite(ageMs)) {
    return input.yieldMature === true;
  }
  return economicExitMatureAt({
    ageMs,
    accruedFeesUsd: position.cumulativeFeesClaimedUsd ?? 0,
    positionSizeUsd: position.depositedUsd,
    costs: input.closeCosts,
    // Mirror live's validatedNumber: a non-finite fallback is the 12 h
    // default, never 0 — `resolveExitMaturityMs` sanitizes non-finite to
    // zero, which would make a fee-free position mature immediately.
    fallbackMs:
      input.minYieldExitAgeMs !== undefined && Number.isFinite(input.minYieldExitAgeMs)
        ? input.minYieldExitAgeMs
        : 43_200_000,
  });
}

function yieldCurrentAprPct(position: ReplayPosition, input: ReplayEvaluationInput): number | null {
  if (!economicExitMature(position, input)) return null;
  if (position.positionMode === "launch") return null;
  const pool = input.metrics.pool;
  if (pool.statsSource !== "datapi") return null;
  return pool.tvlUsd > 0 ? (pool.fees24hUsd * 365 * 100) / pool.tvlUsd : 0;
}

/**
 * ENTER-side volume-authenticity floor for a replay: the configured ENTER bar
 * (`ENTRY_VOLUME_AUTH_MIN`) raised to the pre-filter/EXIT bar
 * (`VOLUME_AUTH_THRESHOLD`), so the stricter gate never sits below the looser
 * one. Absent inputs fall back to the shipped defaults, which is what live uses.
 */
function entryVolumeAuthFloor(input: ReplayEvaluationInput): number {
  return Math.max(
    input.entryVolumeAuthMin ?? DEFAULT_ENTRY_VOLUME_AUTH_MIN,
    input.volumeAuthThreshold ?? DEFAULT_VOLUME_AUTH_THRESHOLD,
  );
}

/**
 * Volume-authenticity EXIT (BR11, live parity): measured volume whose
 * authenticity fell below threshold (no maturity gate). Hold-bias
 * suppresses in-range positions (fee-trend signal). Confidence 0.8 (live).
 * Lean kernel: `volume_auth_fires`.
 */
function resolveVolumeAuthReason(
  position: ReplayPosition,
  input: ReplayEvaluationInput,
): string | null {
  const threshold = input.volumeAuthThreshold ?? DEFAULT_VOLUME_AUTH_THRESHOLD;
  if (!hasMeasuredVolume(input.metrics)) return null;
  if (!volumeAuthBelowFloor(volumeAuthMilliOf(input.metrics), volumeAuthFloorMilli(threshold)))
    return null;
  if (input.holdBiasEnabled === true && position.outOfRange !== true) return null;
  return taggedExitReason(
    "volume-authenticity",
    `Volume authenticity ${input.metrics.volumeAuthenticity.toFixed(2)} below threshold`,
  );
}

/**
 * Normal-lane fee-decay EXIT (#575, live parity): measured datapi 1h fees
 * below decayPct × the per-position observed peak, after the minimum age and
 * positive-cent-peak cliff guard. Launch/hot-window lanes excluded. Hold-bias
 * suppresses in-range non-underwater positions when enabled. Confidence 0.8
 * (live).
 */
// oxlint-disable-next-line complexity -- optional replay inputs project onto the shared live exit predicate.
function resolveFeeDecayReason(
  position: ReplayPosition,
  input: ReplayEvaluationInput,
): string | null {
  if (input.feeDecayExitEnabled !== true) return null;
  const currentFees1hUsd = input.feeDecayCurrentFees1hUsd ?? null;
  const peakFees1hUsd = input.feeDecayPeakFees1hUsd ?? null;
  const decayPct = input.feeDecayExitPct ?? 0.25;
  const ageMs = input.positionAgeMs ?? Number.NaN;
  const fires = feeDecayExitFires({
    enabled: true,
    normalLane: isFeeDecayNormalLane(position.positionMode),
    ageMs,
    minAgeMs: input.feeDecayExitMinAgeMs ?? 900_000,
    decayPct,
    currentFees1hUsd,
    peakFees1hUsd,
    holdBiasEnabled: input.holdBiasEnabled === true,
    inRange: position.outOfRange !== true,
    nonUnderwater: position.currentValueUsd >= position.depositedUsd * 0.9,
  });
  if (!fires || currentFees1hUsd === null || peakFees1hUsd === null) return null;
  return taggedExitReason(
    "fee-decay",
    describeFeeDecayExit({
      currentFees1hUsd,
      peakFees1hUsd,
      decayPct,
      ageMs: Number.isFinite(ageMs) ? ageMs : 0,
    }),
  );
}

/**
 * Fee/IL EXIT (BR11, live parity): the shared `feeIlExitFires` predicate —
 * mature + measured fees + known bin utilization + ratio below the floor.
 * Hold-bias suppresses in-range positions not materially underwater.
 * Confidence 0.75 (live). Lean: `fee_exit_fires`.
 */
function resolveFeeIlReason(position: ReplayPosition, input: ReplayEvaluationInput): string | null {
  const fires = feeIlExitFires({
    feeIlRatio: input.metrics.feeIlRatio,
    feesMeasured: hasMeasuredFees(input.metrics),
    mature: economicExitMature(position, input),
    binUtilizationKnown: input.metrics.binUtilizationKnown,
  });
  if (!fires) return null;
  if (
    input.holdBiasEnabled === true &&
    position.outOfRange !== true &&
    position.currentValueUsd >= position.depositedUsd * 0.9
  ) {
    return null;
  }
  return taggedExitReason(
    "fee-il",
    `Fee/IL ratio ${input.metrics.feeIlRatio.toFixed(2)} below ${FEE_IL_EXIT_FLOOR}`,
  );
}

function resolveYieldRegressionReason(
  position: ReplayPosition,
  input: ReplayEvaluationInput,
): string | null {
  const currentAprPct = yieldCurrentAprPct(position, input);
  if (currentAprPct === null) return null;
  const entryAprPct = input.yieldEntryAprPct ?? null;
  // Mirror live validatedNumber: non-finite → default 0.5 (never disables).
  const regressionPct =
    input.yieldRegressionPct !== undefined && Number.isFinite(input.yieldRegressionPct)
      ? input.yieldRegressionPct
      : 0.5;
  if (!yieldRegressionFires({ entryAprPct, currentAprPct, regressionPct })) return null;
  if (
    input.holdBiasEnabled === true &&
    position.outOfRange !== true &&
    position.currentValueUsd >= position.depositedUsd * 0.9
  ) {
    return null;
  }
  return `[yield-regression] APR ${currentAprPct.toFixed(0)}% < ${(regressionPct * 100).toFixed(0)}% of entry ${(entryAprPct ?? 0).toFixed(0)}%`;
}

interface ReplayExitContext {
  readonly hotReason: string | null;
  readonly lossCapReason: string | null;
  readonly taReason: string | null;
  readonly ilDominanceReason: string | null;
  readonly volumeAuthReason: string | null;
  readonly feeDecayReason: string | null;
  readonly feeIlReason: string | null;
  readonly yieldReason: string | null;
  readonly trailingReason: string | null;
  /** EXIT confidence override (live: TA/IL 1.0, trailing 0.8); null = entry conf. */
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
  const breached = trailingDrawdownBreached({
    currentValueUsd: equityValueUsd,
    highestValueUsd: position.highestValueUsd,
    depositedUsd: position.depositedUsd,
    trailingStopPct: input.trailingStopPct,
  });
  const isLaunch = position.positionMode === "launch";
  const breachCount = nextTrailingBreachCount(isLaunch, breached, input.trailingBreachCount ?? 0);
  const requiredCycles = resolveConfirmCycles(input);
  const fires = !isLaunch && breached && breachCount >= requiredCycles;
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
 * via the ?? chain in decidePositionExit — when TA or IL-dominance fires, the
 * trailing check never runs and the breach counter is left UNTOUCHED
 * (neither incremented nor reset), exactly like the launch pass-through.
 */
function resolveTrailingOutcome(
  position: ReplayPosition | undefined,
  priorExitFired: boolean,
  input: ReplayEvaluationInput,
): TrailingStopOutcome {
  if (position === undefined) return { reason: null, breachCount: 0 };
  if (priorExitFired) {
    return { reason: null, breachCount: input.trailingBreachCount ?? 0 };
  }
  return resolveTrailingStop(position, input);
}

interface ExitPrelude {
  readonly taReason: string | null;
  readonly ilDominanceReason: string | null;
}

/** TA → IL-dominance prelude (live order; each short-circuits the next). */
function resolveTaAndIlReasons(
  position: ReplayPosition | undefined,
  input: ReplayEvaluationInput,
): ExitPrelude {
  const taReason = position !== undefined ? resolveTaExitReason(position, input) : null;
  // IL-dominance mirrors live: only when IL protection is on, the position
  // is out of range, IL is real, and it exceeds fees × factor and the USD
  // floor. Skipped (fail-open) on missing inputs — legacy caller default.
  const ilDominanceReason =
    taReason !== null
      ? null
      : resolveIlDominanceReason(
          position,
          input.ilProtectionEnabled === true,
          input.ilDominanceExitFactor ?? 2,
          input.ilDominanceMinUsd ?? 5,
        );
  return { taReason, ilDominanceReason };
}

interface DeterministicChain {
  readonly lossCapReason: string | null;
  readonly taReason: string | null;
  readonly ilDominanceReason: string | null;
  readonly volumeAuthReason: string | null;
  readonly feeDecayReason: string | null;
  readonly feeIlReason: string | null;
  readonly yieldReason: string | null;
}

/**
 * Deterministic exit chain in live order (lifecycle/W15 unmodeled in
 * replay): TA → IL → volume-auth → fee-decay → fee/IL → yield-regression.
 * Each fired reason short-circuits everything behind it (?? chain parity).
 */
// oxlint-disable-next-line complexity -- ordered exit chain mirrors live ?? chain.
function resolveDeterministicChain(
  position: ReplayPosition | undefined,
  input: ReplayEvaluationInput,
): DeterministicChain {
  const lossCapReason = resolveLossCapReason(position, input);
  const { taReason, ilDominanceReason } =
    lossCapReason === null
      ? resolveTaAndIlReasons(position, input)
      : { taReason: null, ilDominanceReason: null };
  const priorFired = () =>
    lossCapReason !== null || taReason !== null || ilDominanceReason !== null;
  const volumeAuthReason =
    position !== undefined && !priorFired() ? resolveVolumeAuthReason(position, input) : null;
  const feeDecayReason =
    position !== undefined && !priorFired() && volumeAuthReason === null
      ? resolveFeeDecayReason(position, input)
      : null;
  const feeIlReason =
    position !== undefined && !priorFired() && volumeAuthReason === null && feeDecayReason === null
      ? resolveFeeIlReason(position, input)
      : null;
  const yieldReason =
    position !== undefined &&
    !priorFired() &&
    volumeAuthReason === null &&
    feeDecayReason === null &&
    feeIlReason === null
      ? resolveYieldRegressionReason(position, input)
      : null;
  return {
    lossCapReason,
    taReason,
    ilDominanceReason,
    volumeAuthReason,
    feeDecayReason,
    feeIlReason,
    yieldReason,
  };
}

/**
 * Position loss cap (live `[position-loss-cap]`, AX-X): a mark PnL at or below
 * −(deposited × pct) EXITs age-free. Off by default so a replay without the
 * knob keeps its historical close sequence.
 */
function resolveLossCapReason(
  position: ReplayPosition | undefined,
  input: ReplayEvaluationInput,
): string | null {
  const pct = input.maxPositionLossPct;
  if (position === undefined || pct === undefined || !(pct > 0)) return null;
  const loss = {
    depositedUsd: position.depositedUsd,
    currentValueUsd: position.currentValueUsd,
    cumulativeFeesClaimedUsd: position.cumulativeFeesClaimedUsd ?? 0,
    cumulativeRewardsClaimedUsd: position.cumulativeRewardsClaimedUsd ?? 0,
    maxLossPct: pct,
  };
  return isPositionLossCapBreached(loss) ? positionLossCapReasoning(loss) : null;
}

/**
 * Hot-window lane ownership (AX-P): a hot-mode position with lane config
 * supplied is governed ONLY by the hot lifecycle — generic exits and the
 * trailing stop are skipped and the breach counter passes through untouched
 * (live Phase1/Phase2 `continue` for hot positions). Null = not a hot window.
 */
function resolveHotWindowExitContext(input: ReplayEvaluationInput): ReplayExitContext | null {
  const { position, hotWindow } = input;
  if (position === undefined || hotWindow === undefined) return null;
  if (position.positionMode !== "hot-window") return null;
  return assembleExitContext(
    true,
    resolveHotWindowReason(position, input),
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    { reason: null, breachCount: input.trailingBreachCount ?? 0 },
  );
}

/** TA → IL → volume-auth → fee-decay → fee/IL → yield → trailing prelude. */
function resolveReplayExitContext(input: ReplayEvaluationInput): ReplayExitContext {
  const position = input.position;
  const hotContext = resolveHotWindowExitContext(input);
  if (hotContext !== null) return hotContext;
  const {
    lossCapReason,
    taReason,
    ilDominanceReason,
    volumeAuthReason,
    feeDecayReason,
    feeIlReason,
    yieldReason,
  } = resolveDeterministicChain(position, input);
  const trailing = resolveTrailingOutcome(
    position,
    lossCapReason !== null ||
      taReason !== null ||
      ilDominanceReason !== null ||
      volumeAuthReason !== null ||
      feeDecayReason !== null ||
      feeIlReason !== null ||
      yieldReason !== null,
    input,
  );
  return assembleExitContext(
    position !== undefined,
    null,
    lossCapReason,
    taReason,
    ilDominanceReason,
    volumeAuthReason,
    feeDecayReason,
    feeIlReason,
    yieldReason,
    trailing,
  );
}

/** Action + confidence assembly for the exit prelude (live confidences). */
function assembleExitContext(
  hasPosition: boolean,
  hotReason: string | null,
  lossCapReason: string | null,
  taReason: string | null,
  ilDominanceReason: string | null,
  volumeAuthReason: string | null,
  feeDecayReason: string | null,
  feeIlReason: string | null,
  yieldReason: string | null,
  trailing: TrailingStopOutcome,
): ReplayExitContext {
  // Live confidences by reason, in chain order (first fired wins).
  const confidenceLadder: ReadonlyArray<readonly [string | null, number]> = [
    [hotReason, 1],
    [lossCapReason, 1],
    [taReason, 1],
    [ilDominanceReason, 1],
    [yieldReason, 1],
    [feeDecayReason, 0.8],
    [feeIlReason, 0.75],
    [volumeAuthReason, 0.8],
    [trailing.reason, 0.8],
  ];
  const fired = confidenceLadder.find(([reason]) => reason !== null);
  const action = fired !== undefined ? "EXIT" : hasPosition ? "HOLD" : "ENTER";
  return {
    hotReason,
    lossCapReason,
    taReason,
    ilDominanceReason,
    volumeAuthReason,
    feeDecayReason,
    feeIlReason,
    yieldReason,
    trailingReason: trailing.reason,
    exitConfidence: fired?.[1] ?? null,
    trailingBreachCount: trailing.breachCount,
    action,
  };
}

export function evaluateReplayPool(input: ReplayEvaluationInput): ReplayEvaluation {
  const {
    hotReason,
    lossCapReason,
    taReason,
    ilDominanceReason,
    volumeAuthReason,
    feeDecayReason,
    feeIlReason,
    yieldReason,
    trailingReason,
    exitConfidence,
    trailingBreachCount,
    action,
  } = resolveReplayExitContext(input);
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
    reasoning: describeReplayDecision(
      action,
      hotReason,
      lossCapReason,
      taReason,
      ilDominanceReason,
      volumeAuthReason,
      feeDecayReason,
      feeIlReason,
      yieldReason,
      trailingReason,
    ),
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
