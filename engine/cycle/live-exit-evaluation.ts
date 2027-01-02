/**
 * Per-position EXIT evaluation helpers (deterministic exits, fee death, IL,
 * trailing stop, lifecycle/W15 exits) extracted from program.ts.
 */

import { setBoundedMap } from "../bounded-collections.js";
import { PositionRecord } from "../db-service.js";
import { taggedExitReason } from "../exit-reason.js";
import { isFeeDecayNormalLane, measureFeeDecayFees1h } from "../fee-decay-exit.js";
import { closeCostKnobsFromConfig } from "../close-costs.js";
import { evaluateFeeIlExit, evaluateYieldRegressionExit } from "./decide-pool.js";
import {
  evaluateHoldBiasSuppressionKernel,
  evaluateYieldRegressionDecisionKernel,
} from "./decide-guards-kernels.js";
import { evaluateLiveFeeIlExit } from "./fee-il-live-kernels.js";
import { evaluateLiveVolumeAuthExit } from "./blood-volume-auth-exit.js";
import { evaluateLiveTrailingStopExit } from "./capital-exit-kernels.js";
import { evaluateLiveFeeDecayExit } from "./fee-decay-kernels.js";
import {
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPositionFacts,
  withQuantizedPosition,
  type QuantizedDecisionPolicy,
  type QuantizedPoolContext,
  type QuantizedPositionInput,
} from "./quantized-pool-context.js";
import { economicExitRoundTripCostUsd } from "../hold-policy.js";
import { evaluateAgeExitReason } from "./live-exit-age-gates.js";
import {
  EXIT_LADDER_GATES,
  emptyExitLadderGates,
  evaluateExitLadderOracle,
  type ExitLadderGate,
  type ExitLadderGates,
} from "../blood-exit-ladder.js";
import {
  emptyDeterministicExitGates,
  evaluateExitOrderingOracle,
  type DeterministicExitGates,
  type ExitOrderingInput,
} from "../blood-exit-ordering.js";
import {
  resolveBloodOrchestratorExitLadder,
  resolveBloodOrchestratorExitOrdering,
} from "./blood-orchestrator-shadow.js";
import { parseJsonMetadata, parsePaperEnterRealityMeta } from "../paper-ledger.js";
import { computeHodlValueUsd } from "../pnl.js";
import { isHotWindowSolBidPosition } from "../hot-window-sol-bid.js";
import { normalBidAskAboveRangeExitReason } from "../normal-bidask-lifecycle.js";
import { evaluateOorAboveMinNetFloor } from "../oor-above-net-floor.js";
import {
  positionLossCapReasoning,
  positionLossFraction,
  resolveEffectiveMaxPositionLossPct,
} from "../position-loss-cap.js";

import {
  DEFAULT_TREMOR_EXIT_BOUNCE_PCT,
  DEFAULT_TREMOR_EXIT_DROP_PCT,
  DEFAULT_TREMOR_EXIT_MIN_DROPS,
  type TremorExitVerdict,
} from "../tremor-exit.js";
import {
  DEFAULT_THESIS_BREAK_CONFIRM_CYCLES,
  DEFAULT_THESIS_BREAK_MIN_HOLD_MIN,
  evaluateThesisBreakMcapStop,
  resolveNonMajorLegMarketCapUsd,
} from "../thesis-break.js";
import { evaluateTrailingTakeProfit } from "../blood-trailing-tp-kernels.js";
import { staleReadForcedExitReasoning } from "../stale-position-read.js";
import {
  TA_EXHAUSTION_MIN_POINTS,
  resolveTaExhaustionPolicy,
  type TaExhaustionPolicy,
} from "../ta-exhaustion.js";
import {
  evaluateDustExitKernel,
  evaluateEconomicExitMaturityKernel,
  evaluateLossMagnitudeKernel,
  evaluateTaExhaustionVoteKernel,
  evaluateTaMaturityFloorKernel,
} from "../blood-exit-ta-guard-kernels.js";
import { maybeTaExhaustionExitKernel } from "./ta-profit-floor-kernels.js";
import { assessTaSignal, isTaProfitLock } from "../ta-signals.js";
import { evaluateTpLadder, parseTpLadder } from "../tp-ladder.js";
import { isTvlDropContradictedByOnChain } from "../tvl-drop-guard.js";
import { AgentDecision } from "../types.js";
import { MAX_TRACKED_POOL_STATE, MAX_WARNED_POOLS, logger } from "./cycle-support.js";
import { isIlDominant, trailingEquityUsd } from "./launch-helpers.js";
import { quoteAdjustedHodlUsd } from "./position-mark.js";
import {
  evaluateMakerUnwindWiring,
  makerUnwindFactsForPosition,
  type MakerUnwindWiringVerdict,
} from "./live-maker-unwind-wiring.js";
import { evaluateTremorExitKernel } from "./blood-exit-pipeline.js";
import { deriveVolatilityScaledTrailingStopPct } from "../config/derived-policy.js";
import { DEFAULT_VOLATILITY_EXIT_PRICE_BPS, priceBpsFromStddevBins } from "../volatility-units.js";
import { isStaleRead } from "./pool-frame-helpers.js";
import { createLiveTaProjection } from "./live-ta-projection.js";
import { createLaunchExitHelpers } from "./live-exit-launch.js";
import { failOpenPromise } from "../promise-seam.js";
import { evaluateWaveRidingExitGate } from "./wave-riding-exit-gate.js";
import { readSnapshotSeries } from "./snapshot-history.js";
import { rwaMarketHoursExitReason } from "./rwa-market-hours-gate.js";
import { evaluatePostEntrySecurityExit } from "./post-entry-security-gate.js";
import type { PostEntrySecurityVerdict } from "../post-entry-security-recheck.js";
import {
  bonusStageExitReason,
  bonusStageIsActive,
  buildDustExitReasoning,
  buildW15ExitReasoning,
} from "./program-policy.js";
import * as Effect from "effect/Effect";
import type { BonusStageVerdict } from "../bonus-stage.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type {
  IlDominanceSignal,
  LifecycleExit,
  PoolStateExitContext,
} from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { laneIdOf, readFiniteLaneNumber, thresholdsFor } from "./runtime-lane-helpers.js";

/** Wall-clock confirmation window label for the trailing-stop EXIT reasoning. */
function trailingStopWindowLabel(config: {
  readonly trailingStopConfirmMs?: number | undefined;
  readonly trailingStopConfirmCycles: number;
  readonly scanIntervalMs?: number | undefined;
}): string {
  const cadenceMs = config.scanIntervalMs ?? 600_000;
  const windowMs = config.trailingStopConfirmMs ?? config.trailingStopConfirmCycles * cadenceMs;
  return Number.isFinite(windowMs) ? ` [window ${windowMs}ms @ ${cadenceMs}ms cycle]` : "";
}

/**
 * The position's non-refundable entry overhead for the OOR-above net floor.
 * Live rows and NEW paper rows carry it on the record (`positions.entry_overhead_usd`).
 * Legacy paper rows (created before the row stamp) persisted it ONLY on their
 * ENTER event metadata, so that is the fallback — read once, and only when the
 * floor is armed and the column is missing. New paper entries stamp the column,
 * so the fallback costs nothing on the normal path. Any read/parse failure is
 * unknown overhead: the floor fails SAFE and allows the exit.
 */
function entryOverheadForFloor(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
): Effect.Effect<number | null | undefined, never> {
  if (pos.entryOverheadUsd !== null && pos.entryOverheadUsd !== undefined) {
    return Effect.succeed(pos.entryOverheadUsd);
  }
  if (pos.positionPubKey !== null) return Effect.succeed(pos.entryOverheadUsd);
  return rt.db.getPositionEventsByPosition(pos.positionId).pipe(
    Effect.map(
      (events) => parsePaperEnterRealityMeta(events, pos.positionId)?.entryOverheadUsd ?? null,
    ),
    Effect.catch(() => Effect.succeed(null)),
  );
}

/**
 * Fee-included net-PnL floor for ONLY the discretionary
 * `[oor-above-profit-lock]` exit. Disabled at 0 (byte-identical); unknown
 * valuation/overhead fails SAFE (allows the exit). Sovereign exits never
 * consult this predicate.
 */
function oorAboveProfitLockAllowed(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
): Effect.Effect<boolean, never> {
  const minNetUsd = rt.config.singleSidedOorAboveMinNetUsd ?? 0;
  if (!(minNetUsd > 0)) return Effect.succeed(true);
  return entryOverheadForFloor(rt, pos).pipe(
    Effect.map((entryOverheadUsd) => {
      const verdict = evaluateOorAboveMinNetFloor({
        minNetUsd,
        depositedUsd: pos.depositedUsd,
        currentValueUsd: pos.currentValueUsd,
        cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
        cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
        entryOverheadUsd,
        unclaimedFeesIncludedInCurrentValue: false,
      });
      if (verdict.allowed) return true;
      logger.debug("[oor-above-profit-lock] suppressed — fee-included net below floor", {
        pool: pos.poolAddress,
        positionId: pos.positionId,
        feeIncludedNetUsd: verdict.feeIncludedNetUsd,
        minNetUsd,
        reason: verdict.reason,
      });
      return false;
    }),
  );
}

/** Drop maker-unwind windows for positions no longer tracked (closed rows). */
function pruneMakerUnwindWindows(
  rt: LiveProgramRuntime,
  activePositionIds: ReadonlySet<string>,
): void {
  const tracker = rt.makerUnwindStartedAtMs;
  if (tracker === undefined) return;
  for (const positionId of tracker.keys()) {
    if (!activePositionIds.has(positionId)) tracker.delete(positionId);
  }
}

type ExitEvaluationHelpers = Pick<
  LivePoolFrame,
  | "computePositionHodlUsd"
  | "computeIlDominance"
  | "evaluateFallenAngelExit"
  | "evaluateTpTargetExit"
  | "measureLaunchFees1h"
  | "describeLaunchExitReason"
  | "evaluateLaunchTpExit"
  | "launchExitEvaluation"
  | "evaluateLaunchExit"
  | "sizeScaleInTopUp"
  | "emitScaleInDecision"
  | "maybeScaleInRunner"
  | "conf1PositionExit"
  | "maybePositionLossCapExit"
  | "checkDeterministicExits"
  | "checkVolumeAuthExit"
  | "economicExitMature"
  | "checkFeeDecayExit"
  | "checkWaveRidingExit"
  | "checkFeeDeathExit"
  | "checkFeeIlExit"
  | "checkYieldRegressionExit"
  | "checkTrailingTpExit"
  | "checkTrailingStopExit"
  | "maybeScaleInRunnerForDecision"
  | "firstEconomicExit"
  | "decidePositionExit"
  | "alertW15Signals"
  | "evaluateLaunchLifecycleForPosition"
  | "resolvePoolStateExitContext"
  | "runPhase1ExitEvaluation"
  | "pushHotBidSovereignExits"
>;

export function createExitEvaluationHelpers(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): ExitEvaluationHelpers {
  const {
    measureLaunchFees1h,
    describeLaunchExitReason,
    evaluateLaunchTpExit,
    launchExitEvaluation,
    evaluateLaunchExit,
    sizeScaleInTopUp,
    emitScaleInDecision,
    maybeScaleInRunner,
  } = createLaunchExitHelpers(rt, frame);
  /**
   * Effective trailing stop for this pool-cycle. Tier 0 profiles (T1-14) scale
   * the envelope-derived trailing stop by measured pool volatility relative to
   * `VOLATILITY_EXIT_PRICE_BPS`; unknown volatility keeps the static 2/3 ×
   * `max_loss_pct` fallback and an explicit `TRAILING_STOP_PCT` always wins.
   * Non-Tier-0 profiles keep the loaded value byte-for-byte.
   */
  function exitTrailingStopPct(): number {
    if (rt.config.tier0Active !== true) return rt.config.trailingStopPct;
    const volatilityPriceBps = priceBpsFromStddevBins(frame.volatilityStddev, frame.pool.binStep);
    return deriveVolatilityScaledTrailingStopPct({
      maxLossPct: rt.config.maxLossPct ?? null,
      staticFallbackPct: rt.config.trailingStopPct,
      explicitTrailingStopPct:
        rt.config.trailingStopPctExplicit === true ? rt.config.trailingStopPct : null,
      volatilityPriceBps,
      referenceVolatilityBps: rt.config.volatilityExitPriceBps ?? DEFAULT_VOLATILITY_EXIT_PRICE_BPS,
    }).value;
  }
  /**
   * Quantized exit policy for a position's lane (evolved lane volume-auth
   * threshold + the live exit config knobs). Built once per exit evaluation
   * and fed to the unified pure exit verdicts (#889 Slice 1).
   */
  function liveExitPolicyFor(pos: PositionRecord): QuantizedDecisionPolicy {
    return buildQuantizedDecisionPolicy({
      lane: laneIdOf(pos.positionMode),
      ilProtectionEnabled: rt.config.ilProtectionEnabled === true,
      volumeAuthThreshold: thresholdsFor(rt, pos).volumeAuthThreshold,
      entryVolumeAuthMin: rt.config.entryVolumeAuthMin,
      trailingStopPct: exitTrailingStopPct(),
      trailingStopConfirmCycles: rt.config.trailingStopConfirmCycles,
      maxPositionLossPct: resolveEffectiveMaxPositionLossPct(rt.config, pos),
      closeCosts: closeCostKnobsFromConfig(rt.config),
      minYieldExitAgeMs: rt.config.minYieldExitAgeMs,
      yieldRegressionPct: rt.config.yieldRegressionExitPct,
      holdBiasEnabled: rt.config.holdBiasEnabled === true,
      ilDominanceExitFactor: rt.config.ilDominanceExitFactor,
      ilDominanceMinUsd: rt.config.ilDominanceMinUsd,
      feeDecayExitEnabled: rt.config.feeDecayExitEnabled === true,
      feeDecayExitPct: rt.config.feeDecayExitPct,
      feeDecayExitMinAgeMs: rt.config.feeDecayExitMinAgeMs,
      trailingWindowSuffix: trailingStopWindowLabel(rt.config),
    });
  }
  /** Immutable quantized context for one position exit evaluation. */
  function liveExitContextFor(
    pos: PositionRecord,
    overrides: Partial<QuantizedPositionInput> = {},
  ): QuantizedPoolContext {
    const position = buildQuantizedPositionFacts({
      positionId: pos.positionId,
      positionPubKey: pos.positionPubKey ?? undefined,
      positionMode:
        pos.positionMode === "launch" ||
        pos.positionMode === "hot-window" ||
        pos.positionMode === "fallen-angel"
          ? pos.positionMode
          : "normal",
      lowerBinId: pos.lowerBinId,
      upperBinId: pos.upperBinId,
      depositedUsd: pos.depositedUsd,
      currentValueUsd: pos.currentValueUsd,
      highestValueUsd: pos.highestValueUsd,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
      entryAmountXUsd: pos.entryAmountXUsd,
      entryAmountYUsd: pos.entryAmountYUsd,
      outOfRange: pos.outOfRangeSince !== null,
      ageMs: Math.max(Date.now() - pos.timestamp, 0),
      trailingBreachCount: rt.trailingStopBreachCount.get(pos.positionId) ?? 0,
      staleRead: isStaleRead(frame, pos),
      poolStateFresh: frame.poolStateFresh,
      valueMarkKnown: pos.valueMarkKnown === true,
      ...overrides,
    });
    return withQuantizedPosition(
      buildQuantizedPoolContext({ pool: frame.quantizedPool, policy: liveExitPolicyFor(pos) }),
      position,
    );
  }
  /** HODL benchmark USD for a position (entry legs repriced, quote-USD
   *  adjusted like the mark), or null when entry legs are unknown. */
  function computePositionHodlUsd(pos: PositionRecord): number | null {
    if (pos.entryAmountXUsd == null || pos.entryAmountYUsd == null || pos.entryPriceUsd == null) {
      return null;
    }
    const hodlLegacyUsd = computeHodlValueUsd(
      pos.entryAmountXUsd,
      pos.entryAmountYUsd,
      pos.entryPriceUsd,
      frame.pool.currentPrice,
    );
    // Same quote-USD repricing as the mark (#325): comparing a USD mark
    // against a quote-units HODL would fabricate IL on a quote drop.
    return hodlLegacyUsd === null ? null : quoteAdjustedHodlUsd(pos, frame.pool, hodlLegacyUsd);
  }
  // IL-dominance pre-check: fires only when IL protection is enabled, the
  // position is actively out of range (fees stopped accruing → pure IL
  // bleed), entry legs are known, and unrealized IL exceeds cumulative
  // fees by the configured factor and the USD floor.
  function computeIlDominance(pos: PositionRecord): IlDominanceSignal | null {
    if (
      // Mark-projection gate (HODL − currentValue): never vote on a blind mark.
      !isStaleRead(frame, pos) &&
      pos.valueMarkKnown === true &&
      rt.config.ilProtectionEnabled === true &&
      pos.outOfRangeSince !== null &&
      pos.entryAmountXUsd != null &&
      pos.entryAmountYUsd != null &&
      pos.entryPriceUsd != null
    ) {
      // currentValueUsd is the heuristic estimatePositionValue mark
      // refreshed in the per-position value loop above, not an oracle
      // price; the HODL benchmark is the real on-chain entry legs.
      const hodlValueUsd = frame.computePositionHodlUsd(pos);
      if (hodlValueUsd !== null) {
        const ilUsd = hodlValueUsd - pos.currentValueUsd;
        const feesClaimedUsd = pos.cumulativeFeesClaimedUsd;
        if (
          isIlDominant(
            ilUsd,
            feesClaimedUsd,
            rt.config.ilDominanceExitFactor,
            rt.config.ilDominanceMinUsd,
          )
        ) {
          return { ilUsd, hodlValueUsd, feesClaimedUsd };
        }
      }
    }
    return null;
  }
  // Fallen-angel lifecycle (Wave 19): TP-ladder rung or invalidation stop.
  function evaluateFallenAngelExit(pos: PositionRecord): LifecycleExit | null {
    if (rt.config.fallenAngelEnabled === true && pos.positionMode === "fallen-angel") {
      const faLadderParsed = parseTpLadder(pos.tpLadderJson);
      if (faLadderParsed !== null && pos.invalidationStopPrice != null) {
        const faEval = evaluateTpLadder(
          frame.pool.currentPrice,
          faLadderParsed,
          pos.invalidationStopPrice,
        );
        if (faEval.status === "invalidation") {
          return {
            reasoning: `[fa-invalidation] Price ${frame.pool.currentPrice.toFixed(6)} <= invalidation stop ${pos.invalidationStopPrice.toFixed(6)} — thesis broken`,
          };
        }
        if (faEval.status === "tp" && faEval.rungReached) {
          return {
            // Truthful full-exit semantics: the rung fraction is nominal
            // metadata only — exitPosition is full-close-only, so any reached
            // rung closes the WHOLE position and no remainder is re-opened.
            reasoning: `[fa-tp-ladder] Price ${frame.pool.currentPrice.toFixed(6)} reached target ${faEval.rungReached.targetPrice.toFixed(6)} — full exit of the whole position (rung fraction ${(faEval.scaleOutFraction ?? 0) * 100}% is nominal: full-close-only, no partial scale-out or automatic remainder re-open)`,
          };
        }
      }
    }
    return null;
  }
  const taProjection = createLiveTaProjection(rt, frame);
  /** Target price when a normal-lane TP ladder's rung is reached, else null. */
  function tpTargetRungTargetPrice(pos: PositionRecord): number | null {
    if (pos.positionMode === "fallen-angel" || pos.tpLadderJson == null) return null;
    if ((rt.config.takeProfitEnabled ?? false) !== true) return null;
    const tpLadderParsed = parseTpLadder(pos.tpLadderJson);
    if (tpLadderParsed === null) return null;
    const tpEval = evaluateTpLadder(
      frame.pool.currentPrice,
      tpLadderParsed,
      // The normal lane stores an invalidation price (entry ×
      // (1 − trailingStopPct)), so evaluateTpLadder can return
      // "invalidation". This branch deliberately ignores that status:
      // the trailing stop and the loss-side exits own the downside.
      // 0 is only the fallback for a legacy row with no stored price.
      pos.invalidationStopPrice ?? 0,
    );
    if (tpEval.status !== "tp" || !tpEval.rungReached) return null;
    return tpEval.rungReached.targetPrice;
  }
  function tpProfitGateProjectedNetPnlUsd(
    pos: PositionRecord,
    minNetUsd: number,
  ): Effect.Effect<number | null, never> {
    return taProjection.projectPositionNetPnlUsd(pos).pipe(
      Effect.map((projectedNetPnlUsd) => {
        if (Number.isFinite(projectedNetPnlUsd) && projectedNetPnlUsd >= minNetUsd) {
          return projectedNetPnlUsd;
        }
        logger.debug("[tp-target] skipped — projected net PnL below floor or unknown", {
          pool: frame.poolAddress,
          positionId: pos.positionId,
          projectedNetPnlUsd: Number.isFinite(projectedNetPnlUsd) ? projectedNetPnlUsd : null,
          minNetUsd,
        });
        return null;
      }),
    );
  }
  // Normal-lane take-profit: a non-FA position carrying a single-rung TP
  // ladder exits deterministically at its rung — profits lock BEFORE the
  // loss-side exits. The ladder's "invalidation" status fires nothing here.
  // Profit-gated (`TAKE_PROFIT_MIN_NET_USD`, default $0.05): price reaching
  // the rung is not enough — the projected net PnL must be KNOWN and at or
  // above the floor, so a single-sided-Y position whose price rallied without
  // inventory gain never closes at a loss claiming take-profit. `0` disables
  // the check.
  function evaluateTpTargetExit(pos: PositionRecord): Effect.Effect<LifecycleExit | null, never> {
    const targetPrice = tpTargetRungTargetPrice(pos);
    if (targetPrice === null) return Effect.succeed(null);
    const minNetUsd = rt.config.takeProfitMinNetUsd ?? 0.05;
    const baseReasoning = `[tp-target] Price ${frame.pool.currentPrice.toFixed(6)} reached target ${targetPrice.toFixed(6)} — take profit`;
    if (!(Number.isFinite(minNetUsd) && minNetUsd > 0)) {
      return Effect.succeed({ reasoning: baseReasoning });
    }
    return tpProfitGateProjectedNetPnlUsd(pos, minNetUsd).pipe(
      Effect.map((projectedNetPnlUsd) =>
        projectedNetPnlUsd === null
          ? null
          : { reasoning: `${baseReasoning} (projected net $${projectedNetPnlUsd.toFixed(2)})` },
      ),
    );
  }
  /** Lifecycle + pool-degradation EXIT gates (fa → launch → tp → W15 → IL → loss-cap → dust → TVL). */
  function conf1PositionExit(pos: PositionRecord, reasoning: string): AgentDecision {
    return {
      action: "EXIT",
      poolAddress: frame.poolAddress,
      positionId: pos.positionId,
      confidence: 1,
      reasoning,
    };
  }
  function maybePositionLossCapExit(
    pos: PositionRecord,
  ): Effect.Effect<AgentDecision | null, never> {
    const lossInput = {
      depositedUsd: pos.depositedUsd,
      currentValueUsd: pos.currentValueUsd,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
      maxLossPct: resolveEffectiveMaxPositionLossPct(rt.config, pos),
    };
    return failOpenPromise(
      "live-exit.loss-cap-blood",
      () => evaluateLossMagnitudeKernel(lossInput, { pool: frame.poolAddress }),
      () => true,
    ).pipe(
      Effect.map((breached) =>
        breached ? frame.conf1PositionExit(pos, positionLossCapReasoning(lossInput)) : null,
      ),
    );
  }
  /** Repeated-tremor bounce/re-break EXIT (runs right after loss-cap). */
  function tremorExitInput(pos: PositionRecord) {
    const lossFraction = positionLossFraction({
      depositedUsd: pos.depositedUsd,
      currentValueUsd: pos.currentValueUsd,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
    });
    if (lossFraction === null) return null;
    return {
      positionId: pos.positionId,
      state: rt.tremorTracker.get(pos.positionId),
      pnlPct: -lossFraction,
      nowMs: Date.now(),
      config: {
        minDrops: rt.config.tremorExitMinDrops ?? DEFAULT_TREMOR_EXIT_MIN_DROPS,
        dropPct: rt.config.tremorExitDropPct ?? DEFAULT_TREMOR_EXIT_DROP_PCT,
        bouncePct: rt.config.tremorExitBouncePct ?? DEFAULT_TREMOR_EXIT_BOUNCE_PCT,
      },
    };
  }
  function tremorDecisionFrom(pos: PositionRecord, verdict: TremorExitVerdict) {
    rt.tremorTracker.commit(pos.positionId, verdict);
    if (!verdict.exit || verdict.reasoning === null) return null;
    return frame.conf1PositionExit(pos, verdict.reasoning);
  }
  async function maybeTremorExit(pos: PositionRecord): Promise<AgentDecision | null> {
    const input = tremorExitInput(pos);
    if (input === null) return null;
    return tremorDecisionFrom(pos, await evaluateTremorExitKernel(input));
  }
  /**
   * Active maker-unwind window (opt-in normal lane): its own hard stops force
   * the taker fallback. Runs AFTER `decidePositionExit` owns every
   * deterministic exit, so `[position-loss-cap]`, `[tremor-exit]`,
   * `[il-dominance]` and W15 `[depeg]`/`[liquidity-drain]` always win.
   */
  function makerUnwindActiveFacts(pos: PositionRecord) {
    if (rt.config.makerUnwindEnabled !== true) return null;
    const tracker = rt.makerUnwindStartedAtMs;
    if (tracker === undefined || !tracker.has(pos.positionId)) return null;
    // Price-dependent verdicts need a fresh pool read; the stale-read hard
    // limit above stays the mark-independent backstop during an outage.
    if (!frame.poolStateFresh || isStaleRead(frame, pos)) return null;
    return { tracker, facts: makerUnwindFactsForPosition(rt, frame, pos, Date.now()) };
  }
  function makerUnwindStopDecision(
    pos: PositionRecord,
    tracker: NonNullable<LiveProgramRuntime["makerUnwindStartedAtMs"]>,
    verdict: MakerUnwindWiringVerdict,
  ): AgentDecision | null {
    if (verdict.action === "force-exit") {
      tracker.delete(pos.positionId);
      return verdict.decision;
    }
    // Recovery (Ask filled / price left the band) or a lost premise: drop the
    // window and let normal lane logic resume.
    if (verdict.action === "clear") tracker.delete(pos.positionId);
    return null;
  }
  async function makerUnwindActiveStopExit(pos: PositionRecord): Promise<AgentDecision | null> {
    const active = makerUnwindActiveFacts(pos);
    if (active === null) return null;
    const facts = active.facts;
    const verdict = await evaluateMakerUnwindWiring(facts, { pool: frame.poolAddress });
    return makerUnwindStopDecision(pos, active.tracker, verdict);
  }
  /**
   * Current measured market cap for the pool's non-major leg. Only a fresh
   * pool read whose Data API stats are a real detail print may vote: a
   * preserved discovery row (failed detail refresh) or a null stats read
   * yields null, so the thesis-break stop fails open on cached/unknown caps.
   */
  function currentPoolMcapUsd(): number | null {
    if (!frame.poolStateFresh || frame.datapiStatsPreservedDiscoveryFallback === true) return null;
    return resolveNonMajorLegMarketCapUsd({
      tokenX: frame.pool.tokenX,
      tokenY: frame.pool.tokenY,
      stats: frame.datapiStats,
      stablecoinMints: rt.config.stablecoinMints ?? new Set<string>(),
    });
  }
  /**
   * Bounded per-position market-cap thesis-break streak map. Lazily created so
   * the runtime init stays in this exit-evaluation module (scan-universe is at
   * the file-size cap), and never shared with another contract.
   */
  function thesisBreakStreaks(): Map<string, number> {
    return (rt.thesisBreakBreachCount ??= new Map<string, number>());
  }
  /**
   * Market-cap thesis-break gate inputs. The threshold must be enabled, and a
   * position without a measured ENTER stamp or a fresh measured current cap
   * never votes (fail open).
   */
  function thesisBreakInputsFor(
    pos: PositionRecord,
  ): { entryMcapUsd: number; currentMcapUsd: number; dropPct: number } | null {
    const dropPct = rt.config.thesisBreakMcapDropPct ?? 0;
    if (!(Number.isFinite(dropPct) && dropPct > 0)) return null;
    const entryMcapUsd = pos.entryMcapUsd ?? null;
    if (entryMcapUsd === null) return null;
    const currentMcapUsd = currentPoolMcapUsd();
    if (currentMcapUsd === null) return null;
    return { entryMcapUsd, currentMcapUsd, dropPct };
  }
  /**
   * Market-cap thesis-break stop (opt-in): the pool's measured non-major-leg
   * market cap fell `THESIS_BREAK_MCAP_DROP_PCT` below the ENTER stamp. The
   * per-position breach streak requires consecutive confirming prints, so a
   * one-tick Data API blip never forces a close. Unknown caps fail open.
   */
  function checkThesisBreakExit(pos: PositionRecord): AgentDecision | null {
    const inputs = thesisBreakInputsFor(pos);
    if (inputs === null) return null;
    const streaks = thesisBreakStreaks();
    const previous = streaks.get(pos.positionId) ?? 0;
    const verdict = evaluateThesisBreakMcapStop({
      ...inputs,
      ageMs: Math.max(Date.now() - pos.timestamp, 0),
      minHoldMs: (rt.config.thesisBreakMinHoldMin ?? DEFAULT_THESIS_BREAK_MIN_HOLD_MIN) * 60_000,
      confirmCycles: DEFAULT_THESIS_BREAK_CONFIRM_CYCLES,
      consecutiveBreaches: previous + 1,
    });
    const streak = verdict.breached ? previous + 1 : 0;
    if (streak === 0) {
      streaks.delete(pos.positionId);
    } else {
      setBoundedMap(streaks, pos.positionId, streak, MAX_WARNED_POOLS);
    }
    if (!verdict.exit || verdict.reasoning === null) return null;
    return frame.conf1PositionExit(pos, verdict.reasoning);
  }
  function checkDeterministicExits(
    pos: PositionRecord,
    faLifecycle: LifecycleExit | null,
    launchLifecycle: LifecycleExit | null,
    tpTargetLifecycle: LifecycleExit | null,
    ilDominance: IlDominanceSignal | null,
    suppressEconomicExit = false,
    gatesOut?: DeterministicExitGates,
  ): Effect.Effect<AgentDecision | null, Error> {
    // The gate map is handed to the Blood exit-ordering shadow (a no-op unless
    // PRISM_BLOOD_ORCHESTRATOR=shadow); the live order and short-circuit are
    // unchanged.
    const firedGates = gatesOut ?? emptyDeterministicExitGates();
    function readTaCloses(): Effect.Effect<readonly number[], Error> {
      // A disabled gate needs no price-history read (TA_EXHAUSTION_ENABLED).
      if ((rt.config.taExhaustionEnabled ?? true) !== true && rt.config.taGateEnabled === false)
        return Effect.succeed([]);
      return Effect.gen(function* () {
        // TA closes feed: current_price history over a window sized for
        // TA_EXHAUSTION_MIN_POINTS closes with 2x slack for missed cycles;
        // measured sources only (datapi/geckoterminal), fail-open [].
        const taWindowMs = Math.max(
          60 * 60_000,
          TA_EXHAUSTION_MIN_POINTS * 2 * (rt.config.scanIntervalMs ?? 600_000),
        );
        const taSnaps = yield* readSnapshotSeries(
          rt.db,
          frame.poolAddress,
          frame.pool.timestamp - taWindowMs,
          frame.pool.timestamp,
        );
        return taSnaps
          .filter((s) => s.statsSource === "datapi" || s.statsSource === "geckoterminal")
          .map((s) => s.currentPrice);
      });
    }
    function checkLifecycleExit(): Effect.Effect<AgentDecision | null, never> {
      if (faLifecycle) return Effect.succeed(frame.conf1PositionExit(pos, faLifecycle.reasoning));
      if (launchLifecycle)
        return Effect.succeed(frame.conf1PositionExit(pos, launchLifecycle.reasoning));
      if (tpTargetLifecycle)
        return Effect.succeed(frame.conf1PositionExit(pos, tpTargetLifecycle.reasoning));
      const nbEverInRange = (rt.positionRangeStatsCache.get(pos.positionId)?.inRangeMs ?? 0) > 0;
      return failOpenPromise(
        "live-exit.above-range-blood",
        () =>
          normalBidAskAboveRangeExitReason({
            config: rt.config,
            pos,
            activeBinId: frame.pool.activeBinId,
            binStep: frame.pool.binStep,
            nowMs: Date.now(),
            everInRange: nbEverInRange,
            poolStateFresh: frame.poolStateFresh,
          }),
        () => null,
      ).pipe(
        Effect.flatMap((aboveRange) => {
          if (aboveRange === null) return Effect.succeed(null);
          if (!aboveRange.startsWith("[oor-above-profit-lock]")) {
            return Effect.succeed(frame.conf1PositionExit(pos, aboveRange));
          }
          return oorAboveProfitLockAllowed(rt, pos).pipe(
            Effect.map((allowed) => (allowed ? frame.conf1PositionExit(pos, aboveRange) : null)),
          );
        }),
      );
    }
    return Effect.gen(function* () {
      const taCloses = yield* readTaCloses();
      const lifecycleExit = yield* checkLifecycleExit();
      if (lifecycleExit) {
        firedGates.lifecycle = true;
        return lifecycleExit;
      }
      // TA-exhaustion EXIT (#237): RSI(2) confluence over current_price
      // history. Profit-only: exits only when projected realized P&L (net
      // of modeled close costs) is known and non-negative; losing or
      // unknown positions fall through to loss-side capital protection.
      // Fail-open null when cold/junk.
      function taExhaustionExitIfAllowed(
        closes: readonly number[],
      ): Effect.Effect<AgentDecision | null, never> {
        if (suppressEconomicExit) return Effect.succeed(null);
        return checkTaExhaustionExit(closes, pos);
      }
      const taExit = yield* taExhaustionExitIfAllowed(taCloses);
      if (taExit) {
        firedGates["ta-exhaustion"] = true;
        return taExit;
      }
      // Bear-lane TA profit-lock: extended top (BB %B ≥ 1 + Supertrend
      // down) closes only a position already in profit.
      const taLockExit = maybeTaProfitLockExit(taCloses, pos);
      if (taLockExit) {
        firedGates["ta-profit-lock"] = true;
        return taLockExit;
      }
      if (frame.w15Signals.depeg || frame.w15Signals.liquidityDrain) {
        firedGates.w15 = true;
        return frame.conf1PositionExit(
          pos,
          buildW15ExitReasoning(frame.w15Signals.depeg, frame.w15Signals.liquidityDrain),
        );
      }
      function taPolicy(position: PositionRecord): Effect.Effect<TaExhaustionPolicy | null, never> {
        const base = resolveTaExhaustionPolicy({
          enabled: rt.config.taExhaustionEnabled,
          rsiThreshold: rt.config.taExhaustionRsiThreshold,
          minHoldMs: rt.config.taExhaustionMinHoldMs,
          minNetUsd: rt.config.taExhaustionMinNetUsd,
          minNetPct: rt.config.taExhaustionMinNetPct,
        });
        // Dynamic maturity floor (TA_EXHAUSTION_MATURITY_FLOOR, default
        // on): the TA exit may not fire before this position's realized
        // fees cover one round trip. The Blood `ta_maturity_h` kernel is
        // the primary composition; an unavailable kernel fails SAFE
        // (null → no TA exit).
        const ageMs = Math.max(Date.now() - position.timestamp, 0);
        const roundTripCostUsd =
          taProjection.researchTaCloseCostsUsd(position, ageMs) ??
          economicExitRoundTripCostUsd({
            positionSizeUsd: position.depositedUsd,
            ageMs,
            costs: closeCostKnobsFromConfig(rt.config),
          });
        return failOpenPromise(
          "live-exit.ta-maturity-blood",
          () =>
            evaluateTaMaturityFloorKernel(
              {
                enabled: rt.config.taExhaustionMaturityFloor === true,
                ageMs,
                accruedFeesUsd: position.cumulativeFeesClaimedUsd,
                roundTripCostUsd,
                fallbackMs: rt.config.minYieldExitAgeMs ?? 43_200_000,
                staticMinHoldMs: base.minHoldMs,
              },
              { pool: frame.poolAddress },
            ),
          () => ({ available: false, minHoldMs: 0 }),
        ).pipe(
          Effect.map((maturity) => {
            if (!maturity.available) return null;
            return maturity.minHoldMs > base.minHoldMs
              ? { ...base, minHoldMs: maturity.minHoldMs }
              : base;
          }),
        );
      }
      function maybeTaProfitLockExit(
        closes: readonly number[],
        position: PositionRecord,
      ): AgentDecision | null {
        if (rt.config.taGateEnabled === false) return null;
        // Profit-lock prices the mark: never lock (or claim) profit on a blind
        // mark or an unknown-provenance mark (cached/snapshot paper inputs).
        if (isStaleRead(frame, position) || position.valueMarkKnown !== true) return null;
        const netPnlUsd =
          position.currentValueUsd +
          position.cumulativeFeesClaimedUsd +
          position.cumulativeRewardsClaimedUsd -
          position.depositedUsd;
        if (!isTaProfitLock(assessTaSignal({ closes }), netPnlUsd)) return null;
        return frame.conf1PositionExit(
          position,
          taggedExitReason(
            "ta-profit-lock",
            `extended top (Bollinger %B>=1, Supertrend down) with net P&L $${netPnlUsd.toFixed(2)} — locking profit`,
          ),
        );
      }
      function checkTaExhaustionExit(
        closes: readonly number[],
        position: PositionRecord,
      ): Effect.Effect<AgentDecision | null, never> {
        // oxlint-disable-next-line complexity -- TA projection reads events/pending income and prices the shared settlement model.
        return Effect.gen(function* () {
          // TA-exhaustion projects realized P&L from the mark: a stale
          // (blind fallback) mark must never trigger it (2026-12-14).
          if (isStaleRead(frame, position)) return null;
          const policy = yield* taPolicy(position);
          if (policy === null) return null;
          const ageMs = Math.max(Date.now() - position.timestamp, 0);
          // Pure preflight: the per-position DB/SDK reads below only run
          // when the confluence would actually vote.
          const vote = yield* failOpenPromise(
            "live-exit.ta-vote-blood",
            () =>
              evaluateTaExhaustionVoteKernel(
                { closes, ageMs, policy },
                { pool: frame.poolAddress },
              ),
            () => null,
          );
          if (vote === null) return null;
          const netPnlUsd = yield* taProjection.projectPositionNetPnlUsd(position);
          return yield* maybeTaExhaustionExitKernel(
            {
              poolAddress: frame.poolAddress,
              positionId: position.positionId,
              closes,
              ageMs,
              netPnlUsd,
              depositedUsd: position.depositedUsd,
              policy,
            },
            { pool: frame.poolAddress },
          );
        });
      }
      function checkIlDominanceExit(): Effect.Effect<AgentDecision | null, Error> {
        return Effect.gen(function* () {
          if (!ilDominance) return null;
          yield* rt.alertSvc.sendAlert({
            type: "il_dominance",
            severity: "critical",
            message: `IL dominance EXIT on ${frame.pool.tokenXSymbol}/${frame.pool.tokenYSymbol} position ${pos.positionId}: IL $${ilDominance.ilUsd.toFixed(2)} exceeds ${rt.config.ilDominanceExitFactor ?? 2}× fees ($${ilDominance.feesClaimedUsd.toFixed(2)})`,
            poolAddress: frame.poolAddress,
            positionId: pos.positionId,
            data: {
              ilUsd: ilDominance.ilUsd,
              hodlValueUsd: ilDominance.hodlValueUsd,
              feesClaimedUsd: ilDominance.feesClaimedUsd,
            },
          });
          return frame.conf1PositionExit(
            pos,
            taggedExitReason(
              "il-dominance",
              `$${ilDominance.ilUsd.toFixed(2)} IL exceeds ${rt.config.ilDominanceExitFactor ?? 2}× cumulative fees ($${ilDominance.feesClaimedUsd.toFixed(2)}) while out of range`,
            ),
          );
        });
      }

      const ilExit = yield* checkIlDominanceExit();
      if (ilExit) {
        firedGates["il-dominance"] = true;
        return ilExit;
      }
      // Grouped to keep this generator's branch count under the
      // project's complexity ceiling (mirrors checkTvlDropExit /
      // checkIlDominanceExit being pulled into their own closures).
      // Both are simple synchronous checks with no alert/memory side
      // effects, so combining them doesn't change externally-observable
      // ordering vs the alerting exits (IL-dominance above, TVL-drop below).
      function checkLossCapOrDustExit(): Effect.Effect<AgentDecision | null, never> {
        return Effect.gen(function* () {
          // Both legs price the mark (loss cap + dust cleanup): a stale
          // blind mark neither breaches the cap nor reads as dust.
          if (isStaleRead(frame, pos)) return null;
          // A cached pool + fallback mark cannot prove a loss-cap breach or
          // dust; only a fresh on-chain value mark stays authoritative.
          if (!frame.poolStateFresh && pos.valueMarkKnown !== true) return null;
          const lossCapExit = yield* frame.maybePositionLossCapExit(pos);
          if (lossCapExit) {
            firedGates["loss-cap"] = true;
            return lossCapExit;
          }
          // [tremor-exit] right after [position-loss-cap]: repeated flash-dump
          // tremors armed a bounce/re-break exit on the same mark basis.
          const tremorExit = yield* failOpenPromise(
            "live-exit.tremorExit",
            () => maybeTremorExit(pos),
            () => null,
          );
          if (tremorExit) {
            firedGates.tremor = true;
            return tremorExit;
          }
          // Market-cap thesis break (opt-in): a measured non-major-leg cap
          // collapse invalidates the entry thesis. Unknown/cached caps fail open.
          const thesisBreakExit = checkThesisBreakExit(pos);
          if (thesisBreakExit) {
            firedGates["thesis-break"] = true;
            return thesisBreakExit;
          }
          const dustExit = yield* failOpenPromise(
            "live-exit.dust-blood",
            () =>
              evaluateDustExitKernel(rt.config.dustExitUsd, pos.currentValueUsd, {
                pool: frame.poolAddress,
              }),
            () => false,
          );
          if (!dustExit) return null;
          // Dust cleanup: a position whose REAL mark fell below the dust
          // threshold is dead capital — reclaim the slot for a real position.
          // Shadow mode records it; live mode closes it.
          firedGates.dust = true;
          return frame.conf1PositionExit(
            pos,
            buildDustExitReasoning(pos.currentValueUsd, rt.config.dustExitUsd),
          );
        });
      }
      const lossCapOrDustExit = yield* checkLossCapOrDustExit();
      if (lossCapOrDustExit) return lossCapOrDustExit;
      // Age exits grouped (max-age → starvation) to keep the generator
      // under the complexity ceiling; both are synchronous, order
      // preserved: loss-cap → dust → tvl-drop → max-age → starvation.
      function checkAgeExit(): Effect.Effect<AgentDecision | null, never> {
        return failOpenPromise(
          "live-exit.age-gates-blood",
          () => evaluateAgeExitReason(pos, rt.config, suppressEconomicExit),
          () => null,
        ).pipe(
          Effect.map((reason) => (reason === null ? null : frame.conf1PositionExit(pos, reason))),
        );
      }
      function checkTvlDropExit(): Effect.Effect<AgentDecision | null, Error> {
        return Effect.gen(function* () {
          // TVL velocity comes from the gate-phase pool state; a cached
          // observation must not trigger a capital exit.
          if (!frame.poolStateFresh) return null;
          if (!(frame.tvlVelocity < -rt.config.tvlDropExitPct)) return null;
          // Datapi TVL can glitch for a single refresh while on-chain
          // reserves are intact (paper A/B 2026-12: $103.6k -> $57.6k ->
          // $103.6k with unchanged price/bins). Corroborate a Data-API
          // drop against on-chain reserve TVL before closing; a failed or
          // unusable corroborating read fails open to the existing exit.
          if (
            frame.pool.statsSource === "datapi" &&
            frame.previousTvlUsd !== null &&
            frame.previousTvlUsd > 0
          ) {
            // Reuse the fresh cycle pool state's on-chain TVL when it has
            // one; otherwise fall back to ONE memoized corroborating read
            // per pool-cycle (never per position).
            const onChainTvlUsd = yield* frame.resolveTvlDropOnChainTvl();
            if (
              isTvlDropContradictedByOnChain({
                previousTvlUsd: frame.previousTvlUsd,
                onChainTvlUsd,
                dropThresholdPct: rt.config.tvlDropExitPct,
              })
            ) {
              logger.info(
                "[tvl-drop] Data API TVL drop contradicted by on-chain reserves — exit suppressed",
                {
                  pool: frame.poolAddress,
                  previousTvlUsd: frame.previousTvlUsd,
                  datapiTvlUsd: frame.pool.tvlUsd,
                  onChainTvlUsd,
                },
              );
              return null;
            }
          }
          if (!frame.poolExitFired) {
            yield* rt.memory
              .upsert({
                category: "warning",
                content: `Pool ${frame.poolAddress} TVL dropped sharply. Exit triggered.`,
                poolAddress: frame.poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
          }
          return {
            action: "EXIT",
            poolAddress: frame.poolAddress,
            positionId: pos.positionId,
            confidence: 0.85,
            reasoning: taggedExitReason(
              "tvl-drop",
              `TVL dropped ${(Math.abs(frame.tvlVelocity) * 100).toFixed(1)}% — capital protection exit`,
            ),
          } as const;
        });
      }

      const tvlExit = yield* checkTvlDropExit();
      if (tvlExit) {
        firedGates["tvl-drop"] = true;
        return tvlExit;
      }
      const ageExit = yield* checkAgeExit();
      if (ageExit) {
        firedGates.age = true;
        return ageExit;
      }
      return null;
    });
  }
  // Volume-authenticity EXIT (fee-trend signal, not capital danger):
  // hold-bias suppresses it for in-range positions still harvesting.
  function checkVolumeAuthExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, Error> {
    return Effect.gen(function* () {
      const context = liveExitContextFor(pos);
      const verdict = yield* evaluateLiveVolumeAuthExit(context, frame.poolAddress);
      if (!verdict.fires) return null;
      if (verdict.suppressedByHoldBias) {
        logger.info(
          `[hold-bias] suppressing volume-auth EXIT ${frame.poolAddress} — in-range position keeps harvesting`,
        );
        return null;
      }
      return {
        action: "EXIT",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: 0.8,
        reasoning: verdict.reasoning ?? "",
      } as const;
    });
  }
  // Fee/IL EXIT (immature positions exempt — the ratio is near-zero before
  // fees accrue): hold-bias suppresses in-range wobbles above -10%.
  // Dynamic maturity: the fixed age gate replaced by THIS position's
  // realized fee rate (engine/hold-policy.ts).
  function economicExitMature(pos: PositionRecord): Effect.Effect<boolean, never> {
    // Blood `ta_maturity_dynamic_h` is the primary break-even hold; an
    // unavailable kernel fails SAFE (immature → no economic EXIT).
    const ageMs = Math.max(Date.now() - pos.timestamp, 0);
    return failOpenPromise(
      "live-exit.economic-maturity-blood",
      () =>
        evaluateEconomicExitMaturityKernel(
          {
            ageMs,
            accruedFeesUsd: pos.cumulativeFeesClaimedUsd,
            roundTripCostUsd: economicExitRoundTripCostUsd({
              positionSizeUsd: pos.depositedUsd,
              ageMs,
              costs: closeCostKnobsFromConfig(rt.config),
            }),
            fallbackMs: rt.config.minYieldExitAgeMs ?? 43_200_000,
          },
          { pool: frame.poolAddress },
        ),
      () => ({ available: false, maturityMs: 0 }),
    ).pipe(Effect.map((maturity) => maturity.available && ageMs >= maturity.maturityMs));
  }
  // Dynamic-fee death EXIT (opt-in): the pool's variable-fee ratio has sat
  // under the floor for consecutive datapi prints, so the position is dead
  // capital. Immature positions are exempt (fees need time to appear).
  function checkFeeDeathExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, Error> {
    if (rt.config.dynamicFeeRegimeEnabled !== true || !frame.dynamicFeeRegime.exitSignal) {
      return Effect.succeed(null);
    }
    return Effect.gen(function* () {
      if (!(yield* frame.economicExitMature(pos))) return null;
      yield* rt.memory
        .upsert({
          category: "warning",
          content: `Pool ${frame.poolAddress} fee-death signal — exiting ${pos.positionId}: ${frame.dynamicFeeRegime.feeDeath.reason}`,
          poolAddress: frame.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      return {
        action: "EXIT",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: 0.7,
        reasoning: taggedExitReason(
          "fee-death",
          `${frame.dynamicFeeRegime.feeDeath.reason} — fee regime dead`,
        ),
      } as const;
    });
  }
  // Opt-in wave-riding exit (Issue #554 Slice 2): ratcheting profit floor +
  // measured fee/volume exhaustion + max hold. Per-position state persists in
  // SQLite metadata keyed by position id; hard loss cap/emergency exits run
  // earlier in the deterministic chain and stay sovereign. Unknown marks fail
  // closed and malformed state never resets the persisted ratchet.
  function checkWaveRidingExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, never> {
    if (rt.config.waveRidingExitEnabled !== true) return Effect.succeed(null);
    // Only a fresh, measured-mark position votes; cached pool data or a blind
    // mark must never advance the ratchet or fire an exit.
    if (!frame.poolStateFresh || pos.valueMarkKnown !== true || isStaleRead(frame, pos)) {
      return Effect.succeed(null);
    }
    const currentFees1hUsd = measureFeeDecayFees1h(
      frame.pool.statsSource,
      frame.datapiStats?.feeTvlRatio1h ?? null,
      frame.pool.tvlUsd,
    );
    return evaluateWaveRidingExitGate(
      {
        positionId: pos.positionId,
        openedAtMs: pos.timestamp,
        depositedUsd: pos.depositedUsd,
        currentValueUsd: pos.currentValueUsd,
        cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
        cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
        entryAmountXUsd: pos.entryAmountXUsd,
        entryAmountYUsd: pos.entryAmountYUsd,
        nowMs: Date.now(),
        currentFees1hUsd,
        valueMarkKnown: pos.valueMarkKnown === true,
        staleRead: isStaleRead(frame, pos),
      },
      {
        getMetadata: (key) => rt.db.getMetadata(key),
        setMetadata: (key, value) => rt.db.setMetadata(key, value),
      },
    ).pipe(
      Effect.map((result) =>
        result.action === "EXIT" && result.reasoning !== null
          ? frame.conf1PositionExit(pos, result.reasoning)
          : null,
      ),
    );
  }
  // Normal-lane fast 1h-fee decay EXIT (#575): measured datapi fee flow fell
  // below the configured fraction of the per-position peak observed since
  // entry. Peak is tracked on every fresh evaluation (even when hold-bias
  // suppresses the exit) and never seeded from historical fees. Launch and
  // hot-window lanes own their lifecycles; unmeasured data fails closed. The
  // Blood `fee-decay` family is the live decision (fail safe on kernel
  // absence: no EXIT, previous peak preserved).
  // oxlint-disable-next-line complexity -- measurement/peak/config/position inputs feed the primary fee-decay kernel.
  function checkFeeDecayExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, Error> {
    if (rt.config.feeDecayExitEnabled !== true) return Effect.succeed(null);
    if (!isFeeDecayNormalLane(pos.positionMode)) return Effect.succeed(null);
    if (!frame.poolStateFresh) return Effect.succeed(null);
    const currentFees1hUsd = measureFeeDecayFees1h(
      frame.pool.statsSource,
      frame.datapiStats?.feeTvlRatio1h ?? null,
      frame.pool.tvlUsd,
    );
    const positionFacts = liveExitContextFor(pos).position;
    if (positionFacts === null) return Effect.succeed(null);
    return evaluateLiveFeeDecayExit({
      poolAddress: frame.poolAddress,
      positionId: pos.positionId,
      currentFees1hUsd,
      decayPct: rt.config.feeDecayExitPct ?? 0,
      holdBiasEnabled: rt.config.holdBiasEnabled === true,
      minAgeMs: rt.config.feeDecayExitMinAgeMs ?? null,
      ageMs: positionFacts.ageMs,
      outOfRange: positionFacts.outOfRange,
      currentValueMicro: positionFacts.currentValueMicro,
      depositedMicro: positionFacts.depositedMicro,
      peaks: rt.feeDecayPeakCents,
      maxTracked: MAX_TRACKED_POOL_STATE,
    });
  }
  function checkFeeIlExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, Error> {
    return Effect.gen(function* () {
      const context = liveExitContextFor(pos);
      const feeIlDecision = yield* failOpenPromise(
        "cycle.fee-il-exit-blood",
        () => evaluateLiveFeeIlExit(context),
        () => ({ fires: false, domainRejected: false }),
      );
      const holdBiasSuppressed = yield* failOpenPromise(
        "cycle.fee-il-hold-bias-blood",
        () => evaluateHoldBiasSuppressionKernel(context, { pool: frame.poolAddress }),
        () => true,
      );
      const verdict = evaluateFeeIlExit(context, {
        fires: feeIlDecision.fires,
        holdBiasSuppressed,
        domainRejected: feeIlDecision.domainRejected,
      });
      if (!verdict.fires) return null;
      if (verdict.suppressedByHoldBias) {
        // Hold-bias: a fee/IL dip on an in-range position not yet down
        // >10% is a fee-trend wobble, not capital danger — keep harvesting.
        logger.info(
          `[hold-bias] suppressing fee/IL EXIT ${frame.poolAddress} — in-range, drawdown ${(100 - (pos.currentValueUsd / Math.max(pos.depositedUsd, 0.01)) * 100).toFixed(1)}% within tolerance`,
        );
        return null;
      }
      return {
        action: "EXIT",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: 0.75,
        reasoning: verdict.reasoning ?? "",
      } as const;
    });
  }
  // G7 yield-regression: a tracked position whose MEASURED fee APR fell
  // below its entry-time APR × threshold is dead capital (launch excluded).
  function checkYieldRegressionExit(
    pos: PositionRecord,
  ): Effect.Effect<AgentDecision | null, Error> {
    if (
      pos.positionMode === "launch" ||
      frame.pool.statsSource !== "datapi" ||
      !(frame.poolFeeAprPct > 0)
    ) {
      return Effect.succeed(null);
    }
    return Effect.gen(function* () {
      if (!(yield* frame.economicExitMature(pos))) return null;
      // Measured (datapi) only; the entry baseline is recorded at ENTER
      // execution (`yieldbase:<positionId>`). Launch positions have their
      // own timebox lifecycle — excluded here.
      const baselineRaw = yield* rt.db
        .getMetadata(`yieldbase:${pos.positionId}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      let entryAprPct: number | null = null;
      if (baselineRaw) {
        const parsedBaseline = parseJsonMetadata(baselineRaw);
        if (Object.prototype.toString.call(parsedBaseline) === "[object Object]") {
          // SAFETY: the tag check proves a plain object; the field is re-validated below.
          const baseline = parsedBaseline as { entryAprPct?: unknown };
          entryAprPct = readFiniteLaneNumber(baseline.entryAprPct);
        }
      }
      const yieldContext = liveExitContextFor(pos, { entryAprPct: entryAprPct });
      const yieldKernel = yield* failOpenPromise(
        "live-exit.yield-regression-blood",
        () => evaluateYieldRegressionDecisionKernel(yieldContext, { pool: frame.poolAddress }),
        () => ({ fires: false, suppressedByHoldBias: false }),
      );
      const verdict = evaluateYieldRegressionExit(yieldContext, yieldKernel);
      if (!verdict.fires) return null;
      if (verdict.suppressedByHoldBias) {
        // Hold-bias: APR decay alone doesn't sell an in-range position
        // that isn't materially underwater — fees still accrue.
        logger.info(
          `[hold-bias] suppressing yield-regression EXIT ${frame.poolAddress} — in-range, APR decay only`,
        );
        return null;
      }
      return {
        action: "EXIT",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: 1,
        reasoning: verdict.reasoning ?? "",
      } as const;
    });
  }
  // Positive-PnL-floored trailing take-profit (opt-in): protects an armed
  // peak's profit without ever closing at/below break-even. Mark-verified
  // only — the peak is advanced solely by verified marks, and a stale/unknown
  // mark neither triggers nor advances it. Launch positions keep their own
  // lifecycle TP/drawdown, mirroring the generic trailing-stop exemption.
  function trailingTpBand(): { activationPct: number; dropPct: number } | null {
    const activationPct = rt.config.trailingTpActivationPct ?? 0;
    const dropPct = rt.config.trailingTpDropPct ?? 0;
    if (!(activationPct > 0) || !(dropPct > 0)) return null;
    return { activationPct, dropPct };
  }
  function trailingTpEligible(pos: PositionRecord): boolean {
    return pos.positionMode !== "launch" && pos.valueMarkKnown === true && !isStaleRead(frame, pos);
  }
  function checkTrailingTpExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, never> {
    const band = trailingTpBand();
    if (band === null || !trailingTpEligible(pos)) return Effect.succeed(null);
    return failOpenPromise(
      "live-exit.trailing-tp-blood",
      () =>
        evaluateTrailingTakeProfit({
          depositedUsd: pos.depositedUsd,
          currentEquityUsd: trailingEquityUsd(pos),
          peakEquityUsd: pos.highestValueUsd ?? pos.depositedUsd,
          ...band,
          minNetUsd: rt.config.takeProfitMinNetUsd ?? 0,
        }),
      () => null,
    ).pipe(
      Effect.map((verdict) =>
        verdict !== null && verdict.exit && verdict.reasoning !== null
          ? frame.conf1PositionExit(pos, verdict.reasoning)
          : null,
      ),
    );
  }
  // Trailing stop (profit protection): breach must persist across
  // consecutive cycles (#153) — a single noisy snapshot never fires.
  function checkTrailingStopExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, Error> {
    return Effect.gen(function* () {
      // Launch positions are exempt: the launch lifecycle's own
      // drawdown (25% shakeout-tolerant) owns their downside. The
      // generic trailing stop preempted it — a dip-anchored runner sits
      // underwater by design pre-fill, and a 10-20% generic stop fired
      // before the ladder could fill.
      if (pos.positionMode === "launch") return null;
      const verdict = yield* evaluateLiveTrailingStopExit(
        liveExitContextFor(pos),
        frame.poolAddress,
      );
      // Sync the live breach-counter map from the shared verdict transition
      // (breach increments, recovery/stale/unfresh resets to 0).
      if (verdict.breachCount === 0) {
        rt.trailingStopBreachCount.delete(pos.positionId);
      } else {
        setBoundedMap(
          rt.trailingStopBreachCount,
          pos.positionId,
          verdict.breachCount,
          MAX_WARNED_POOLS,
        );
      }
      if (!verdict.fires) return null;
      return {
        action: "EXIT",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: 0.8,
        reasoning: verdict.reasoning ?? "",
      } as const;
    });
  }
  /** Scale-in runner decision; suppressed in degraded exit-only context and bonus stage. */
  function maybeScaleInRunnerForDecision(
    pos: PositionRecord,
    launchLifecycle: LifecycleExit | null,
    bonusActive: boolean,
  ): Effect.Effect<AgentDecision | null, Error> {
    if (bonusActive || frame.gateDegraded) return Effect.succeed(null);
    return frame.maybeScaleInRunner(pos, launchLifecycle);
  }
  // First deterministic fee/trend EXIT for a position (order preserved). The
  // gate precedence is the shared exit ladder (`EXIT_LADDER_GATES`): each gate
  // runs in ladder order and the first firing one wins, exactly as the
  // short-circuit chain did. The per-gate firing verdicts are also handed to
  // the Blood exit-ladder shadow (a no-op unless PRISM_BLOOD_ORCHESTRATOR=shadow).
  function firstEconomicExit(
    pos: PositionRecord,
    gatesOut?: ExitLadderGates,
  ): Effect.Effect<AgentDecision | null, Error> {
    return Effect.gen(function* () {
      const evaluators: Readonly<
        Record<ExitLadderGate, () => Effect.Effect<AgentDecision | null, Error>>
      > = {
        "wave-riding": () => frame.checkWaveRidingExit(pos),
        "volume-authenticity": () => frame.checkVolumeAuthExit(pos),
        "fee-decay": () => frame.checkFeeDecayExit(pos),
        "fee-death": () => frame.checkFeeDeathExit(pos),
        "fee-il": () => frame.checkFeeIlExit(pos),
        "yield-regression": () => frame.checkYieldRegressionExit(pos),
        "trailing-tp": () => frame.checkTrailingTpExit(pos),
        "trailing-stop": () => frame.checkTrailingStopExit(pos),
      };
      const gates = gatesOut ?? emptyExitLadderGates();
      let decision: AgentDecision | null = null;
      for (const gate of EXIT_LADDER_GATES) {
        decision = yield* evaluators[gate]();
        if (decision !== null) {
          gates[gate] = true;
          break;
        }
      }
      const tsVerdict = evaluateExitLadderOracle({ gates });
      const applied = yield* failOpenPromise(
        "cycle.exit-ladder-blood-primary",
        () => resolveBloodOrchestratorExitLadder({ input: { gates }, tsVerdict }),
        () => tsVerdict,
      );
      return applied.action === "EXIT" ? decision : null;
    });
  }
  // EXIT decision for one position: deterministic gates first (each may
  // still be suppressed by hold-bias), then the trailing stop. An EXIT
  // from any gate wins over a scale-in REBALANCE. A bonus-stage hold
  // suppresses fee/trend exits, trailing stop and TA exhaustion; hard
  // capital protection (loss cap, W15, TVL drop, TP) stays armed.
  function decidePositionExit(
    pos: PositionRecord,
    faLifecycle: LifecycleExit | null,
    launchLifecycle: LifecycleExit | null,
    tpTargetLifecycle: LifecycleExit | null,
    ilDominance: IlDominanceSignal | null,
    bonusStage: BonusStageVerdict | null = null,
  ): Effect.Effect<AgentDecision | null, Error> {
    return Effect.gen(function* () {
      // One ordering verdict per position decision: the gate verdicts the live
      // chain computed are handed to the Blood exit-ordering assembly. Primary
      // mode (PRISM_BLOOD_ORCHESTRATOR=primary, canary paper only) applies the
      // Blood action; shadow mode compares it; off leaves the TS verdict. A
      // Blood error or mismatch falls back to the TS verdict.
      const applyOrdering = (
        decision: AgentDecision | null,
        facts: {
          readonly bonusForced: boolean;
          readonly bonusActive: boolean;
          readonly makerUnwindActive: boolean;
          readonly scaleIn: boolean;
          readonly deterministic: DeterministicExitGates;
          readonly economic: ExitLadderGates;
        },
      ): Effect.Effect<AgentDecision | null, Error> =>
        Effect.gen(function* () {
          const ordering: ExitOrderingInput = {
            ...facts,
            poolStateFresh: frame.poolStateFresh,
          };
          const tsVerdict = evaluateExitOrderingOracle(ordering);
          const applied = yield* failOpenPromise(
            "cycle.exit-ordering-blood-primary",
            () => resolveBloodOrchestratorExitOrdering({ input: ordering, tsVerdict }),
            () => tsVerdict,
          );
          return applied.action === "HOLD" ? null : decision;
        });
      const forcedReason = bonusStageExitReason(bonusStage);
      if (forcedReason !== null) {
        return yield* applyOrdering(frame.conf1PositionExit(pos, forcedReason), {
          bonusForced: true,
          bonusActive: false,
          makerUnwindActive: false,
          scaleIn: false,
          deterministic: emptyDeterministicExitGates(),
          economic: emptyExitLadderGates(),
        });
      }
      const bonusActive = bonusStageIsActive(bonusStage);
      const scaleIn = yield* frame.maybeScaleInRunnerForDecision(pos, launchLifecycle, bonusActive);
      const deterministicGates = emptyDeterministicExitGates();
      const deterministicExit = yield* frame.checkDeterministicExits(
        pos,
        faLifecycle,
        launchLifecycle,
        tpTargetLifecycle,
        bonusActive ? null : ilDominance,
        bonusActive,
        deterministicGates,
      );
      if (deterministicExit !== null) {
        return yield* applyOrdering(deterministicExit, {
          bonusForced: false,
          bonusActive,
          makerUnwindActive: false,
          scaleIn: scaleIn !== null,
          deterministic: deterministicGates,
          economic: emptyExitLadderGates(),
        });
      }
      if (bonusActive) {
        return yield* applyOrdering(null, {
          bonusForced: false,
          bonusActive: true,
          makerUnwindActive: false,
          scaleIn: scaleIn !== null,
          deterministic: deterministicGates,
          economic: emptyExitLadderGates(),
        });
      }
      // An ACTIVE maker-unwind window (opt-in normal lane) is a waiting Ask
      // band that earns no fees until it fills, so the fee-trend/economic and
      // trailing gates would kill it by construction. Capital protection
      // above (loss cap, tremor, IL dominance, W15, TVL, age) stayed armed;
      // the policy's own timeout/loss/downtrend stops run after this call.
      if (makerUnwindWindowActive(pos)) {
        return yield* applyOrdering(null, {
          bonusForced: false,
          bonusActive: false,
          makerUnwindActive: true,
          scaleIn: scaleIn !== null,
          deterministic: deterministicGates,
          economic: emptyExitLadderGates(),
        });
      }
      // Volume/TVL/fee metrics derived from a cached pool state are not
      // current observations; only mark-verified exits stay armed.
      const economicGates = emptyExitLadderGates();
      let exitDecision: AgentDecision | null = null;
      if (frame.poolStateFresh) {
        exitDecision = yield* frame.firstEconomicExit(pos, economicGates);
      } else {
        exitDecision = yield* frame.checkTrailingTpExit(pos);
        if (exitDecision !== null) {
          economicGates["trailing-tp"] = true;
        } else {
          exitDecision = yield* frame.checkTrailingStopExit(pos);
          if (exitDecision !== null) economicGates["trailing-stop"] = true;
        }
      }
      return yield* applyOrdering(exitDecision ?? scaleIn, {
        bonusForced: false,
        bonusActive: false,
        makerUnwindActive: false,
        scaleIn: scaleIn !== null,
        deterministic: deterministicGates,
        economic: economicGates,
      });
    });
  }
  // W15 fast-EXIT pre-alert (fires whenever the signals are present,
  // independent of any single position's exit decision).
  function alertW15Signals(): Effect.Effect<void, never> {
    if (!(frame.w15Signals.depeg || frame.w15Signals.liquidityDrain)) return Effect.void;
    return Effect.gen(function* () {
      const reasons = [
        ...(frame.w15Signals.depeg
          ? [`stablecoin deviation ${(frame.w15Signals.depeg.deviationUsd * 100).toFixed(2)}%`]
          : []),
        ...(frame.w15Signals.liquidityDrain
          ? [
              `TVL ${(frame.w15Signals.liquidityDrain.tvlPct * 100).toFixed(1)}%, volume ${(frame.w15Signals.liquidityDrain.volumePct * 100).toFixed(1)}%`,
            ]
          : []),
      ];
      yield* rt.alertSvc.sendAlert({
        type: frame.w15Signals.liquidityDrain ? "liquidity_drain" : "stablecoin_depeg",
        severity: "critical",
        message: `Fast EXIT signal on ${frame.pool.tokenXSymbol}/${frame.pool.tokenYSymbol}: ${reasons.join("; ")}`,
        poolAddress: frame.poolAddress,
        data: { ...frame.w15Signals },
      });
    });
  }
  /**
   * Launch lifecycle dispatch for the research lane: an unfilled SOL deep
   * bid only reprices upward (chase-up) — never exit/cancel on pool-fee
   * decay before the bid fills. Once filled, the ex-ante launch lifecycle
   * owns the exhaustion exit and its 1h-fee peak starts at the fill cycle
   * (no lookahead, no stale pre-fill peak).
   */
  function evaluateLaunchLifecycleForPosition(
    pos: PositionRecord,
  ): Effect.Effect<LifecycleExit | null, never> {
    if (!(frame.solBidResearch && pos.positionMode === "launch")) {
      return frame.evaluateLaunchExit(pos, frame.measureLaunchFees1h(pos));
    }
    return Effect.gen(function* () {
      const filled = yield* frame.paperSolBidFilled(pos);
      if (!filled) return null;
      return yield* frame.evaluateLaunchExit(pos, frame.measureLaunchFees1h(pos));
    });
  }
  /**
   * Price/range-triggered exit inputs. On a cached (non-fresh) pool state
   * every price-dependent verdict is suppressed; only a fresh read may
   * produce them.
   */
  function resolvePoolStateExitContext(
    pos: PositionRecord,
  ): Effect.Effect<PoolStateExitContext, Error> {
    if (!frame.poolStateFresh) {
      return Effect.gen(function* () {
        return {
          ilDominance: null,
          faLifecycle: null,
          tpTargetLifecycle: null,
          bonusStage: null,
        };
      });
    }
    return Effect.gen(function* () {
      return {
        ilDominance: frame.computeIlDominance(pos),
        faLifecycle: frame.evaluateFallenAngelExit(pos),
        tpTargetLifecycle: yield* frame.evaluateTpTargetExit(pos),
        bonusStage: yield* frame.resolveBonusStageForPosition(pos),
      };
    });
  }
  // Stale-read hard limit: exit at confidence 1 (the exit path re-reads fresh
  // chain state; EXIT is never gated on approval or mark quality). Runs BEFORE
  // the hot-window skip and avoids duplicating an EXIT the hot lane already
  // emitted for this position this cycle.
  function pushStaleForcedExit(pos: PositionRecord): boolean {
    if (!frame.staleForcedExitIds.has(pos.positionId)) return false;
    const alreadyExiting = frame.rawDecisions.some(
      (decision) => decision.action === "EXIT" && decision.positionId === pos.positionId,
    );
    if (!alreadyExiting) {
      frame.rawDecisions.push(
        frame.conf1PositionExit(
          pos,
          staleReadForcedExitReasoning(frame.staleSinceMsByPosition.get(pos.positionId) ?? 0),
        ),
      );
      frame.poolExitFired = true;
    }
    return true;
  }
  // Deterministic RWA session-risk exit: fires before the hot-window skip
  // (hot-window positions are still RWA exposure) and before every
  // mark-dependent exit, never covering an existing EXIT. Hard
  // capital-protection order above stays untouched.
  function pushRwaMarketHoursExit(pos: PositionRecord, reason: string | null): boolean {
    if (reason === null) return false;
    const alreadyExiting = frame.rawDecisions.some(
      (decision) => decision.action === "EXIT" && decision.positionId === pos.positionId,
    );
    if (!alreadyExiting) {
      frame.rawDecisions.push(frame.conf1PositionExit(pos, reason));
      frame.poolExitFired = true;
    }
    return true;
  }
  // Issue #554 Track 1: continuous post-entry security re-check. Fires before
  // the hot-window skip and before every mark-dependent / lane exit so EXIT
  // sovereignty holds across normal, launch, and hot-window positions. The
  // verdict fails SAFE on transport/unknown data (never force-liquidates).
  // A pre-existing EXIT for this position (e.g. a hot-window timebox queued
  // before phase 1) stays a SINGLE decision, but its reason is augmented with
  // the security reason at confidence 1 so the long loss-cap cooldown applies.
  function pushPostEntrySecurityExit(
    pos: PositionRecord,
    verdict: PostEntrySecurityVerdict | null,
  ): boolean {
    if (verdict === null || !verdict.shouldExit) return false;
    logger.warn("Post-entry security re-check triggered deterministic EXIT", {
      positionId: pos.positionId,
      pool: frame.poolAddress,
      signal: verdict.signal,
      reason: verdict.reason,
    });
    const existingExitIndex = frame.rawDecisions.findIndex(
      (decision) => decision.action === "EXIT" && decision.positionId === pos.positionId,
    );
    const existingExit = existingExitIndex >= 0 ? frame.rawDecisions[existingExitIndex] : undefined;
    if (existingExit !== undefined) {
      const reasoning = existingExit.reasoning.includes(verdict.reason)
        ? existingExit.reasoning
        : `${verdict.reason} — ${existingExit.reasoning}`;
      frame.rawDecisions[existingExitIndex] = { ...existingExit, confidence: 1, reasoning };
      frame.poolExitFired = true;
      return true;
    }
    frame.rawDecisions.push(frame.conf1PositionExit(pos, verdict.reason));
    frame.poolExitFired = true;
    return true;
  }
  /** One post-entry security re-check per held pool; zero cost for positionless pools. */
  function evaluateHeldPostEntrySecurity(): Effect.Effect<PostEntrySecurityVerdict | null, never> {
    if (frame.poolPositions.length === 0) return Effect.succeed(null);
    return evaluatePostEntrySecurityExit(rt, frame.pool, frame.datapiStats);
  }
  /** True while an opt-in maker-unwind window is tracked for this position. */
  function makerUnwindWindowActive(pos: PositionRecord): boolean {
    return (
      rt.config.makerUnwindEnabled === true &&
      (rt.makerUnwindStartedAtMs?.has(pos.positionId) ?? false)
    );
  }
  /**
   * Phase-1 decision application: an emitted decision wins; otherwise an
   * active maker-unwind window's own hard stops may force the taker exit.
   */
  function applyPositionExitDecision(
    pos: PositionRecord,
    decision: AgentDecision | null,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      if (decision !== null) {
        frame.rawDecisions.push(decision);
        if (decision.action === "EXIT") {
          frame.poolExitFired = true;
          // Close/exit supersedes any active maker-unwind window.
          rt.makerUnwindStartedAtMs?.delete(pos.positionId);
        }
        return;
      }
      // Active maker-unwind hard stops (timeout / loss floor / downtrend break)
      // — evaluated only after every deterministic exit above.
      const makerUnwindStop = yield* failOpenPromise(
        "live-exit.makerUnwind",
        () => makerUnwindActiveStopExit(pos),
        () => null,
      );
      if (makerUnwindStop !== null) {
        frame.rawDecisions.push(makerUnwindStop);
        frame.poolExitFired = true;
      }
    });
  }
  /**
   * Below-market single-sided-SOL hot bid: re-arm the generic chain's
   * CAPITAL-PROTECTION exits that the hot lane's pool ownership otherwise
   * skips (Phase 1/2 `continue` on hot positions, and the lane itself owns
   * only halt → OOR → timebox). Scoped to bid positions ONLY, so the lane's
   * existing symmetric two-sided behaviour stays byte-identical.
   *
   * Order mirrors the generic chain: W15 depeg/drain → IL dominance → position
   * loss cap. A position already exiting this cycle (hot lane or a W15/stale
   * arm) is never double-exited, and a blind/stale mark never votes.
   */
  function hotBidSovereignExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, never> {
    const w15 = frame.w15Signals;
    if (w15.depeg !== null || w15.liquidityDrain !== null) {
      return Effect.succeed(
        frame.conf1PositionExit(pos, buildW15ExitReasoning(w15.depeg, w15.liquidityDrain)),
      );
    }
    const ilDominance = frame.computeIlDominance(pos);
    if (ilDominance !== null) {
      return Effect.succeed(
        frame.conf1PositionExit(
          pos,
          taggedExitReason(
            "il-dominance",
            `$${ilDominance.ilUsd.toFixed(2)} IL exceeds ${rt.config.ilDominanceExitFactor ?? 2}× cumulative fees ($${ilDominance.feesClaimedUsd.toFixed(2)}) while out of range`,
          ),
        ),
      );
    }
    // The loss cap reads the mark: a stale read or a cached pool with an
    // unverified mark cannot prove a breach.
    if (isStaleRead(frame, pos)) return Effect.succeed(null);
    if (!frame.poolStateFresh && pos.valueMarkKnown !== true) return Effect.succeed(null);
    return frame.maybePositionLossCapExit(pos);
  }
  function pushHotBidSovereignExits(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const exiting = new Set(
        frame.rawDecisions
          .filter((decision) => decision.action === "EXIT")
          .map((decision) => decision.positionId),
      );
      for (const pos of frame.poolPositions) {
        if (!isHotWindowSolBidPosition(pos) || exiting.has(pos.positionId)) continue;
        const exit = yield* hotBidSovereignExit(pos);
        if (exit === null) continue;
        frame.rawDecisions.push(exit);
        exiting.add(pos.positionId);
      }
    });
  }
  /** Drop thesis-break confirmation streaks for positions that left the book. */
  function pruneThesisBreakStreaks(activePositionIds: ReadonlySet<string>): void {
    for (const positionId of rt.thesisBreakBreachCount?.keys() ?? []) {
      if (!activePositionIds.has(positionId)) rt.thesisBreakBreachCount?.delete(positionId);
    }
  }
  // Phase 1: per-position EXIT evaluation.
  function runPhase1ExitEvaluation(): Effect.Effect<void, Error> {
    return Effect.gen(function* () {
      // Drop tremor memory for positions that closed since the last evaluation
      // (closes happen in the decision tail / watchdog, outside this helper).
      const activePositionIds = new Set(rt.trackedPositions.keys());
      rt.tremorTracker.prune(activePositionIds);
      rt.equityPeakSpikeCorroborator?.prune(activePositionIds);
      pruneMakerUnwindWindows(rt, activePositionIds);
      // Market-cap thesis-break confirmation streaks belong to open positions
      // only: a closed row's streak must never leak into a future re-entry.
      pruneThesisBreakStreaks(activePositionIds);
      // [rwa-market-closed] opt-in RWA guard: while the US equity session is
      // closed, every open position in an RWA pool exits at confidence 1.
      // Time/pool-mint based only (mark-independent), so a cached pool state
      // or failed mark cannot suppress the session-risk exit. Computed once
      // per pool, after the stale-read forced-exit arm below.
      const rwaExitReason = yield* failOpenPromise(
        "cycle.rwa-market-hours-exit-blood",
        () => rwaMarketHoursExitReason(Date.now(), frame.pool, rt.config),
        () => null,
      );
      // Issue #554 Track 1: one post-entry security re-check per held pool
      // (only when positions are open — zero cost for positionless pools).
      const postEntrySecurityVerdict = yield* evaluateHeldPostEntrySecurity();
      for (const pos of frame.poolPositions) {
        if (pushStaleForcedExit(pos)) continue;
        if (pushRwaMarketHoursExit(pos, rwaExitReason)) continue;
        if (pushPostEntrySecurityExit(pos, postEntrySecurityVerdict)) continue;
        if (frame.hotLane !== null && pos.positionMode === "hot-window") continue;
        // Price-triggered exits read pool.currentPrice: a cached pool
        // state must not fire them (the mark itself may still be fresh
        // via getPositionValueUsd, but the trigger price is not).
        const stateExits = yield* frame.resolvePoolStateExitContext(pos);
        const launchLifecycle = yield* frame.evaluateLaunchLifecycleForPosition(pos);
        if (stateExits.bonusStage !== null) {
          frame.bonusStageByPosition.set(pos.positionId, stateExits.bonusStage);
        }
        const decision = yield* frame.decidePositionExit(
          pos,
          stateExits.faLifecycle,
          launchLifecycle,
          stateExits.tpTargetLifecycle,
          stateExits.ilDominance,
          stateExits.bonusStage,
        );
        yield* applyPositionExitDecision(pos, decision);
      }
    });
  }
  return {
    computePositionHodlUsd,
    computeIlDominance,
    evaluateFallenAngelExit,
    evaluateTpTargetExit,
    measureLaunchFees1h,
    describeLaunchExitReason,
    evaluateLaunchTpExit,
    launchExitEvaluation,
    evaluateLaunchExit,
    sizeScaleInTopUp,
    emitScaleInDecision,
    maybeScaleInRunner,
    conf1PositionExit,
    maybePositionLossCapExit,
    checkDeterministicExits,
    checkVolumeAuthExit,
    economicExitMature,
    checkFeeDecayExit,
    checkWaveRidingExit,
    checkFeeDeathExit,
    checkFeeIlExit,
    checkYieldRegressionExit,
    checkTrailingTpExit,
    checkTrailingStopExit,
    maybeScaleInRunnerForDecision,
    firstEconomicExit,
    decidePositionExit,
    alertW15Signals,
    evaluateLaunchLifecycleForPosition,
    resolvePoolStateExitContext,
    runPhase1ExitEvaluation,
    pushHotBidSovereignExits,
  };
}
