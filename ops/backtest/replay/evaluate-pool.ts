/**
 * Offline replay decision kernel — thin adapter over the unified pure
 * `decidePool` core (#889 Slice 1).
 *
 * `evaluateReplayPool` constructs the edge-quantized `QuantizedPoolContext`
 * from its input struct and delegates to `decidePool`. The replay input /
 * output contract stays unchanged so backtest drivers, recorded-cycle tests
 * and the live-vs-replay parity harness consume the same shapes as before.
 */
import type { AgentDecision, PoolMetrics, SignalWeights } from "../../../engine/types.js";
import type { RiskConfig } from "../../../engine/risk-service.js";
import type { CloseCostKnobs } from "../../../engine/hold-policy.js";
import type { TaExhaustionPolicy } from "../../../engine/ta-exhaustion.js";
import type { HotWindowConfig } from "../../../engine/hot-window.js";
import {
  buildQuantizedAccountFacts,
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
  buildQuantizedPositionFacts,
} from "../../../engine/cycle/quantized-pool-context.js";
import { decidePool, decidePoolResultToReplayFields } from "./decide-pool.js";
import { bloodReplayKernels } from "./replay-kernels.js";
import { ReplayKernelSession } from "./kernel-batch.js";

export { trailingStopFires } from "../../../engine/cycle/decide-pool.js";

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
  /** Active bin when the range was opened / last re-anchored (SOL bid runaway anchor). */
  readonly entryActiveBinId?: number | null;
  /** Proven fill evidence for a below-market SOL hot bid (in-band/deep tick or fees). */
  readonly solBidFilled?: boolean | undefined;
  /** Launch-mode positions are exempt from the generic trailing stop. */
  readonly positionMode?: "launch" | "normal" | "normal-bidask" | "hot-window";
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
   * (live `TRAILING_STOP_CONFIRM_MS`-derived cycles, default 2). Absent = 1
   * (legacy immediate-fire for pre-confirm kernel callers; the driver
   * supplies it).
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
   * bear lane compute it via assessTaSignal + the Blood `ta_enter_blocked` kernel.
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
  readonly hotWindow?:
    | {
        readonly config: HotWindowConfig;
        readonly halted: boolean;
        /** Opt-in single-sided SOL bid lane config (absent = symmetric lane). */
        readonly solBid?:
          | {
              readonly enabled: boolean;
              readonly depthPct?: number | null | undefined;
              readonly topOffsetPct?: number | null | undefined;
              readonly runawayPct?: number | null | undefined;
              readonly exitOnBelowRange?: boolean | undefined;
            }
          | undefined;
      }
    | undefined;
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

function replayLane(input: ReplayEvaluationInput): "normal" | "launch" | "hot-window" {
  const mode = input.position?.positionMode;
  return mode === "launch" || mode === "hot-window" ? mode : "normal";
}

function buildReplayContext(input: ReplayEvaluationInput) {
  const pool = buildQuantizedPoolFacts({
    poolAddress: input.poolAddress,
    pool: input.metrics.pool,
    metrics: input.metrics,
    netDriftBins: input.netDriftBins ?? 0,
    activeBinId: input.activeBinId,
  });
  const position =
    input.position === undefined
      ? null
      : buildQuantizedPositionFacts({
          positionId: input.position.positionPubKey,
          positionPubKey: input.position.positionPubKey,
          positionMode: input.position.positionMode ?? "normal",
          lowerBinId: input.position.lowerBinId,
          upperBinId: input.position.upperBinId,
          depositedUsd: input.position.depositedUsd,
          currentValueUsd: input.position.currentValueUsd,
          highestValueUsd: input.position.highestValueUsd,
          cumulativeFeesClaimedUsd: input.position.cumulativeFeesClaimedUsd,
          cumulativeRewardsClaimedUsd: input.position.cumulativeRewardsClaimedUsd,
          entryAmountXUsd: input.position.entryAmountXUsd,
          entryAmountYUsd: input.position.entryAmountYUsd,
          entryActiveBinId: input.position.entryActiveBinId,
          solBidFilled: input.position.solBidFilled,
          hodlValueUsd: input.position.hodlValueUsd,
          outOfRange: input.position.outOfRange === true,
          ageMs: input.positionAgeMs,
          trailingBreachCount: input.trailingBreachCount,
          entryAprPct: input.yieldEntryAprPct ?? undefined,
          feeDecayCurrentFees1hUsd: input.feeDecayCurrentFees1hUsd,
          feeDecayPeakFees1hUsd: input.feeDecayPeakFees1hUsd,
          taCloses: input.taCloses,
          staleRead: false,
          poolStateFresh: true,
          valueMarkKnown: true,
        });
  const account = buildQuantizedAccountFacts(
    {
      portfolioValueUsd: input.portfolioValueUsd,
      walletBalanceUsd: input.walletBalanceUsd,
      recentPnlUsd: input.recentPnlUsd,
      proposedSizeUsd: input.proposedSizeUsd,
      openPositions: input.openPositions.map((open) => ({
        positionId: open.positionPubKey,
        poolAddress: open.poolAddress,
        lowerBinId: open.lowerBinId,
        upperBinId: open.upperBinId,
        depositedUsd: open.depositedUsd,
        currentValueUsd: open.currentValueUsd,
      })),
      activeBinId: input.activeBinId,
    },
    input.poolAddress,
  );
  const policy = buildQuantizedDecisionPolicy({
    lane: replayLane(input),
    ilProtectionEnabled: input.ilProtectionEnabled === true,
    minFeeIlRatio: input.minFeeIlRatio,
    entryVolumeAuthMin: input.entryVolumeAuthMin,
    volumeAuthThreshold: input.volumeAuthThreshold,
    maxNegativeDriftBins: input.maxNegativeDriftBins,
    weightedEntryScoreThreshold: input.weightedEntryScoreThreshold,
    momentumReferenceBins: input.momentumReferenceBins,
    momentumConfBoost: input.momentumConfBoost,
    momentumScoreWeight: 0.15,
    signalWeights: input.signalWeights,
    trailingStopPct: input.trailingStopPct,
    trailingStopConfirmCycles: input.trailingStopConfirmCycles,
    maxPositionLossPct: input.maxPositionLossPct,
    closeCosts: input.closeCosts,
    minYieldExitAgeMs: input.minYieldExitAgeMs,
    yieldMature: input.yieldMature === true,
    yieldRegressionPct: input.yieldRegressionPct,
    holdBiasEnabled: input.holdBiasEnabled === true,
    ilDominanceExitFactor: input.ilDominanceExitFactor,
    ilDominanceMinUsd: input.ilDominanceMinUsd,
    feeDecayExitEnabled: input.feeDecayExitEnabled === true,
    feeDecayExitPct: input.feeDecayExitPct,
    feeDecayExitMinAgeMs: input.feeDecayExitMinAgeMs,
    taPolicy: input.taPolicy,
    taRebalanceCostsUsd: input.taRebalanceCostsUsd,
    taProjectionCloseCostUsd: input.taProjectionCloseCostUsd,
    taCloseCosts: input.taCloseCosts,
    taEnterBlocked: input.taEnterBlocked === true,
    hotWindow: input.hotWindow,
    minPoolTvlUsd: input.minPoolTvlUsd,
    entrySizeFloorUsd: input.entrySizeFloorUsd,
    minEntrySizeUsd: input.minEntrySizeUsd,
    minEntrySizePct: input.minEntrySizePct,
    maxEntrySizeUsd: input.maxEntrySizeUsd,
    maxEntrySizePct: input.maxEntrySizePct,
    expectedProfit: input.expectedProfit,
    risk: input.risk,
  });
  return buildQuantizedPoolContext({ pool, position, account, policy });
}

/**
 * Evaluate one replay tick, dispatching its `decide-guards` kernels through the
 * batched Blood seam. Pass a shared `ReplayKernelSession` to reuse resolved
 * kernel inputs across a whole backtest run.
 */
export async function evaluateReplayPool(
  input: ReplayEvaluationInput,
  session: ReplayKernelSession = new ReplayKernelSession(),
): Promise<ReplayEvaluation> {
  const context = buildReplayContext(input);
  const result = await session.run((resolver) => decidePool(context, bloodReplayKernels(resolver)));
  const fields = decidePoolResultToReplayFields(result);
  const decision: AgentDecision = {
    action: result.action,
    poolAddress: input.poolAddress,
    confidence: fields.confidence,
    reasoning: result.reasoning,
    ...(result.action === "ENTER" && { positionSizeUsd: fields.positionSizeUsd }),
  };
  const evaluation: ReplayEvaluation = {
    decision,
    riskApproved: result.riskApproved,
    riskReason: result.riskReason,
    adjustedSizeUsd: fields.adjustedSizeUsd,
    trailingBreachCount: result.trailingBreachCount,
    ...(result.rejectTag !== null && { rejectTag: result.rejectTag }),
  };
  return evaluation;
}
