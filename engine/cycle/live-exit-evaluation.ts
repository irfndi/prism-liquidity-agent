import { scaleInBandKernel, scaleInTopUpLegUsdKernel } from "../blood-entry-kernels.js";
/**
 * Per-position EXIT evaluation helpers (deterministic exits, fee death, IL,
 * trailing stop, lifecycle/W15 exits) extracted from program.ts.
 */

import { setBoundedMap, trimOldestMapEntries } from "../bounded-collections.js";
import { SOL_MINT } from "../constants.js";
import { PositionRecord } from "../db-service.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import { taggedExitReason } from "../exit-reason.js";
import { isFeeDecayNormalLane, measureFeeDecayFees1h } from "../fee-decay-exit.js";
import { closeCostKnobsFromConfig, configEconomicExitMaturityMs } from "../close-costs.js";
import { evaluateFeeIlExit, evaluateYieldRegressionExit } from "./decide-pool.js";
import { evaluateLaunchFeeIlExit, evaluateLiveFeeIlExit } from "./fee-il-live-kernels.js";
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
import { economicExitRoundTripCostUsd, resolveTaMaturityFloorMs } from "../hold-policy.js";
import {
  isLaunchRunnerPosition,
  LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD,
  launchPositionExit,
  scaleInTopUpUsd,
  shouldScaleInRunner,
  shouldScaleInWinner,
} from "../launch-position.js";
import {
  feeStarvationReasoning,
  isFeeStarved,
  isMaxPositionAgeBreached,
  maxPositionAgeReasoning,
} from "../max-position-age.js";
import {
  resolvePaperTaProjectionCloseCostsUsd,
  resolveSolBidCurrentXLegValueUsd,
} from "../paper-execution.js";
import {
  paperCloseCostDepsFromConfig,
  paperRebalanceCostsUsd,
  parseJsonMetadata,
  resolvePaperCloseCostsUsd,
  type PaperPositionEvent,
} from "../paper-ledger.js";
import { computeHodlValueUsd, hasMeasuredEntryOverhead } from "../pnl.js";
import { isHotWindowSolBidPosition } from "../hot-window-sol-bid.js";
import { normalBidAskAboveRangeExitReason } from "../normal-bidask-lifecycle.js";
import {
  isPositionLossCapBreached,
  positionLossCapReasoning,
  positionLossFraction,
  resolveEffectiveMaxPositionLossPct,
} from "../position-loss-cap.js";

import { solBidResearchActive } from "../sol-bid-research.js";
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
import { evaluateTrailingTakeProfit } from "../trailing-tp.js";
import { staleReadForcedExitReasoning } from "../stale-position-read.js";
import {
  TA_EXHAUSTION_MIN_POINTS,
  resolveTaExhaustionPolicy,
  taExhaustionNetPnlUsd,
  taExhaustionVote,
} from "../ta-exhaustion.js";
import { maybeTaExhaustionExitKernel } from "./ta-profit-floor-kernels.js";
import { assessTaSignal, isTaProfitLock } from "../ta-signals.js";
import { evaluateTpLadder, parseTpLadder } from "../tp-ladder.js";
import { isTvlDropContradictedByOnChain } from "../tvl-drop-guard.js";
import { AgentDecision, hasMeasuredFees } from "../types.js";
import {
  DAY_MS,
  EMPTY_TOKEN_PRICES,
  MAX_TRACKED_POOL_STATE,
  MAX_WARNED_POOLS,
  TA_PENDING_READ_TIMEOUT,
  logger,
} from "./cycle-support.js";
import { clampRunnerHalfWidth, resolveRunnerDipOffset } from "./entry-geometry.js";
import {
  describeLaunchDrawdownExit,
  describeLaunchTimeboxExit,
  describeLaunchVolumeDecayExit,
  isIlDominant,
  launchEquityTakeProfitTriggered,
  measureCurrentLaunchFees1h,
  resolveLaunchDrawdownPct,
  resolveScaleInSolCost,
  resolveScaleInTrigger,
  trackLaunchFeePeak,
  trailingEquityUsd,
} from "./launch-helpers.js";
import { quoteAdjustedHodlUsd } from "./position-mark.js";
import {
  evaluateMakerUnwindWiring,
  makerUnwindFactsForPosition,
  type MakerUnwindWiringVerdict,
} from "./live-rebalance-evaluation.js";
import { evaluateTremorExitKernel } from "./blood-exit-pipeline.js";
import { failOpenPromise } from "../promise-seam.js";
import { readSnapshotSeries } from "./snapshot-history.js";
import { rwaMarketHoursExitReason } from "./rwa-market-hours-gate.js";
import {
  bonusStageExitReason,
  bonusStageIsActive,
  buildDustExitReasoning,
  buildW15ExitReasoning,
  isDustExit,
} from "./program-policy.js";
import * as Effect from "effect/Effect";
import type { BonusStageVerdict } from "../bonus-stage.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type {
  IlDominanceSignal,
  LaunchFees1h,
  LifecycleExit,
  PoolStateExitContext,
} from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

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

export function installExitEvaluationHelpers(rt: LiveProgramRuntime, frame: LivePoolFrame): void {
  /**
   * Quantized exit policy for a position's lane (evolved lane volume-auth
   * threshold + the live exit config knobs). Built once per exit evaluation
   * and fed to the unified pure exit verdicts (#889 Slice 1).
   */
  function liveExitPolicyFor(pos: PositionRecord): QuantizedDecisionPolicy {
    return buildQuantizedDecisionPolicy({
      lane: rt.laneIdOf(pos.positionMode),
      ilProtectionEnabled: rt.config.ilProtectionEnabled === true,
      volumeAuthThreshold: rt.thresholdsFor(pos).volumeAuthThreshold,
      entryVolumeAuthMin: rt.config.entryVolumeAuthMin,
      trailingStopPct: rt.config.trailingStopPct,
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
      staleRead: frame.isStaleRead(pos),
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
      !frame.isStaleRead(pos) &&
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
  // Shared TA/TP close projection helpers: live vs paper accounting, pending
  // income reads, transfer-fee provenance and paper rebalance/close costs.
  // Mirrors the EXIT execution dispatch: live mode always uses live
  // accounting, and paper mode's PAPER_MODE_EXIT_LIVE hybrid uses it for a
  // live-identity position. The projection must price the close the selected
  // executor will actually run.
  function taLiveAccounting(position: PositionRecord): boolean {
    return (
      !rt.config.paperTrading ||
      (rt.config.paperModeExitLive === true && position.positionPubKey !== null)
    );
  }
  /**
   * Selected paper close cost for the projection when the SOL deep-bid
   * research lane is active: the same shared helper the paper settlement uses
   * (X-leg-only swap cost), so projection and close agree. Undefined preserves
   * the generic paper/live calculation.
   */
  function researchTaCloseCostsUsd(position: PositionRecord, ageMs: number): number | undefined {
    if (taLiveAccounting(position)) return undefined;
    if (!solBidResearchActive(rt.config.solBidResearchEnabled, rt.config.paperTrading)) {
      return undefined;
    }
    return resolvePaperCloseCostsUsd(
      position,
      paperCloseCostDepsFromConfig(rt.config),
      Math.max(ageMs, 0) / DAY_MS,
      resolveSolBidCurrentXLegValueUsd(position, frame.pool),
    );
  }
  // A live close withdraws pending swap fees and sweeps pending LM rewards;
  // the mark (position holdings) includes neither. Reads are bounded so a
  // stalled RPC can never hold an exit gate (and the loss-side exits queued
  // behind it); a timeout or failed read is unknown (NaN), never zero.
  function readTaPendingFeesUsd(position: PositionRecord): Effect.Effect<number, never> {
    if (!taLiveAccounting(position) || position.positionPubKey === null) {
      return Effect.succeed(0);
    }
    const read = rt.adapter.getClaimableFeesUsd;
    if (read === undefined) return Effect.succeed(Number.NaN);
    return read(frame.poolAddress, position.positionPubKey).pipe(
      Effect.timeout(TA_PENDING_READ_TIMEOUT),
      Effect.map((usd) => (usd === null ? Number.NaN : usd)),
      Effect.catch(() => Effect.succeed(Number.NaN)),
    );
  }
  function readTaPendingRewardsUsd(position: PositionRecord): Effect.Effect<number, never> {
    if (!taLiveAccounting(position) || position.positionPubKey === null) {
      return Effect.succeed(0);
    }
    const read = rt.adapter.getClaimableRewardsUsd;
    if (read === undefined) return Effect.succeed(Number.NaN);
    return read(frame.poolAddress, position.positionPubKey).pipe(
      Effect.timeout(TA_PENDING_READ_TIMEOUT),
      Effect.map((usd) => (usd === null ? Number.NaN : usd)),
      Effect.catch(() => Effect.succeed(Number.NaN)),
    );
  }
  // A Token-2022 transfer-fee leg makes the mark/pending USD (gross amounts)
  // differ from the close withdrawal (exclude-transfer-fee amounts). Mint
  // authorities are cached; a fee leg or an unreadable mint makes the
  // projection unknown rather than guessing a sign.
  function readTaNetAmountsKnown(position: PositionRecord): Effect.Effect<boolean, never> {
    if (!taLiveAccounting(position)) return Effect.succeed(true);
    return Effect.all(
      [
        rt.adapter.getMintAuthorities(frame.pool.tokenX),
        rt.adapter.getMintAuthorities(frame.pool.tokenY),
      ],
      { concurrency: 2 },
    ).pipe(
      Effect.map(([x, y]) => x.transferFeeEnabled !== true && y.transferFeeEnabled !== true),
      Effect.catch(() => Effect.succeed(false)),
    );
  }
  function projectionMarkKnown(pos: PositionRecord): boolean {
    if (frame.isStaleRead(pos)) return false;
    return pos.valueMarkKnown === true;
  }
  function projectionEntryOverheadKnown(pos: PositionRecord, liveAccounting: boolean): boolean {
    if (!(liveAccounting && pos.positionPubKey !== null)) return true;
    return hasMeasuredEntryOverhead(pos.entryOverheadUsd);
  }
  function projectionPaperEvents(
    pos: PositionRecord,
    liveAccounting: boolean,
  ): Effect.Effect<ReadonlyArray<PaperPositionEvent>, never> {
    if (liveAccounting) return Effect.succeed([]);
    return rt.db
      .getPositionEventsByPosition(pos.positionId)
      .pipe(Effect.catch(() => Effect.succeed([])));
  }
  function projectionCloseCostsUsd(
    pos: PositionRecord,
    liveAccounting: boolean,
    ageMs: number,
    rebalanceCostsUsd: number,
    events: ReadonlyArray<PaperPositionEvent>,
  ): number | undefined {
    const researchCloseCostsUsd = researchTaCloseCostsUsd(pos, ageMs);
    if (researchCloseCostsUsd !== undefined) return researchCloseCostsUsd;
    if (liveAccounting) return undefined;
    return resolvePaperTaProjectionCloseCostsUsd(
      pos,
      paperCloseCostDepsFromConfig(rt.config),
      rebalanceCostsUsd,
      events,
      frame.pool,
    );
  }
  function projectionNetPnlUsd(input: {
    readonly pos: PositionRecord;
    readonly liveAccounting: boolean;
    readonly ageMs: number;
    readonly rebalanceCostsUsd: number;
    readonly pendingFeesUsd: number;
    readonly pendingRewardsUsd: number;
    readonly netAmountsKnown: boolean;
    readonly closeCostsUsd: number | undefined;
  }): number {
    const { pos, liveAccounting } = input;
    return taExhaustionNetPnlUsd({
      depositedUsd: pos.depositedUsd,
      currentValueUsd: pos.currentValueUsd,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
      pendingFeesUsd: input.pendingFeesUsd,
      pendingRewardsUsd: input.pendingRewardsUsd,
      rebalanceCostsUsd: input.rebalanceCostsUsd,
      markKnown: pos.valueMarkKnown === true,
      // A live row without a measured entry overhead settles as NULL
      // (exitOverheadUnknown); its projection is unknown too.
      entryOverheadKnown: projectionEntryOverheadKnown(pos, liveAccounting),
      transferFeeKnown: input.netAmountsKnown,
      ageMs: input.ageMs,
      paperTrading: !liveAccounting,
      swapCostPct: rt.config.runnerSwapCostPct,
      harvestCostUsd: rt.config.feeCaptureHarvestCostUsd,
      conversionCostPct: rt.config.feeCaptureConversionCostPct,
      txCostUsd: rt.config.harvestTxCostUsdEst,
      ...(input.closeCostsUsd !== undefined ? { closeCostsUsd: input.closeCostsUsd } : undefined),
    });
  }
  /**
   * Projected realized net P&L at close (mark + claimed fees/rewards + pending
   * live income − basis − prior paper rebalance costs − modeled close costs),
   * or NaN when any input is unknown (stale/blind mark, unreadable pending
   * income, missing entry overhead, transfer-fee leg). Shared by the TA-
   * exhaustion and `[tp-target]` profit gates so neither closes at a loss
   * claiming profit.
   */
  function projectPositionNetPnlUsd(pos: PositionRecord): Effect.Effect<number, never> {
    return Effect.gen(function* () {
      if (!projectionMarkKnown(pos)) return Number.NaN;
      const liveAccounting = taLiveAccounting(pos);
      const ageMs = Math.max(Date.now() - pos.timestamp, 0);
      const events = yield* projectionPaperEvents(pos, liveAccounting);
      const rebalanceCostsUsd = liveAccounting ? 0 : paperRebalanceCostsUsd(events, pos.positionId);
      const [pendingFeesUsd, pendingRewardsUsd, netAmountsKnown] = yield* Effect.all(
        [readTaPendingFeesUsd(pos), readTaPendingRewardsUsd(pos), readTaNetAmountsKnown(pos)],
        { concurrency: 3 },
      );
      const closeCostsUsd = projectionCloseCostsUsd(
        pos,
        liveAccounting,
        ageMs,
        rebalanceCostsUsd,
        events,
      );
      return projectionNetPnlUsd({
        pos,
        liveAccounting,
        ageMs,
        rebalanceCostsUsd,
        pendingFeesUsd,
        pendingRewardsUsd,
        netAmountsKnown,
        closeCostsUsd,
      });
    });
  }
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
    return projectPositionNetPnlUsd(pos).pipe(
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
  // Launch 1h-fee measurement (datapi only) + tracked-peak update for the
  // volume-decay gate. A non-datapi source degrades the gate with a bounded
  // per-position warning; datapi-up-but-window-missing is routine debug.
  function measureLaunchFees1h(pos: PositionRecord): LaunchFees1h {
    const currentFees1hUsd = measureCurrentLaunchFees1h(
      frame.pool.statsSource,
      frame.datapiStats?.feeTvlRatio1h ?? null,
      frame.pool.tvlUsd,
    );
    if (currentFees1hUsd === null) {
      if (frame.pool.statsSource !== "datapi") {
        logger.warn("Launch position: 1h fees unmeasured — volume-decay gate degraded", {
          pool: pos.poolAddress,
          position: pos.positionId,
          statsSource: frame.pool.statsSource,
        });
      } else {
        logger.debug("Launch position: 1h fees unmeasured — volume-decay gate skipped", {
          pool: pos.poolAddress,
          position: pos.positionId,
        });
      }
    }
    const peakFees1hUsd = trackLaunchFeePeak(rt.launchPeakFees1h, pos.positionId, currentFees1hUsd);
    trimOldestMapEntries(rt.launchPeakFees1h, MAX_TRACKED_POOL_STATE);
    return { currentFees1hUsd, peakFees1hUsd };
  }
  // Launch lifecycle (Launch Mode v2): time-box, 1h-fee volume-decay,
  // peak-value drawdown, fee/IL floor, stale out-of-range no-fee exit. Runs
  // whenever a stored position is a launch position — INDEPENDENT of the
  // entry flags. Stale-no-fee requires fresh datapi-measured fees <= the
  // dust floor and a matured out-of-range stint; unmeasured/stale inputs
  // fail closed.
  /** Human-readable detail for a launch-lifecycle exit reason. */
  function describeLaunchExitReason(
    launchReason: string,
    pos: PositionRecord,
    fees: LaunchFees1h,
  ): string {
    if (launchReason === "timebox") {
      return describeLaunchTimeboxExit(pos.timestamp, rt.config.launchTimeboxHours);
    }
    if (launchReason === "volume-decay") {
      return describeLaunchVolumeDecayExit(
        fees.currentFees1hUsd,
        rt.config.launchVolumeDecayExitPct,
        fees.peakFees1hUsd,
      );
    }
    if (launchReason === "drawdown") {
      return describeLaunchDrawdownExit(
        trailingEquityUsd(pos),
        resolveLaunchDrawdownPct(
          isLaunchRunnerPosition(pos),
          rt.config.launchRunnerDrawdownPct,
          rt.config.launchExitDrawdownPct,
        ),
        pos.highestValueUsd,
      );
    }
    if (launchReason === "fee-il") {
      return `fee/IL ${frame.metrics.feeIlRatio.toFixed(2)} < 0.5`;
    }
    if (launchReason === "stale-no-fee") {
      const oorMinutes =
        pos.outOfRangeSince === null ? 0 : Math.max(0, (Date.now() - pos.outOfRangeSince) / 60_000);
      return `out of range ${oorMinutes.toFixed(1)}m >= ${rt.config.launchStaleExitMinutes ?? 20}m with measured 1h fees $${(fees.currentFees1hUsd ?? 0).toFixed(2)} <= $${LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD.toFixed(2)}`;
    }
    return "exit";
  }
  /** Launch equity take-profit (Heart Attack TP): launch positions are
   *  exempt from the generic trailing stop, so without this a runner
   *  that doubled gives the gain back to the timebox/drawdown exits. */
  function evaluateLaunchTpExit(pos: PositionRecord): LifecycleExit | null {
    // Mark-dependent: without a verified current mark (failed live read /
    // cached paper inputs) the equity figure is unknown, not a profit.
    if (pos.valueMarkKnown !== true) return null;
    const triggered = launchEquityTakeProfitTriggered({
      currentValueUsd: pos.currentValueUsd,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
      depositedUsd: pos.depositedUsd,
      thresholdPct: rt.config.launchTakeProfitPct ?? 0,
      denomination: rt.config.launchTakeProfitDenomination ?? "usd",
      entrySolPriceUsd: pos.entrySolPriceUsd ?? null,
      // #620: SOL denomination keys off the full validated live cycle price
      // (unknown → trigger disabled), never the budget-capped reserve
      // estimate or the config fallback.
      exitSolPriceUsd: rt.liveCycleSolPriceUsd,
    });
    if (!triggered) return null;
    return {
      reasoning: `[launch-tp] Equity PnL reached +${((rt.config.launchTakeProfitPct ?? 0) * 100).toFixed(1)}% target (${rt.config.launchTakeProfitDenomination ?? "usd"}) — take profit`,
    };
  }
  async function launchExitEvaluation(pos: PositionRecord, fees: LaunchFees1h) {
    const feesMeasuredFresh = frame.poolStateFresh && hasMeasuredFees(frame.metrics);
    const feeIlExitFires = await evaluateLaunchFeeIlExit(frame.metrics, feesMeasuredFresh);
    return launchPositionExit({
      createdAtMs: pos.timestamp,
      now: Date.now(),
      timeboxHours: rt.config.launchTimeboxHours ?? 6,
      volumeDecayExitPct: rt.config.launchVolumeDecayExitPct ?? 0.1,
      // Runner mode uses the shakeout-tolerant drawdown; otherwise the crash
      // calibration applies.
      drawdownPct: resolveLaunchDrawdownPct(
        isLaunchRunnerPosition(pos),
        rt.config.launchRunnerDrawdownPct,
        rt.config.launchExitDrawdownPct,
      ),
      currentFees1hUsd: fees.currentFees1hUsd,
      peakFees1hUsd: fees.peakFees1hUsd,
      // Equity stock vs equity peak (highestValueUsd now tracks equity):
      // comparing banked-fee-inclusive peak to a fee-exclusive mark
      // would overstate drawdown by the banked amount.
      currentValueUsd: trailingEquityUsd(pos),
      // Seed the drawdown peak from the deposit: highestValueUsd stays
      // null until the position appreciates, so an initial 25% loss
      // would otherwise never trip the drawdown gate. A stale (blind)
      // mark OR an unknown mark provenance disables ONLY this
      // mark-dependent rule so the remaining mark-independent rules
      // (timebox, volume-decay, fee-IL) still run.
      peakValueUsd:
        frame.isStaleRead(pos) || pos.valueMarkKnown !== true
          ? null
          : (pos.highestValueUsd ?? pos.depositedUsd),
      // Fee-purity + observation freshness: a modeled ratio
      // (gecko/heuristic) must never fire the launch fee-il exit, and neither
      // may a measured-looking ratio computed from cached/snapshot inputs —
      // the kernel's `fees_measured` flag is that same fresh+datapi gate. The
      // kernel also carries the bin-utilization veto (unknown bins inflate the
      // ratio via the 1× IL multiplier).
      feeIlExitFires,
      staleExitMinutes: rt.config.launchStaleExitMinutes ?? 20,
      outOfRangeSinceMs: pos.outOfRangeSince,
      // Fresh + datapi-measured only: a degraded/cached or non-datapi
      // zero-fee print can never fire the stale-no-fee exit.
      feesMeasuredFresh: frame.poolStateFresh && hasMeasuredFees(frame.metrics),
    });
  }
  function evaluateLaunchExit(
    pos: PositionRecord,
    fees: LaunchFees1h,
  ): Effect.Effect<LifecycleExit | null, never> {
    if (pos.positionMode !== "launch") return Effect.succeed(null);
    // Profits lock before the loss-side lifecycle rules below.
    const tpExit = frame.evaluateLaunchTpExit(pos);
    if (tpExit !== null) return Effect.succeed(tpExit);
    // Stale marks disable only the drawdown input (peakValueUsd null);
    // timebox / volume-decay / fee-IL are mark-independent and still vote.
    return failOpenPromise(
      "cycle.launch-exit-evaluation-blood",
      async () => {
        const launchExitEval = await frame.launchExitEvaluation(pos, fees);
        if (!launchExitEval.exit) return null;
        // The peak is NOT deleted here: the exit decision may still be
        // blocked downstream — the peak stays until the position actually
        // closes (see the launchPeakFees1h prune in the close path).
        const launchReason = launchExitEval.reason ?? "exit";
        return {
          reasoning: `[launch-${launchReason}] ${frame.describeLaunchExitReason(launchReason, pos, fees)}`,
        };
      },
      () => null,
    );
  }
  // Runner scale-in (Heart Attack step 2): the dip band TRACKS the falling
  // price — re-anchor at dip% below the NEW price and top up with fresh
  // quote capital via the atomic rebalance. Runs only when the launch exit
  // did NOT fire this cycle — never scale into a dying position.
  /** Size a runner scale-in top-up leg in that token's atomics (live price
   *  only). Unavailable decimals/price top out at 0 and the top-up is
   *  skipped. The leg is chosen by the target band (see scaleInBandLeg):
   *  a wholly below-market dip band is funded by token Y alone — sizing
   *  token X there would deposit zero (SDK depositOnlyY ignores amountX). */
  function sizeScaleInTopUp(topUpUsd: number, mint: string): Effect.Effect<bigint, never> {
    return Effect.gen(function* () {
      const decimals = yield* rt.adapter
        .getTokenDecimals(mint)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      // Live price only — a hardcoded fallback must never size a
      // top-up (useFallback: false; an unavailable price tops out at
      // 0 and the top-up is skipped).
      const price = (yield* rt.adapter
        .getTokenPrices([mint], { useFallback: false })
        .pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES))))[mint];
      if (decimals === null || price == null || price <= 0) return 0n;
      return BigInt(Math.floor((topUpUsd / price) * 10 ** decimals));
    });
  }
  /** Emit the scale-in REBALANCE (SOL-reserved, dip-anchored, width-capped).
   * Null when the batch SOL budget cannot cover the top-up.
   */
  function emitScaleInDecision(
    pos: PositionRecord,
    topUpUsd: number,
    topUp: { readonly amountXAtomic: bigint; readonly amountYAtomic: bigint },
    scaleInReason: string | null | undefined,
    dipOffsetOverride?: number,
  ): Effect.Effect<AgentDecision | null, never> {
    return Effect.gen(function* () {
      // Reserve the SOL the top-up costs (autonomous canary/live
      // swaps SOL for a non-SOL quote leg): skip — never force —
      // when the batch budget cannot cover it, exactly like ENTER.
      const solCostLamports = yield* resolveScaleInSolCost(
        rt.solFundedEntryMode,
        topUpUsd,
        resolveCycleSolPriceUsd({
          paperTrading: rt.config.paperTrading,
          entrySolPriceUsd: rt.entrySolPriceUsd,
          liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
          paperFallbackSolPriceUsd: rt.config.solPriceUsd,
        }),
        frame.pool.tokenX === SOL_MINT || frame.pool.tokenY === SOL_MINT,
      );
      function reserveScaleInSol(solCostLamports: bigint): boolean {
        if (solCostLamports <= 0n) return true;
        if (rt.entrySolBudgetLamports < solCostLamports) return false;
        rt.entrySolBudgetLamports -= solCostLamports;
        return true;
      }
      if (!reserveScaleInSol(solCostLamports)) {
        logger.info("Runner scale-in skipped — SOL budget insufficient", {
          pool: frame.poolAddress,
          position: pos.positionId,
        });
        return null;
      }
      const dipOffset =
        dipOffsetOverride ??
        resolveRunnerDipOffset(frame.pool.binStep, rt.config.launchRunnerDipPct);
      const runnerWidth = clampRunnerHalfWidth(
        dipOffset,
        rt.config.launchRunnerHalfWidthBins,
        rt.config.maxRebalanceRangeBins,
      );
      // EMIT a position-targeted REBALANCE decision: the normal
      // executor runs it through risk.evaluate (safety pause),
      // the agent overlay and the paper/live dispatch — after every
      // exit gate has had its say this cycle.
      return {
        action: "REBALANCE",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: 1,
        reasoning: `[launch-scale-in] ${scaleInReason ?? "price step reached"}`,
        rebalanceParams: {
          newLowerBinId: frame.pool.activeBinId - runnerWidth + dipOffset,
          newUpperBinId: frame.pool.activeBinId + runnerWidth + dipOffset,
          slippageBps: rt.config.maxSwapSlippageBps ?? 50,
          topUp,
          topUpUsd,
        },
      } as const;
    });
  }
  function maybeScaleInRunner(
    pos: PositionRecord,
    launchLifecycle: LifecycleExit | null,
  ): Effect.Effect<AgentDecision | null, never> {
    if (launchLifecycle !== null) return Effect.succeed(null);
    // Scale-in is an add: blocked while the position's mark OR any sibling
    // position on the pool is blind (sizing sums all pool positions).
    if (frame.poolHasStaleRead()) return Effect.succeed(null);
    if (!(
      isLaunchRunnerPosition(pos) &&
      (rt.config.launchRunnerScaleInEnabled !== false ||
        rt.config.launchWinnerScaleInEnabled === true)
    )) {
      return Effect.succeed(null);
    }
    function sizeRunnerTopUp(): number {
      // Per-pool allocation headroom: a scale-in ADDS new capital to
      // the pool's aggregate exposure — the same cap the risk tail
      // applies to entries. Paper reads the live cash ledger, not the
      // cycle-start wallet snapshot.
      const cashUsd = rt.config.paperTrading
        ? Math.max(rt.paperCashUsd, 0)
        : rt.lastWalletBalanceUsd;
      const poolExposureUsd = Array.from(rt.trackedPositions.values())
        .filter((p) => p.poolAddress === frame.poolAddress)
        .reduce((sum, p) => sum + p.currentValueUsd, 0);
      const portfolioValueUsd =
        cashUsd +
        (rt.config.paperTrading ? rt.paperRentLockedUsd : 0) +
        Array.from(rt.trackedPositions.values()).reduce((sum, p) => sum + p.currentValueUsd, 0);
      const poolCapUsd = Math.max(
        0,
        (rt.config.maxPerPoolAllocationPct ?? 0.4) * portfolioValueUsd - poolExposureUsd,
      );
      return scaleInTopUpUsd({
        walletUsd: cashUsd,
        sizePct: rt.config.launchRunnerScaleInSizePct ?? 0.25,
        poolCapUsd,
        maxTopUpUsd: rt.launchPositionMaxSizeUsdFor(portfolioValueUsd),
      });
    }

    function pickScaleInDecision() {
      const trigger = resolveScaleInTrigger(
        pos.launchRunnerAnchorPrice,
        frame.pool.currentPrice,
        rt.config.launchRunnerScaleInStepPct,
        pos.launchRunnerSteps,
        rt.config.launchRunnerScaleInMaxSteps,
      );
      if (rt.config.launchRunnerScaleInEnabled !== false) {
        const dip = shouldScaleInRunner(trigger);
        if (dip.scale) return { decision: dip, winner: false };
      }
      if (rt.config.launchWinnerScaleInEnabled === true) {
        const equityPositive =
          pos.currentValueUsd + pos.cumulativeFeesClaimedUsd + pos.cumulativeRewardsClaimedUsd >
          pos.depositedUsd;
        const winner = shouldScaleInWinner({ ...trigger, equityPositive });
        if (winner.scale) return { decision: winner, winner: true };
      }
      return {
        decision: { scale: false, reason: null },
        winner: false,
      };
    }

    async function resolveScaleInTopUpTarget(winner: boolean, topUpUsd: number) {
      const dipOffset = winner
        ? 0
        : resolveRunnerDipOffset(frame.pool.binStep, rt.config.launchRunnerDipPct);
      const runnerWidth = clampRunnerHalfWidth(
        dipOffset,
        rt.config.launchRunnerHalfWidthBins,
        rt.config.maxRebalanceRangeBins,
      );
      const leg = await scaleInBandKernel({
        activeBinId: frame.pool.activeBinId,
        newLowerBinId: frame.pool.activeBinId - runnerWidth + dipOffset,
        newUpperBinId: frame.pool.activeBinId + runnerWidth + dipOffset,
      });
      return { dipOffset, leg, legUsd: await scaleInTopUpLegUsdKernel(leg, topUpUsd) };
    }

    return Effect.gen(function* () {
      const { decision: scaleInDecision, winner } = pickScaleInDecision();
      if (scaleInDecision.scale && pos.positionPubKey !== null) {
        const topUpUsd = sizeRunnerTopUp();
        // Size the top-up in the leg(s) that fund the TARGET band — the
        // same band emitScaleInDecision builds below: a wholly
        // below-market dip band takes token Y only, an above-market band
        // token X only, a centered (winner) band splits evenly. Passing
        // the wrong leg deposits zero on-chain (SDK ignores it).
        const { dipOffset, leg, legUsd } = yield* Effect.tryPromise({
          try: () => resolveScaleInTopUpTarget(winner, topUpUsd),
          catch: (cause) => new Error(cause instanceof Error ? cause.message : String(cause)),
        }).pipe(Effect.orDie);
        const amountXAtomic =
          legUsd.xUsd > 0 ? yield* frame.sizeScaleInTopUp(legUsd.xUsd, frame.pool.tokenX) : 0n;
        const amountYAtomic =
          legUsd.yUsd > 0 ? yield* frame.sizeScaleInTopUp(legUsd.yUsd, frame.pool.tokenY) : 0n;
        const sized =
          leg === "x"
            ? amountXAtomic > 0n
            : leg === "y"
              ? amountYAtomic > 0n
              : amountXAtomic > 0n && amountYAtomic > 0n;
        if (topUpUsd >= 5 && sized) {
          return yield* frame.emitScaleInDecision(
            pos,
            topUpUsd,
            { amountXAtomic, amountYAtomic },
            scaleInDecision.reason,
            dipOffset,
          );
        }
      }
      return null;
    });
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
  function maybePositionLossCapExit(pos: PositionRecord): AgentDecision | null {
    const lossInput = {
      depositedUsd: pos.depositedUsd,
      currentValueUsd: pos.currentValueUsd,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
      maxLossPct: resolveEffectiveMaxPositionLossPct(rt.config, pos),
    };
    if (!isPositionLossCapBreached(lossInput)) return null;
    return frame.conf1PositionExit(pos, positionLossCapReasoning(lossInput));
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
    if (!frame.poolStateFresh || frame.isStaleRead(pos)) return null;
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
  function maybeMaxPositionAgeExit(pos: PositionRecord): AgentDecision | null {
    const ageInput = {
      positionMode: pos.positionMode ?? null,
      ageMs: Date.now() - pos.timestamp,
      maxAgeMs: rt.config.maxPositionAgeMs,
    };
    if (!isMaxPositionAgeBreached(ageInput)) return null;
    return frame.conf1PositionExit(pos, maxPositionAgeReasoning(ageInput));
  }
  function maybeFeeStarvationExit(pos: PositionRecord): AgentDecision | null {
    const starveInput = {
      ageMs: Date.now() - pos.timestamp,
      cumulativeFeesUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsUsd: pos.cumulativeRewardsClaimedUsd,
      starveAgeMs: rt.config.feeStarvationAgeMs,
      starveFeesUsd: rt.config.feeStarvationMinFeesUsd ?? 1,
    };
    if (!isFeeStarved(starveInput)) return null;
    return frame.conf1PositionExit(pos, feeStarvationReasoning(starveInput));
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
    supportRangeLifecycle: LifecycleExit | null = null,
  ): Effect.Effect<AgentDecision | null, Error> {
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
    function checkLifecycleExit(): AgentDecision | null {
      if (faLifecycle) return frame.conf1PositionExit(pos, faLifecycle.reasoning);
      if (launchLifecycle) return frame.conf1PositionExit(pos, launchLifecycle.reasoning);
      if (tpTargetLifecycle) return frame.conf1PositionExit(pos, tpTargetLifecycle.reasoning);
      if (supportRangeLifecycle)
        return frame.conf1PositionExit(pos, supportRangeLifecycle.reasoning);
      const nbEverInRange = (rt.positionRangeStatsCache.get(pos.positionId)?.inRangeMs ?? 0) > 0;
      const aboveRange = normalBidAskAboveRangeExitReason({
        config: rt.config,
        pos,
        activeBinId: frame.pool.activeBinId,
        binStep: frame.pool.binStep,
        nowMs: Date.now(),
        everInRange: nbEverInRange,
      });
      return aboveRange === null ? null : frame.conf1PositionExit(pos, aboveRange);
    }
    return Effect.gen(function* () {
      const taCloses = yield* readTaCloses();
      const lifecycleExit = checkLifecycleExit();
      if (lifecycleExit) return lifecycleExit;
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
      if (taExit) return taExit;
      // Bear-lane TA profit-lock: extended top (BB %B ≥ 1 + Supertrend
      // down) closes only a position already in profit.
      const taLockExit = maybeTaProfitLockExit(taCloses, pos);
      if (taLockExit) return taLockExit;
      if (frame.w15Signals.depeg || frame.w15Signals.liquidityDrain) {
        return frame.conf1PositionExit(
          pos,
          buildW15ExitReasoning(frame.w15Signals.depeg, frame.w15Signals.liquidityDrain),
        );
      }
      function taPolicy(position: PositionRecord) {
        const base = resolveTaExhaustionPolicy({
          enabled: rt.config.taExhaustionEnabled,
          rsiThreshold: rt.config.taExhaustionRsiThreshold,
          minHoldMs: rt.config.taExhaustionMinHoldMs,
          minNetUsd: rt.config.taExhaustionMinNetUsd,
          minNetPct: rt.config.taExhaustionMinNetPct,
        });
        // Dynamic maturity floor (TA_EXHAUSTION_MATURITY_FLOOR, default
        // on): the TA exit may not fire before this position's realized
        // fees cover one round trip — the same break-even identity
        // economicExitMature applies to fee/IL and yield-regression
        // exits. Without it the gate fired at ~0.9h median holds and
        // paid certain round-trip costs for a noise-spike price leg.
        // A zero-fee position falls back to MIN_YIELD_EXIT_AGE_MS.
        const ageMs = Math.max(Date.now() - position.timestamp, 0);
        const roundTripCostUsd =
          researchTaCloseCostsUsd(position, ageMs) ??
          economicExitRoundTripCostUsd({
            positionSizeUsd: position.depositedUsd,
            ageMs,
            costs: closeCostKnobsFromConfig(rt.config),
          });
        // Composition (cliff guard included) lives in hold-policy so the
        // replay kernel binds the identical floor (BR8).
        const minHoldMs = resolveTaMaturityFloorMs({
          enabled: rt.config.taExhaustionMaturityFloor === true,
          ageMs,
          accruedFeesUsd: position.cumulativeFeesClaimedUsd,
          roundTripCostUsd,
          fallbackMs: rt.config.minYieldExitAgeMs ?? 43_200_000,
          staticMinHoldMs: base.minHoldMs,
        });
        return minHoldMs > base.minHoldMs ? { ...base, minHoldMs } : base;
      }
      function maybeTaProfitLockExit(
        closes: readonly number[],
        position: PositionRecord,
      ): AgentDecision | null {
        if (rt.config.taGateEnabled === false) return null;
        // Profit-lock prices the mark: never lock (or claim) profit on a blind
        // mark or an unknown-provenance mark (cached/snapshot paper inputs).
        if (frame.isStaleRead(position) || position.valueMarkKnown !== true) return null;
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
          if (frame.isStaleRead(position)) return null;
          const policy = taPolicy(position);
          const ageMs = Math.max(Date.now() - position.timestamp, 0);
          // Pure preflight: the per-position DB/SDK reads below only run
          // when the confluence would actually vote.
          if (taExhaustionVote({ closes, ageMs, policy }) === null) return null;
          const netPnlUsd = yield* projectPositionNetPnlUsd(position);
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
      if (ilExit) return ilExit;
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
          if (frame.isStaleRead(pos)) return null;
          // A cached pool + fallback mark cannot prove a loss-cap breach or
          // dust; only a fresh on-chain value mark stays authoritative.
          if (!frame.poolStateFresh && pos.valueMarkKnown !== true) return null;
          const lossCapExit = frame.maybePositionLossCapExit(pos);
          if (lossCapExit) return lossCapExit;
          // [tremor-exit] right after [position-loss-cap]: repeated flash-dump
          // tremors armed a bounce/re-break exit on the same mark basis.
          const tremorExit = yield* failOpenPromise(
            "live-exit.tremorExit",
            () => maybeTremorExit(pos),
            () => null,
          );
          if (tremorExit) return tremorExit;
          // Market-cap thesis break (opt-in): a measured non-major-leg cap
          // collapse invalidates the entry thesis. Unknown/cached caps fail open.
          const thesisBreakExit = checkThesisBreakExit(pos);
          if (thesisBreakExit) return thesisBreakExit;
          if (!isDustExit(rt.config.dustExitUsd, pos.currentValueUsd)) return null;
          // Dust cleanup: a position whose REAL mark fell below the dust
          // threshold is dead capital — reclaim the slot for a real position.
          // Shadow mode records it; live mode closes it.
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
      function checkAgeExit(): AgentDecision | null {
        const maxAgeExit = frame.maybeMaxPositionAgeExit(pos);
        if (maxAgeExit) return maxAgeExit;
        return suppressEconomicExit ? null : frame.maybeFeeStarvationExit(pos);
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
      if (tvlExit) return tvlExit;
      const ageExit = checkAgeExit();
      if (ageExit) return ageExit;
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
  function economicExitMature(pos: PositionRecord): boolean {
    // One composition, shared with the replay kernel (hold-policy), so a
    // cost-model change cannot land on one side only.
    const ageMs = Math.max(Date.now() - pos.timestamp, 0);
    return (
      ageMs >=
      configEconomicExitMaturityMs(rt.config, {
        ageMs,
        accruedFeesUsd: pos.cumulativeFeesClaimedUsd,
        positionSizeUsd: pos.depositedUsd,
        fallbackMs: rt.config.minYieldExitAgeMs ?? 43_200_000,
      })
    );
  }
  // Dynamic-fee death EXIT (opt-in): the pool's variable-fee ratio has sat
  // under the floor for consecutive datapi prints, so the position is dead
  // capital. Immature positions are exempt (fees need time to appear).
  function checkFeeDeathExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, Error> {
    if (rt.config.dynamicFeeRegimeEnabled !== true || !frame.dynamicFeeRegime.exitSignal) {
      return Effect.succeed(null);
    }
    if (!frame.economicExitMature(pos)) return Effect.succeed(null);
    return Effect.gen(function* () {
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
      const fires = yield* failOpenPromise(
        "cycle.fee-il-exit-blood",
        () => evaluateLiveFeeIlExit(context),
        () => false,
      );
      const verdict = evaluateFeeIlExit(context, fires);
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
    const yieldWindowMature = frame.economicExitMature(pos);
    if (!(
      yieldWindowMature &&
      pos.positionMode !== "launch" &&
      frame.pool.statsSource === "datapi" &&
      frame.poolFeeAprPct > 0
    )) {
      return Effect.succeed(null);
    }
    return Effect.gen(function* () {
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
          entryAprPct = rt.readFiniteLaneNumber(baseline.entryAprPct);
        }
      }
      const verdict = evaluateYieldRegressionExit(
        liveExitContextFor(pos, { entryAprPct: entryAprPct }),
      );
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
    return pos.positionMode !== "launch" && pos.valueMarkKnown === true && !frame.isStaleRead(pos);
  }
  function checkTrailingTpExit(pos: PositionRecord): AgentDecision | null {
    const band = trailingTpBand();
    if (band === null || !trailingTpEligible(pos)) return null;
    const verdict = evaluateTrailingTakeProfit({
      depositedUsd: pos.depositedUsd,
      currentEquityUsd: trailingEquityUsd(pos),
      peakEquityUsd: pos.highestValueUsd ?? pos.depositedUsd,
      ...band,
      minNetUsd: rt.config.takeProfitMinNetUsd ?? 0,
    });
    if (!verdict.exit || verdict.reasoning === null) return null;
    return frame.conf1PositionExit(pos, verdict.reasoning);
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
  /** First deterministic fee/trend EXIT for a position (order preserved). */
  function firstEconomicExit(pos: PositionRecord): Effect.Effect<AgentDecision | null, Error> {
    return Effect.gen(function* () {
      return (
        (yield* frame.checkVolumeAuthExit(pos)) ??
        (yield* frame.checkFeeDecayExit(pos)) ??
        (yield* frame.checkFeeDeathExit(pos)) ??
        (yield* frame.checkFeeIlExit(pos)) ??
        (yield* frame.checkYieldRegressionExit(pos)) ??
        frame.checkTrailingTpExit(pos) ??
        (yield* frame.checkTrailingStopExit(pos))
      );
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
    supportRangeLifecycle: LifecycleExit | null = null,
  ): Effect.Effect<AgentDecision | null, Error> {
    return Effect.gen(function* () {
      const forcedReason = bonusStageExitReason(bonusStage);
      if (forcedReason !== null) return frame.conf1PositionExit(pos, forcedReason);
      const bonusActive = bonusStageIsActive(bonusStage);
      const scaleIn = yield* frame.maybeScaleInRunnerForDecision(pos, launchLifecycle, bonusActive);
      const deterministicExit = yield* frame.checkDeterministicExits(
        pos,
        faLifecycle,
        launchLifecycle,
        tpTargetLifecycle,
        bonusActive ? null : ilDominance,
        bonusActive,
        supportRangeLifecycle,
      );
      if (deterministicExit !== null) return deterministicExit;
      if (bonusActive) return null;
      // An ACTIVE maker-unwind window (opt-in normal lane) is a waiting Ask
      // band that earns no fees until it fills, so the fee-trend/economic and
      // trailing gates would kill it by construction. Capital protection
      // above (loss cap, tremor, IL dominance, W15, TVL, age) stayed armed;
      // the policy's own timeout/loss/downtrend stops run after this call.
      if (makerUnwindWindowActive(pos)) return null;
      // Volume/TVL/fee metrics derived from a cached pool state are not
      // current observations; only mark-verified exits stay armed.
      const exitDecision = frame.poolStateFresh
        ? yield* frame.firstEconomicExit(pos)
        : (frame.checkTrailingTpExit(pos) ?? (yield* frame.checkTrailingStopExit(pos)));
      return exitDecision ?? scaleIn;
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
          // The support-range lifecycle is metadata + age based: the
          // price-dependent invalidation leg stays disabled without a
          // fresh price (0 = unavailable), but the timebox must still
          // fire during a pool-read outage.
          supportRangeLifecycle: yield* frame.resolveSupportRangeLifecycleExitForPosition(pos, 0),
          bonusStage: null,
        };
      });
    }
    return Effect.gen(function* () {
      return {
        ilDominance: frame.computeIlDominance(pos),
        faLifecycle: frame.evaluateFallenAngelExit(pos),
        tpTargetLifecycle: yield* frame.evaluateTpTargetExit(pos),
        supportRangeLifecycle: yield* frame.resolveSupportRangeLifecycleExitForPosition(pos),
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
  function hotBidSovereignExit(pos: PositionRecord): AgentDecision | null {
    const w15 = frame.w15Signals;
    if (w15.depeg !== null || w15.liquidityDrain !== null) {
      return frame.conf1PositionExit(pos, buildW15ExitReasoning(w15.depeg, w15.liquidityDrain));
    }
    const ilDominance = frame.computeIlDominance(pos);
    if (ilDominance !== null) {
      return frame.conf1PositionExit(
        pos,
        taggedExitReason(
          "il-dominance",
          `$${ilDominance.ilUsd.toFixed(2)} IL exceeds ${rt.config.ilDominanceExitFactor ?? 2}× cumulative fees ($${ilDominance.feesClaimedUsd.toFixed(2)}) while out of range`,
        ),
      );
    }
    // The loss cap reads the mark: a stale read or a cached pool with an
    // unverified mark cannot prove a breach.
    if (frame.isStaleRead(pos)) return null;
    if (!frame.poolStateFresh && pos.valueMarkKnown !== true) return null;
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
        const exit = hotBidSovereignExit(pos);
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
      for (const pos of frame.poolPositions) {
        if (pushStaleForcedExit(pos)) continue;
        if (pushRwaMarketHoursExit(pos, rwaExitReason)) continue;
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
          stateExits.supportRangeLifecycle,
        );
        yield* applyPositionExitDecision(pos, decision);
      }
    });
  }
  frame.computePositionHodlUsd = computePositionHodlUsd;
  frame.computeIlDominance = computeIlDominance;
  frame.evaluateFallenAngelExit = evaluateFallenAngelExit;
  frame.evaluateTpTargetExit = evaluateTpTargetExit;
  frame.measureLaunchFees1h = measureLaunchFees1h;
  frame.describeLaunchExitReason = describeLaunchExitReason;
  frame.evaluateLaunchTpExit = evaluateLaunchTpExit;
  frame.launchExitEvaluation = launchExitEvaluation;
  frame.evaluateLaunchExit = evaluateLaunchExit;
  frame.sizeScaleInTopUp = sizeScaleInTopUp;
  frame.emitScaleInDecision = emitScaleInDecision;
  frame.maybeScaleInRunner = maybeScaleInRunner;
  frame.conf1PositionExit = conf1PositionExit;
  frame.maybePositionLossCapExit = maybePositionLossCapExit;
  frame.maybeMaxPositionAgeExit = maybeMaxPositionAgeExit;
  frame.maybeFeeStarvationExit = maybeFeeStarvationExit;
  frame.checkDeterministicExits = checkDeterministicExits;
  frame.checkVolumeAuthExit = checkVolumeAuthExit;
  frame.economicExitMature = economicExitMature;
  frame.checkFeeDecayExit = checkFeeDecayExit;
  frame.checkFeeDeathExit = checkFeeDeathExit;
  frame.checkFeeIlExit = checkFeeIlExit;
  frame.checkYieldRegressionExit = checkYieldRegressionExit;
  frame.checkTrailingTpExit = checkTrailingTpExit;
  frame.checkTrailingStopExit = checkTrailingStopExit;
  frame.maybeScaleInRunnerForDecision = maybeScaleInRunnerForDecision;
  frame.firstEconomicExit = firstEconomicExit;
  frame.decidePositionExit = decidePositionExit;
  frame.alertW15Signals = alertW15Signals;
  frame.evaluateLaunchLifecycleForPosition = evaluateLaunchLifecycleForPosition;
  frame.resolvePoolStateExitContext = resolvePoolStateExitContext;
  frame.runPhase1ExitEvaluation = runPhase1ExitEvaluation;
  frame.pushHotBidSovereignExits = pushHotBidSovereignExits;
}
