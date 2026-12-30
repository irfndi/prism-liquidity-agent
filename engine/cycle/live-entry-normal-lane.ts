/** Normal fee-harvesting ENTER lane: vetting, rotation, sizing and ENTER push. */

import { feesMeasuredOf } from "../fee-known-replay.js";
import { PositionRecord } from "../db-service.js";
import { computeEntrySizeUsd, computeSlotAwareEntrySizeUsd } from "../entry-sizing.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import { taggedExitReason } from "../exit-reason.js";
import {
  expectedEnterProfitUsd,
  rangeActiveShare,
  resolveEnterDailyFeesUsd,
  runnerNetAprPct,
  type ValuedBinUsd,
} from "../fee-capture.js";
import {
  DEFAULT_RUNNER_MIN_FEE_APR,
  isMarketRunnerAprQualified,
  lowestAprHeldPosition,
  shouldRotate,
} from "../market-runner.js";
import { resolveFrameValuedBins } from "./active-band-depth.js";
import { evaluateExpectedProfitGate } from "./entry-economic-gates.js";
import { belowEnterMinTicketEffect } from "./entry-min-ticket.js";
import { resolveRunnerSlotClaim, runnerSlotClaimFor } from "./runner-slot-claim.js";
import {
  applyNormalEntryRangeFields,
  expectedProfitRangeHalfWidth,
  normalEntryRangeReasonSuffix,
  resolveNormalEntrySingleSidedSide,
} from "../paper-ledger.js";
import { rangeWidthGateCheck } from "../range-stats.js";
import {
  evaluatePerPoolAllocationKernel,
  laneCapAllowsKernel,
  WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
} from "../blood-policy-kernels.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  isNormalBidAskSolQuote,
  normalBelowSpotBidAskEnabled,
  normalBelowSpotBidAskReasonSuffix,
} from "../normal-bidask-entry.js";
import { resolveNormalBelowSpotBidAskPlanKernel } from "../blood-normal-bidask-kernels.js";
import { NORMAL_BIDASK_POSITION_MODE } from "../normal-bidask-lifecycle.js";
import { MAX_SINGLE_POSITION_WIDTH_BINS } from "../strategy-service.js";
import { planTpRearm } from "../tp-rearm.js";
import { AgentDecision, type BelowSpotBidAskPlan } from "../types.js";
import { logger, numberOrDefault } from "./cycle-support.js";
import { resolveExpectedProfitHoldingDays } from "./paper-economics.js";
import {
  incumbentNetAprByPositionId,
  resolveLegRiskReason,
  resolveNormalEnterTpLadder,
  resolveNormalEntryConfidence,
  resolveRotationCosts,
  resolveTpLadderSpread,
  tokenRiskScreeningEnabled,
} from "./program-policy.js";
import { resolveNormalEnterSize } from "./proposal-dispatch.js";
import {
  persistSystemOneVerdict,
  stampSystemOneVerdictConsumption,
  systemOneBreakerStateKeyForConfig,
  systemOneGateNeedsHydration,
} from "./systemone-runtime.js";
import * as Effect from "effect/Effect";
import type { SupportRangePlan } from "../support-range.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import {
  consultTokenRisksFailOpen,
  type EnterLaneContext,
  type NormalRotationPlan,
} from "./live-entry-lane-context.js";

export function runNormalLaneStage(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  lane: EnterLaneContext,
  enterGateRejected: boolean,
): Effect.Effect<boolean, never> {
  // ── Normal ENTER ─────────────────────────────────────────
  // Standard fee-harvesting entry: allocation, token-risk overlay,
  // take-profit ladder, ENTER push.
  // Idle-redeploy capture: a fully-vetted pool stays deployable for the
  // redeploy pass (second position or risk-tail rejection). Launch pools
  // are EXCLUDED — the redeploy pass emits STANDARD decisions.
  function parseTpRearmStamp(raw: string | null): number | null {
    if (raw === null || raw === "") return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  function loadTpRearmPlan(): Effect.Effect<ReturnType<typeof planTpRearm>, never> {
    if (rt.config.tpRearmEnabled !== true) return Effect.succeed(null);
    return Effect.gen(function* () {
      const raw = yield* rt.db
        .getMetadata(`tp_rearm:${frame.poolAddress}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return planTpRearm({
        rearmAtMs: parseTpRearmStamp(raw),
        nowMs: Date.now(),
        windowMs: numberOrDefault(rt.config.tpRearmWindowMs, 3_600_000),
        binStep: frame.pool.binStep,
        dipPct: numberOrDefault(rt.config.tpRearmDipPct, 0.03),
        halfWidthBins: frame.rangeHalfWidth,
      });
    });
  }

  function evaluateNormalEnter(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    // Paper-only SOL deep-bid research profile: only the research
    // launch/runner lane may open positions; the normal lane stays
    // silent so the isolated research book never mixes strategies.
    if (frame.solBidResearch) return Effect.succeed(true);
    let tpRearmPlan: ReturnType<typeof planTpRearm> = null;
    let belowSpotBidAskPlan: BelowSpotBidAskPlan | null = null;
    const belowSpotBidAskEnabled =
      rt.config.normalEntryBelowSpotBidaskEnabled === true || normalBelowSpotBidAskEnabled();

    function belowSpotBidAskInput() {
      return {
        activeBinId: frame.pool.activeBinId,
        binStep: frame.pool.binStep,
        halfWidthBins: frame.rangeHalfWidth,
        dipOffsetPct: rt.config.normalBidaskTopOffsetPct ?? 0.08,
        // One Meteora position's cap (70 bins): the resting bid's 60-bin
        // floor is the lane's entry depth, not the rebalance width cap.
        maxBins: MAX_SINGLE_POSITION_WIDTH_BINS,
        minBandBins: rt.config.normalBidaskMinBandBins ?? 60,
        isMajor: !frame.poolHasNonMajorLeg,
        enabled: belowSpotBidAskEnabled,
      };
    }

    // Hard quote guard: a below-spot Y bid only makes sense on a SOL-quoted
    // pool. Never silently fall back to a centered Spot entry on a non-SOL
    // quote — that would deploy a shape the operator never asked for.
    function checkNormalBidAskQuoteGuard(): Effect.Effect<boolean, never> {
      if (!belowSpotBidAskEnabled || !frame.poolHasNonMajorLeg) return Effect.succeed(false);
      if (isNormalBidAskSolQuote(frame.pool.tokenY)) return Effect.succeed(false);
      const reasoning = `[normal-bidask] skipped — quote token ${String(frame.pool.tokenY)} is not SOL (a below-spot SOL bid requires a SOL-quoted pool)`;
      return rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning,
          metrics: frame.metrics,
          riskResult: { approved: false, reason: reasoning },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(
          Effect.catch(() => Effect.void),
          Effect.as(true),
        );
    }

    function normalEntryExpectedHalfWidth(supportRangePlan: SupportRangePlan | null): number {
      if (belowSpotBidAskPlan !== null) {
        return Math.max(0, (belowSpotBidAskPlan.bandBins - 1) / 2);
      }
      return expectedProfitRangeHalfWidth(supportRangePlan, frame.rangeHalfWidth);
    }

    function normalEntryCandidateRange(
      supportRangePlan: SupportRangePlan | null,
      expectedProfitHalfWidthBins: number,
    ) {
      if (belowSpotBidAskPlan !== null) {
        return {
          lowerBinId: belowSpotBidAskPlan.lowerBinId,
          upperBinId: belowSpotBidAskPlan.upperBinId,
        };
      }
      const symmetricHalfWidth = Math.round(expectedProfitHalfWidthBins);
      return {
        lowerBinId: supportRangePlan?.lowerBinId ?? frame.pool.activeBinId - symmetricHalfWidth,
        upperBinId: supportRangePlan?.upperBinId ?? frame.pool.activeBinId + symmetricHalfWidth,
      };
    }

    // Final normal ENTER push (sized + vetted): builds the decision in
    // statements so TA shape/dip fields attach only when present.
    async function pushNormalEnterDecision(args: {
      readonly positionSizeUsd: number;
      readonly halved: boolean;
      readonly stress: number;
      readonly tpLadder: ReturnType<typeof resolveNormalEnterTpLadder>;
      readonly supportRangePlan: SupportRangePlan | null;
    }): Promise<void> {
      const supportRangePlan = args.supportRangePlan;
      const baseReasoning = args.halved
        ? `Strong pool: Fee/IL ${frame.feeIlRatio.toFixed(2)}, auth ${frame.volumeAuth.toFixed(2)}, TVL ${frame.pool.tvlUsd.toFixed(0)} [systemOne-stress-halve stress=${args.stress.toFixed(2)}]`
        : `Strong pool: Fee/IL ${frame.feeIlRatio.toFixed(2)}, auth ${frame.volumeAuth.toFixed(2)}, TVL ${frame.pool.tvlUsd.toFixed(0)}`;
      const rangeSuffix =
        belowSpotBidAskPlan !== null
          ? normalBelowSpotBidAskReasonSuffix(belowSpotBidAskPlan)
          : normalEntryRangeReasonSuffix(supportRangePlan, frame.poolTaDip, tpRearmPlan);
      const reasoning = baseReasoning + rangeSuffix;
      const decision: AgentDecision = {
        action: "ENTER",
        poolAddress: frame.poolAddress,
        // Momentum boost: positive drift earns up to
        // ENTRY_MOMENTUM_CONF_BOOST on the static base confidence
        // (negative → 0), still capped at 0.85. Runner/launch lanes
        // keep the static formula — this is the normal lane only.
        // momentumMetrics (netDriftBins stamped): computeMetrics never
        // stamps drift, so raw metrics would silently zero the boost.
        confidence: resolveNormalEntryConfidence(
          frame.momentumMetrics,
          rt.config.entryMomentumReferenceBins,
          rt.config.entryMomentumConfBoost,
        ),
        reasoning,
        positionSizeUsd: args.positionSizeUsd,
        ...resolveTpLadderSpread(args.tpLadder),
      };
      if (frame.poolTaSignal !== null && rt.config.entryStrategyType === "auto") {
        decision.entryStrategySpec = await rt.resolveEntryStrategySpec(
          rt.config.entryStrategyType,
          frame.volatilityStddev,
          rt.config.volatilityExitStddev,
          frame.netDriftBins,
          frame.poolTaSignal,
          rt.config.taAthBidaskThreshold,
          frame.pool.binStep,
          rt.config.volatilityExitPriceBps,
          rt.config.volatilityExitStddev,
        );
      }
      if (belowSpotBidAskPlan !== null) {
        decision.positionMode = NORMAL_BIDASK_POSITION_MODE;
        decision.entryStrategySpec = belowSpotBidAskPlan.strategySpec;
        decision.entrySingleSidedSide = belowSpotBidAskPlan.forceSingleSided;
        decision.entryDipOffsetBins = -belowSpotBidAskPlan.dipOffsetBins;
        decision.entryBelowSpotBidAsk = belowSpotBidAskPlan;
      } else {
        applyNormalEntryRangeFields(decision, supportRangePlan, frame.poolTaDip, tpRearmPlan);
      }
      frame.rawDecisions.push(decision);
    }

    function normalEntrySizeUsdForSlots(remainingSlots: number): Effect.Effect<number, never> {
      return Effect.gen(function* () {
        const ticketCapUsd = yield* failOpenPromise(
          "cycle.entry-cap-blood",
          () => rt.maxEntrySizeUsdFor(frame.portfolioValueUsd),
          () => rt.config.maxEntrySizeUsd,
        );
        const maxSizeUsd =
          lane.depthCapUsd === null ? ticketCapUsd : Math.min(ticketCapUsd, lane.depthCapUsd);
        if (rt.config.entrySizingMode !== "slot-aware") {
          return computeEntrySizeUsd({
            walletBalanceUsd: frame.walletBalanceUsd,
            tvlUsd: frame.pool.tvlUsd,
            maxSizeUsd,
            floorUsd: rt.entryFloorUsd(),
            walletFraction: rt.config.entrySizeWalletFraction,
            tvlFraction: rt.config.entrySizeTvlFraction,
            riskBudget: lane.lpSizingCaps.riskBudget,
            fractionalKelly: lane.lpSizingCaps.fractionalKelly,
          });
        }
        const currentPoolExposureUsd = frame.openPositions
          .filter((p) => p.poolAddress === frame.poolAddress)
          .reduce((sum, p) => sum + p.currentValueUsd, 0);
        const dynamicSolPriceUsd = resolveCycleSolPriceUsd({
          paperTrading: rt.config.paperTrading,
          entrySolPriceUsd: rt.entrySolPriceUsd,
          liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
          paperFallbackSolPriceUsd: rt.config.solPriceUsd,
        });
        // Live sizing fail-closed: without a dynamic SOL price the gas
        // reserve cannot be valued, so reserve the whole wallet (spendable
        // 0 → size 0 → entry skipped) instead of sizing at a static price.
        const gasReserveUsd = rt.config.paperTrading
          ? 0
          : dynamicSolPriceUsd > 0
            ? (Number(rt.solGasReserveLamports) / 1e9) * dynamicSolPriceUsd
            : frame.walletBalanceUsd;
        return computeSlotAwareEntrySizeUsd({
          walletBalanceUsd: frame.walletBalanceUsd,
          gasReserveUsd,
          remainingSlots,
          minTicketUsd: rt.minEntrySizeUsdFor(frame.portfolioValueUsd),
          maxEntryUsd: maxSizeUsd,
          maxPoolAllocationUsd: Math.max(
            0,
            frame.portfolioValueUsd * rt.config.maxPerPoolAllocationPct - currentPoolExposureUsd,
          ),
          poolTvlUsd: frame.pool.tvlUsd,
          tvlFraction: rt.config.entrySizeTvlFraction,
          riskBudget: lane.lpSizingCaps.riskBudget,
          fractionalKelly: lane.lpSizingCaps.fractionalKelly,
        });
      });
    }

    function proposedNormalEntrySizeUsd(): Effect.Effect<number, never> {
      return normalEntrySizeUsdForSlots(
        Math.max(0, rt.effectiveMaxOpenPositions() - rt.trackedPositions.size),
      );
    }

    function proposedNormalRotationSizeUsd(): Effect.Effect<number, never> {
      // The incumbent EXIT frees exactly one slot, so a globally-full book
      // sizes the replacement against that freed slot (slot-aware mode
      // returns 0 when remainingSlots = 0 and would otherwise block rotation).
      return normalEntrySizeUsdForSlots(
        Math.max(1, rt.effectiveMaxOpenPositions() - rt.trackedPositions.size + 1),
      );
    }

    function timeInRangePctForPosition(position: PositionRecord): Effect.Effect<number> {
      return Effect.gen(function* () {
        const realized = yield* failOpenPromise(
          "cycle.normal-lane-realized-time-in-range",
          () => rt.resolvePositionRealizedTimeInRangePct(position.positionId),
          () => null,
        );
        if (realized !== null) return realized;
        const series = rt.binHistory.get(position.poolAddress) ?? [];
        const halfWidth = Math.max(1, Math.floor((position.upperBinId - position.lowerBinId) / 2));
        return rt.resolveEmpiricalTimeInRangePct(series, halfWidth);
      });
    }

    interface NormalRotationVetting {
      readonly vetted: boolean;
      readonly candidateTimeInRangePct: number;
      /** Expected-profit range bounds (null when fees are unmeasurable). */
      readonly candidateRange: {
        readonly lowerBinId: number;
        readonly upperBinId: number;
      } | null;
      /** USD-valued bins resolved for the candidate pool (null = unmeasured). */
      readonly valuedBins: ReadonlyArray<ValuedBinUsd> | null;
    }

    // Normal-lane challenger vetting (expected-profit + token-risk gates).
    function normalCandidateRotationVetted(
      sizeUsd: number,
    ): Effect.Effect<NormalRotationVetting, never> {
      return Effect.gen(function* () {
        const dailyFeesUsd = resolveEnterDailyFeesUsd(
          frame.datapiStats,
          frame.pool.tvlUsd,
          frame.pool.statsSource,
          frame.pool.fees24hUsd,
        );
        if (dailyFeesUsd == null) {
          return {
            vetted: false,
            candidateTimeInRangePct: 0,
            candidateRange: null,
            valuedBins: null,
          };
        }
        const supportRangePlan = yield* frame.resolveSupportRangePlanForPool();
        const expectedProfitHalfWidthBins = normalEntryExpectedHalfWidth(supportRangePlan);
        const candidateTimeInRangePct = rt.resolveEmpiricalTimeInRangePct(
          frame.recentBins,
          expectedProfitHalfWidthBins,
        );
        const valuedBins = yield* resolveFrameValuedBins(rt, frame);
        const candidateRange = normalEntryCandidateRange(
          supportRangePlan,
          expectedProfitHalfWidthBins,
        );
        const candidateShareEstimate = rangeActiveShare({
          positionSizeUsd: sizeUsd,
          poolTvlUsd: frame.pool.tvlUsd,
          binStep: frame.pool.binStep,
          activeBinId: frame.pool.activeBinId,
          lowerBinId: candidateRange.lowerBinId,
          upperBinId: candidateRange.upperBinId,
          valuedBins,
        });
        const expected = expectedEnterProfitUsd({
          dailyFeesUsd,
          positionSizeUsd: sizeUsd,
          poolTvlUsd: frame.pool.tvlUsd,
          rangeHalfWidthBins: expectedProfitHalfWidthBins,
          binStep: frame.pool.binStep,
          volatilityStddev: frame.volatilityStddev,
          holdingDays: resolveExpectedProfitHoldingDays(rt.config),
          swapCostPct: rt.config.runnerSwapCostPct,
          harvestCostUsd: rt.config.feeCaptureHarvestCostUsd,
          conversionCostPct: rt.config.feeCaptureConversionCostPct,
          txCostUsd: rt.config.harvestTxCostUsdEst,
          timeInRangePct: candidateTimeInRangePct,
          activeBinShare: candidateShareEstimate,
        });
        // AX-DERIVE: the minimum expected net is ONE modeled round trip on
        // this candidate's ticket (the point estimate's own error margin),
        // floored by EXPECTED_PROFIT_MIN_NET_USD.
        const minNetUsd = rt.expectedProfitMinNetUsdFor({
          sizeUsd,
          holdingDays: resolveExpectedProfitHoldingDays(rt.config),
        }).value;
        if (expected == null || expected <= minNetUsd) {
          return { vetted: false, candidateTimeInRangePct, candidateRange, valuedBins };
        }
        if (!tokenRiskScreeningEnabled(rt.config)) {
          return { vetted: true, candidateTimeInRangePct, candidateRange, valuedBins };
        }
        const enterRisk = yield* consultTokenRisksFailOpen(frame.pool, rt.config);
        const riskReasons = [
          resolveLegRiskReason(enterRisk, frame.pool.tokenX, frame.pool.tokenXSymbol),
          resolveLegRiskReason(enterRisk, frame.pool.tokenY, frame.pool.tokenYSymbol),
        ].filter((reason): reason is string => reason !== null);
        return {
          vetted: riskReasons.length === 0,
          candidateTimeInRangePct,
          candidateRange,
          valuedBins,
        };
      });
    }

    // Which normal holder to evict and whether the candidate clears the
    // configured NET-APR multiple; null when no rotation should fire.
    function resolveNormalRotationPlan(
      proposedSizeUsd: number,
      candidateTimeInRangePct: number,
      candidateRange: { readonly lowerBinId: number; readonly upperBinId: number } | null,
      valuedBins: ReadonlyArray<ValuedBinUsd> | null,
    ): Effect.Effect<NormalRotationPlan | null, never> {
      return Effect.gen(function* () {
        const normalIncumbents = Array.from(rt.trackedPositions.values()).filter(
          (position) => !position.positionMode,
        );
        if (normalIncumbents.length === 0) return null;
        const candidatePoolExposureUsd = Array.from(rt.trackedPositions.values())
          .filter((position) => position.poolAddress === frame.poolAddress)
          .reduce((sum, position) => sum + Math.max(position.currentValueUsd, 0), 0);
        const perPoolHeadroomUsd = Math.max(
          frame.portfolioValueUsd * rt.config.maxPerPoolAllocationPct - candidatePoolExposureUsd,
          0,
        );
        const candidateSizeUsd = Math.min(proposedSizeUsd, perPoolHeadroomUsd);
        if (!(candidateSizeUsd > 0)) return null;
        if (yield* belowEnterMinTicketEffect(rt, frame, candidateSizeUsd)) return null;
        const rotationCosts = resolveRotationCosts(
          rt.config.feeCaptureHarvestCostUsd,
          rt.config.feeCaptureConversionCostPct,
          rt.config.minYieldExitAgeMs,
        );
        const timeInRangeByPositionId = new Map<string, number>();
        for (const incumbent of rt.trackedPositions.values()) {
          timeInRangeByPositionId.set(
            incumbent.positionId,
            yield* timeInRangePctForPosition(incumbent),
          );
        }
        const incumbentNetAprs = incumbentNetAprByPositionId(
          rt.trackedPositions.values(),
          frame.poolAddress,
          rt.poolFeeAprByAddress,
          rotationCosts.harvestCostUsd,
          rotationCosts.conversionCostPct,
          (position) => timeInRangeByPositionId.get(position.positionId) ?? 0,
        );
        const worst = lowestAprHeldPosition(
          normalIncumbents.map((position) => ({
            positionId: position.positionId,
            poolAddress: position.poolAddress,
            openedAt: position.timestamp,
          })),
          rt.poolFeeAprByAddress,
          frame.poolAddress,
          {
            minAgeMs: rotationCosts.minAgeMs,
            nowMs: Date.now(),
            selectionScoreByPositionId: incumbentNetAprs,
          },
        );
        if (!worst) return null;
        const candidateShareEstimate =
          candidateRange === null
            ? 0
            : rangeActiveShare({
                positionSizeUsd: candidateSizeUsd,
                poolTvlUsd: frame.pool.tvlUsd,
                binStep: frame.pool.binStep,
                activeBinId: frame.pool.activeBinId,
                lowerBinId: candidateRange.lowerBinId,
                upperBinId: candidateRange.upperBinId,
                valuedBins,
              });
        const candidateNetApr = runnerNetAprPct({
          grossAprPct: frame.poolFeeAprPct,
          poolTvlUsd: frame.pool.tvlUsd,
          shareEstimate: candidateShareEstimate,
          harvestCostUsd: rotationCosts.harvestCostUsd,
          conversionCostPct: rotationCosts.conversionCostPct,
          positionSizeUsd: candidateSizeUsd,
          timeInRangePct: candidateTimeInRangePct,
        });
        const rotationAprMult = rt.config.normalLaneRotationAprMult ?? 3;
        const worstTarget = {
          positionId: worst.positionId,
          poolAddress: worst.poolAddress,
          feeAprPct: worst.feeAprPct,
          tvlUsd: worst.tvlUsd,
        };
        if (!shouldRotate(candidateNetApr, worstTarget, rotationAprMult)) return null;
        return {
          worst,
          candidateSizeUsd,
          candidateNetApr,
          candidateTimeInRangePct,
          candidateShareEstimate,
          rotationAprMult,
          rotationCosts,
          requiredNetAprPct: worst.feeAprPct * rotationAprMult,
        };
      });
    }

    function maybeRotateForNormalCandidate(
      portfolioFull: boolean,
      proposedSizeUsd: number,
    ): Effect.Effect<void, never> {
      if (
        !portfolioFull ||
        rt.config.normalLaneRotationEnabled !== true ||
        frame.pool.statsSource !== "datapi" ||
        !(frame.poolFeeAprPct > 0)
      ) {
        return Effect.void;
      }
      return Effect.gen(function* () {
        if (yield* belowEnterMinTicketEffect(rt, frame, proposedSizeUsd)) {
          logger.info(
            "[rotation] normal rotation withheld — depth-capped challenger below effective min ticket",
            { pool: frame.poolAddress, challengerSizeUsd: proposedSizeUsd },
          );
          return;
        }
        // Rotation is a full replacement decision: vet the candidate with
        // the same final normal-lane gates (expected profit + token risk)
        // before evicting a real position.
        const vetting = yield* normalCandidateRotationVetted(proposedSizeUsd);
        if (!vetting.vetted) return;
        const plan = yield* resolveNormalRotationPlan(
          proposedSizeUsd,
          vetting.candidateTimeInRangePct,
          vetting.candidateRange,
          vetting.valuedBins,
        );
        if (plan === null) return;
        frame.rawDecisions.push({
          action: "EXIT",
          poolAddress: plan.worst.poolAddress,
          positionId: plan.worst.positionId,
          confidence: 1,
          reasoning: taggedExitReason(
            "rotation",
            `normal candidate net ${plan.candidateNetApr.toFixed(0)}% APR >= ${plan.rotationAprMult.toFixed(0)}x held net ${plan.worst.feeAprPct.toFixed(0)}%`,
          ),
        });
        yield* rt.db
          .setMetadata(
            `rotarm:${plan.worst.poolAddress}`,
            JSON.stringify({
              runner: frame.poolAddress,
              at: Date.now(),
              apr: frame.poolFeeAprPct,
              kind: "normal",
              requiredNetAprPct: plan.requiredNetAprPct,
              challengerSizeUsd: plan.candidateSizeUsd,
              shareEstimate: plan.candidateShareEstimate,
              harvestCostUsd: plan.rotationCosts.harvestCostUsd,
              conversionCostPct: plan.rotationCosts.conversionCostPct,
              timeInRangePct: plan.candidateTimeInRangePct,
            }),
          )
          .pipe(Effect.catch(() => Effect.void));
      });
    }

    function maybeRotateNormalAtLaneCap(): Effect.Effect<void, never> {
      if (rt.config.normalLaneRotationEnabled !== true) return Effect.void;
      if (rt.trackedPositions.size < rt.effectiveMaxOpenPositions()) return Effect.void;
      return Effect.gen(function* () {
        const rotationProposedSizeUsd = yield* proposedNormalRotationSizeUsd();
        yield* maybeRotateForNormalCandidate(true, rotationProposedSizeUsd);
      });
    }

    function maybeRotateNormalOnAllocationRejection(
      allocationReason: string,
      proposedSizeUsd: number,
    ): Effect.Effect<void, never> {
      if (rt.config.normalLaneRotationEnabled !== true) return Effect.void;
      if (!allocationReason.startsWith("Max open positions reached")) return Effect.void;
      return Effect.gen(function* () {
        const rotationSizeUsd =
          proposedSizeUsd > 0 ? proposedSizeUsd : yield* proposedNormalRotationSizeUsd();
        yield* maybeRotateForNormalCandidate(true, rotationSizeUsd);
      });
    }

    function checkNormalRangeWidthGate(halfWidthBins: number): Effect.Effect<boolean, never> {
      return Effect.gen(function* () {
        const gate = rangeWidthGateCheck({
          binStep: frame.pool.binStep,
          halfWidthBins,
          minRangeHalfWidthPct: rt.config.minRangeHalfWidthPct,
        });
        if (gate.ok) return false;
        const reason =
          gate.reason ??
          `[range-width] resolved half-width ${halfWidthBins} bins below MIN_RANGE_HALF_WIDTH_PCT ${rt.config.minRangeHalfWidthPct}% — ENTER skipped`;
        logger.info(reason, { pool: frame.poolAddress });
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: reason,
            metrics: frame.metrics,
            riskResult: { approved: false, reason },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        return true;
      });
    }

    function checkNormalLaneCap(): Effect.Effect<boolean, never> {
      return Effect.gen(function* () {
        // Normal-lane sub-cap (AX-I, Lean lane_cap_allows): reserves
        // global slots for launch/fallen-angel/hot lanes. 0 = unlimited.
        const normalLaneCap = rt.config.normalLaneMaxOpenPositions ?? 0;
        if (normalLaneCap <= 0) return false;
        const openNormal = Array.from(rt.trackedPositions.values()).filter(
          (p) => !p.positionMode,
        ).length;
        const laneAllowed = yield* failOpenPromise(
          "live-entry.lane-cap-blood",
          () => laneCapAllowsKernel(openNormal, normalLaneCap, { pool: frame.poolAddress }),
          () => true,
        );
        if (laneAllowed) return false;
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: `[lane-cap] normal lane at cap ${normalLaneCap} (${openNormal} open) — NORMAL_LANE_MAX_OPEN_POSITIONS reached; launch/fallen-angel/hot lanes unaffected`,
            metrics: frame.metrics,
            riskResult: {
              approved: false,
              reason: `[lane-cap] normal lane ${openNormal}/${normalLaneCap}`,
            },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* maybeRotateNormalAtLaneCap();
        return true;
      });
    }

    // ── Contended-slot allocation across lanes ─────────────────────
    // A measured high-yield pool is admitted by the launch/runner lane
    // only after its APR print confirms, so there is always a window in
    // which it is a known runner candidate the launch lane cannot size
    // yet. Two rules keep that window from handing the slot to a
    // lower-expectancy candidate (measured defect: a 746.7 % APR pool
    // refused 14/14 as [alloc-gate] 3/3 while the book held three
    // lower-yield normal positions):
    //   defer — the normal lane never admits the runner candidate itself
    //           (it belongs to the launch lane, which sizes it with the
    //           launch posture once confirmed);
    //   hold  — the normal lane never consumes the LAST free slot while a
    //           runner claim is open elsewhere in this cycle's scan set.
    // Both release with the evidence: the claim is seeded from a measured
    // APR at/above the runner floor, cleared when that pool is evaluated,
    // and the whole path is inert unless MARKET_SCAN_RUNNER_ENABLED.
    function resolveClaimInputs() {
      const runnerFloorAprPct = rt.config.marketScanRunnerMinFeeApr ?? DEFAULT_RUNNER_MIN_FEE_APR;
      const requiredCycles = rt.config.marketScanRunnerConfirmCycles ?? 2;
      const aprQualified =
        !frame.runnerAprOutlier &&
        isMarketRunnerAprQualified({
          enabled: true,
          admittedPools: rt.runnerAdmittedPoolSet(),
          poolAddress: frame.poolAddress,
          statsSource: frame.pool.statsSource,
          feeAprPct: frame.poolFeeAprPct,
          runnerMinFeeApr: rt.config.marketScanRunnerMinFeeApr,
        });
      const baseClaim = aprQualified
        ? runnerSlotClaimFor({
            poolAddress: frame.poolAddress,
            feeAprPct: frame.poolFeeAprPct,
            measured: true,
            runnerFloorAprPct,
            requiredCycles,
          })
        : null;
      const maxOpenPositions = rt.effectiveMaxOpenPositions();
      const openLaunchPositions = Array.from(rt.trackedPositions.values()).filter(
        (position) => position.positionMode === "launch",
      ).length;
      return {
        runnerFloorAprPct,
        // MARKET_SCAN_RUNNER_CONFIRM_CYCLES satisfied → the launch lane owns
        // this pool this cycle, so the normal lane is never reached for it.
        candidate:
          baseClaim === null
            ? null
            : {
                ...baseClaim,
                confirmed: frame.isMarketRunnerCandidate(frame.poolAddress),
              },
        freeSlots: maxOpenPositions - rt.trackedPositions.size,
        maxOpenPositions,
        launchLaneHasCapacity: openLaunchPositions < (rt.config.launchMaxOpenPositions ?? 3),
      };
    }

    function claimReasoning(
      verdict: Exclude<ReturnType<typeof resolveRunnerSlotClaim>, { kind: "none" }>,
      runnerFloorAprPct: number,
    ): string {
      if (verdict.kind === "defer") {
        return `[runner-defer] normal lane declined — measured fee APR ${verdict.claim.feeAprPct.toFixed(1)}% >= runner floor ${runnerFloorAprPct}%; the launch/runner lane sizes this pool once ${verdict.claim.requiredCycles} consecutive measured prints confirm it`;
      }
      return `[slot-hold] normal lane declined the last free slot (${verdict.freeSlots} free of ${verdict.maxOpenPositions}) — runner lane claim on ${verdict.claim.poolAddress} measured ${verdict.claim.feeAprPct.toFixed(1)}% APR >= floor ${runnerFloorAprPct}%`;
    }

    function checkRunnerSlotClaim(): Effect.Effect<boolean, never> {
      if (rt.config.marketScanRunnerEnabled !== true) return Effect.succeed(false);
      return Effect.gen(function* () {
        const inputs = resolveClaimInputs();
        const verdict = resolveRunnerSlotClaim({
          runnerLaneArmed: true,
          launchLaneHasCapacity: inputs.launchLaneHasCapacity,
          freeSlots: inputs.freeSlots,
          maxOpenPositions: inputs.maxOpenPositions,
          evaluatedPoolAddress: frame.poolAddress,
          candidate: inputs.candidate,
          openClaims: Array.from(rt.runnerSlotClaims.values()),
        });
        if (verdict.kind === "none") return false;
        if (verdict.kind === "defer" && inputs.candidate !== null) {
          // Keep the claim open for the rest of this cycle so later normal
          // candidates do not consume the slot this pool needs.
          rt.runnerSlotClaims.set(frame.poolAddress, inputs.candidate);
        }
        const reasoning = claimReasoning(verdict, inputs.runnerFloorAprPct);
        logger.info(reasoning, { pool: frame.poolAddress });
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning,
            metrics: frame.metrics,
            riskResult: { approved: false, reason: reasoning },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        return true;
      });
    }

    // oxlint-disable-next-line complexity -- normal-lane ENTER gate chain + System One consumption persistence.
    return Effect.gen(function* () {
      tpRearmPlan = yield* loadTpRearmPlan();
      if (yield* checkNormalBidAskQuoteGuard()) return true;
      belowSpotBidAskPlan = yield* failOpenPromise(
        "cycle.normal-bidask-plan-blood",
        () => resolveNormalBelowSpotBidAskPlanKernel(belowSpotBidAskInput()),
        () => null,
      );
      if (yield* checkRunnerSlotClaim()) return true;
      if (yield* checkNormalLaneCap()) return true;
      const proposedSizeUsd = yield* proposedNormalEntrySizeUsd();
      // Dust-floor early skip: sizing returned below the entry floor
      // (wallet/TVL shares too small) — name THIS reason instead of
      // letting allocation mislabel it "proposed $0 rounds to zero",
      // and skip its warning-memory upsert (transient wallet state,
      // not a pattern). Audit row only.
      if (proposedSizeUsd < rt.entryFloorUsd()) {
        // Slot-aware sizing returns 0 when the global open-position cap
        // is full; give normal-lane rotation its chance before treating
        // the zero size as a dust-floor skip.
        yield* maybeRotateNormalAtLaneCap();
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: `[entry-size] proposed size $${proposedSizeUsd.toFixed(2)} below $${rt.entryFloorUsd()} floor — wallet/TVL shares cannot fund a dust entry`,
            metrics: frame.metrics,
            riskResult: {
              approved: false,
              reason: `[entry-size] proposed $${proposedSizeUsd.toFixed(2)} < floor $${rt.entryFloorUsd()}`,
            },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        return true;
      }

      // F5: per-pool allocation cap — aggregate across the pool's
      // positions so stacked exposure can't dominate the portfolio.
      const allocationInput = {
        proposedDepositUsd: proposedSizeUsd,
        portfolioValueUsd: frame.portfolioValueUsd,
        openPositions: frame.openPositions,
        maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
        maxOpenPositions: rt.effectiveMaxOpenPositions(),
        poolAddress: frame.poolAddress,
        maxPositionsPerPool: rt.config.maxPositionsPerPool,
      };
      const allocation = yield* failOpenPromise(
        "live-entry.allocation-blood",
        () => evaluatePerPoolAllocationKernel(allocationInput, { pool: frame.poolAddress }),
        () => WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
      );
      if (!allocation.approved) {
        logger.info(`[alloc-gate] Skipping ENTER ${frame.poolAddress} — ${allocation.reason}`);
        yield* rt.memory
          .upsert({
            category: "pattern",
            content: `Allocation gate skipped ENTER on ${frame.poolAddress}: ${allocation.reason}`,
            poolAddress: frame.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: `[alloc-gate] ${allocation.reason}`,
            metrics: frame.metrics,
            riskResult: { approved: false, reason: `[alloc-gate] ${allocation.reason}` },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        // Normal-lane slot rotation: only when the block is the global
        // open-position cap (not a same-pool cap/headroom rejection), so
        // a better normal candidate can replace the worst normal
        // incumbent instead of being skipped. The candidate is vetted
        // inside the helper before any EXIT is emitted.
        yield* maybeRotateNormalOnAllocationRejection(allocation.reason, proposedSizeUsd);
        return true;
      } else {
        // [token-risk] ENTER gate (Wave 18): Jupiter advisory overlay —
        // the FINAL ENTER gate. Runs only AFTER every local predicate and
        // the allocation cap have passed, so an allocation-dead pool (no
        // headroom, or MAX_OPEN_POSITIONS reached) never pays the Jupiter
        // round-trip — when Jupiter is down that was up to a 10s serial
        // timeout per allocation-dead pool per cycle. Blocks entry when
        // either leg carries a hard-risk signal — Jupiter isSus
        // (aggregated RugCheck+Blockaid) or a "low" organic score.
        // Advisory and fail-open: unknown, disabled or failed signals
        // never block entry. Audit-reason precedence: allocation
        // rejections log alloc-gate and consult nothing; token-risk
        // rejections only fire for candidates that survived every local
        // gate. Reuses the per-cycle token-risk cache, so a second
        // consult costs no network call when the screening seam already
        // fetched these mints.
        function checkNormalEnterTokenRisk(): Effect.Effect<boolean, never> {
          return Effect.gen(function* () {
            if (!tokenRiskScreeningEnabled(rt.config)) return false;
            const enterRisk = yield* consultTokenRisksFailOpen(frame.pool, rt.config);
            const riskReasons = [
              resolveLegRiskReason(enterRisk, frame.pool.tokenX, frame.pool.tokenXSymbol),
              resolveLegRiskReason(enterRisk, frame.pool.tokenY, frame.pool.tokenYSymbol),
            ].filter((reason): reason is string => reason !== null);
            if (riskReasons.length === 0) return false;
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: `[token-risk] ${riskReasons.join("; ")} — ENTER blocked`,
                metrics: frame.metrics,
                riskResult: {
                  approved: false,
                  reason: `[token-risk] ${riskReasons.join("; ")}`,
                },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return true;
          });
        }
        if (yield* checkNormalEnterTokenRisk()) return true;
        // Resolve the support-range geometry BEFORE expected-profit so
        // that gate prices the range that will actually be submitted
        // (wider/anchored bands dilute fee share and change churn math);
        // null plan keeps the symmetric rangeHalfWidth fallback. The
        // deliberate below-spot BidAsk plan takes precedence when enabled.
        const supportRangePlan = yield* frame.resolveSupportRangePlanForPool();
        const effectiveSupportRangePlan = belowSpotBidAskPlan === null ? supportRangePlan : null;
        // The deposit shape execution will force, resolved from the SAME
        // precedence the decision fields use: below-spot BidAsk wins, then
        // the support-range band (two-sided), then the TA dip (which owns
        // the shape — a support-spot dip with no forced leg is two-sided),
        // then the TP-rearm dip when no TA dip exists. The economic gates
        // price THAT shape's loss cap.
        const normalEntrySingleSidedSide =
          belowSpotBidAskPlan !== null
            ? belowSpotBidAskPlan.forceSingleSided
            : resolveNormalEntrySingleSidedSide(supportRangePlan, frame.poolTaDip, tpRearmPlan);
        const expectedProfitHalfWidthBins = normalEntryExpectedHalfWidth(supportRangePlan);
        if (belowSpotBidAskPlan !== null) {
          logger.info("[below-spot-bidask] normal-lane entry plan", {
            pool: frame.poolAddress,
            lowerBinId: belowSpotBidAskPlan.lowerBinId,
            upperBinId: belowSpotBidAskPlan.upperBinId,
            bandBins: belowSpotBidAskPlan.bandBins,
            dipOffsetBins: belowSpotBidAskPlan.dipOffsetBins,
            dipOffsetPct: belowSpotBidAskPlan.dipOffsetPct,
          });
        } else if (supportRangePlan !== null) {
          logger.info("[support-range] resolved asymmetric entry range", {
            pool: frame.poolAddress,
            lowerBinId: supportRangePlan.lowerBinId,
            upperBinId: supportRangePlan.upperBinId,
            reason: supportRangePlan.reason,
            targetLowerPct: supportRangePlan.targetLowerPct,
            actualLowerDropPct: supportRangePlan.actualLowerDropPct,
            actualUpperRisePct: supportRangePlan.actualUpperRisePct,
            supportLevel: supportRangePlan.supportLevel,
            supportSource: supportRangePlan.supportSource,
            extendedPeak: supportRangePlan.extendedPeak,
            widthClamped: supportRangePlan.widthClamped,
            allocation: supportRangePlan.allocation,
          });
        }
        // Geometric total-width gate (MIN_RANGE_HALF_WIDTH_PCT): the
        // Meteora 70-bin single-position cap can truncate a requested
        // coverage floor on fine-binStep pools — skip audited instead
        // of silently entering an ultra-tight range.
        if (yield* checkNormalRangeWidthGate(expectedProfitHalfWidthBins)) return true;
        // [expected-profit] normal-lane ENTER must cover a full round
        // trip (entry + exit swaps and txs) over the intended holding
        // period out of STABLE fees — the minimum across Data API
        // fee/TVL windows, so a lone 24h spike never qualifies — after
        // the same churn/IL/harvest costs the runner lane charges.
        // Measured fees only; fail open when unmeasurable so heuristic
        // pools keep their existing gates.
        // A measured zero is rejectable (zero income never covers
        // costs); only unmeasurable fees fail open.

        // Paper-only SystemOne stress soft gate: halve (never veto) the normal
        // ENTER when stress >= threshold. Expected-profit runs on the
        // FULL size first (profit math must not see a halved size that
        // passes costs the full size would fail); the halve applies
        // after, floored at ENTRY_SIZE_FLOOR_USD. Flag-gated, paper
        // only, normal lane only; fail-open on !ok/null stress. A-tune→
        // B-validate: stress>=0.35 kept PF 3.53 vs base 1.74 (split B).
        // Fresh re-consult when the shadow verdict came from cache: the
        // halve is the ONLY behavioral consumer, so it alone gets
        // today's inputs (a stress crossing inside the TTL window flips
        // the halve exactly as a fresh shadow consult would). Fail-open:
        // a failed re-consult keeps the cached verdict, never blocks.
        const enterSize = yield* resolveNormalEnterSize({
          poolAddress: frame.poolAddress,
          pool: frame.pool,
          metrics: frame.metrics,
          volatilityStddev: frame.volatilityStddev,
          netDriftBins: frame.netDriftBins,
          recentBinCount: frame.recentBins.length,
          fullSizeUsd: allocation.adjustedDepositUsd,
          systemOneConsult: frame.advisory.consult,
          systemOneJudgments: frame.advisory.judgments,
          paidConsultAllowed: !systemOneGateNeedsHydration(
            rt.systemOneGateHydration,
            systemOneBreakerStateKeyForConfig(rt.config),
          ),
          paperTrading: rt.config.paperTrading,
          halveEnabled: rt.config.systemOneStressHalveEnabled,
          threshold: rt.config.systemOneStressHalveThreshold ?? 0.35,
          systemOneConfig: rt.config,
          datapiStats: frame.datapiStats,
          oorState: frame.advisory.oorState,
          rangeHalfWidthBins: frame.rangeHalfWidth,
          cooldownActive: frame.advisory.cooldownActive,
          recentPoolLossStreak: frame.advisory.lossStreak ?? undefined,
          exitImpactPct: null,
          onChainFreezeEnabled: frame.advisory.onChainFreezeEnabled,
          reserveBudget: rt.reserveSystemOneBudget,
          releaseBudgetReservation: rt.discardSystemOneBudgetReservation,
          minSizeUsd: rt.entryFloorUsd(),
          checkExpectedProfit: (sizeUsd) =>
            evaluateExpectedProfitGate(
              rt,
              frame,
              sizeUsd,
              undefined,
              normalEntrySingleSidedSide !== undefined,
              belowSpotBidAskPlan,
            ).pipe(Effect.map((result) => result.blocked)),
        });
        // Only a path that actually attempted a consultation may write
        // breaker metadata; a cache-only sizing pass did no provider I/O.
        if (
          enterSize !== null &&
          (enterSize.consultedFresh || enterSize.failedRefreshJudgments !== null)
        ) {
          yield* rt.persistSystemOneGateStateIfReady();
        }
        if (enterSize === null) return true;
        const systemOneThreshold = rt.config.systemOneStressHalveThreshold ?? 0.35;
        const systemOneCacheKey = frame.advisory.cacheKey;
        if (enterSize.failedRefreshJudgments !== null) {
          yield* persistSystemOneVerdict(
            {
              db: rt.db,
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              statsSource: frame.pool.statsSource ?? null,
              feesMeasured: feesMeasuredOf(frame.metrics),
              fromCache: false,
              cacheAgeMs: null,
              judgments: enterSize.failedRefreshJudgments,
              halveApplied: false,
              threshold: systemOneThreshold,
              cacheKey: systemOneCacheKey,
            },
            rt.config,
          );
        }
        let sizingVerdictId: number | null = null;
        if (enterSize.judgments !== null) {
          if (enterSize.consultedFresh) {
            sizingVerdictId = yield* persistSystemOneVerdict(
              {
                db: rt.db,
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                statsSource: frame.pool.statsSource ?? null,
                feesMeasured: feesMeasuredOf(frame.metrics),
                fromCache: false,
                cacheAgeMs: null,
                judgments: enterSize.judgments,
                halveApplied: enterSize.halved,
                threshold: systemOneThreshold,
                cacheKey: systemOneCacheKey,
              },
              rt.config,
            );
          } else if (frame.advisory.consult.fromCache) {
            sizingVerdictId = yield* persistSystemOneVerdict(
              {
                db: rt.db,
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                statsSource: frame.pool.statsSource ?? null,
                feesMeasured: feesMeasuredOf(frame.metrics),
                fromCache: true,
                cacheAgeMs: frame.advisory.consult.cacheAgeMs,
                judgments: enterSize.judgments,
                halveApplied: enterSize.halved,
                threshold: systemOneThreshold,
              },
              rt.config,
            );
          } else if (frame.advisory.consult.verdictId !== null) {
            const consumed = yield* stampSystemOneVerdictConsumption({
              db: rt.db,
              verdictId: frame.advisory.consult.verdictId,
              halveApplied: enterSize.halved,
              stressScore: enterSize.judgments?.regimeStressNoul ?? null,
              threshold: systemOneThreshold,
            });
            // Link only a row whose consumption fields actually landed;
            // an unconfirmed update must not produce a linked row that
            // reports halve_applied=false. ENTER itself stays fail-open.
            sizingVerdictId = consumed ? frame.advisory.consult.verdictId : null;
          }
        }
        frame.advisory.sizingVerdictIdForEnter = sizingVerdictId;
        const positionSizeUsd = enterSize.positionSizeUsd;
        // Halved sizes carry the [systemone-stress-halve] reasoning tag below —
        // no separate log branch (keeps the generator under the
        // complexity gate; the audit record is the observability).
        // Normal-lane take-profit (winrate fix): when enabled, every
        // normal ENTER carries a single-rung TP ladder at
        // TAKE_PROFIT_PCT above entry; the invalidation leg uses the
        // existing trailing-stop pct (the normal lane's downside rule).
        const tpLadder = resolveNormalEnterTpLadder(
          frame.pool.currentPrice,
          rt.config.takeProfitEnabled,
          rt.config.takeProfitPct,
          rt.config.trailingStopPct,
        );
        yield* failOpenPromise(
          "cycle.normal-enter-decision-blood",
          () =>
            pushNormalEnterDecision({
              positionSizeUsd,
              halved: enterSize.halved,
              stress: enterSize.stress,
              tpLadder,
              supportRangePlan: effectiveSupportRangePlan,
            }),
          () => undefined,
        );
      }
      return true;
    });
  }

  return evaluateNormalEnter(enterGateRejected);
}
