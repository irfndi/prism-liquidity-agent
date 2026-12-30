/**
 * Proposal overlay, supervised hold, risk evaluation and ENTER execution
 * preparation for the per-decision tail extracted from program.ts.
 */

import { feesMeasuredOf } from "../fee-known-replay.js";
import { safetyPauseBlockReason } from "../autonomous-runtime.js";
import { applyCopySignalBoost, applyCopySignalV2ToDecision } from "../copy-trading-signals.js";
import { PositionRecord } from "../db-service.js";
import { evaluateCapitalPolicyGate, openExposureUsd } from "../capital-policy.js";
import { resolveEntrySizeActiveBinDepthFraction } from "../entry-sizing.js";
import { activeDepthCapUsdKernel } from "../blood-policy-gates.js";
import { resolveCycleSolPriceUsd, hasNativeSolLeg } from "../entry-sol-budget.js";
import { positionsForPool, proposalConsumedState } from "../execution-helpers.js";
import { valueBinsUsd } from "../fee-capture.js";
import { effectiveMaxPositionsPerPool } from "../config/derived-policy.js";
import { resolvePaperLadderSplit } from "../paper-ledger.js";
import {
  evaluateAgentProposal,
  evaluateAgentRebalanceCapitalGates,
  evaluatePaperValidation,
} from "../risk-service.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import { effectiveMarketMinFeeApr } from "../market-gate.js";
import {
  applyMarketStageSizeMult,
  type MarketStagePolicyDecision,
} from "../market-stage-policy.js";
import { resolveMarketStageEntryPolicyKernel } from "../blood-market-stage-kernels.js";
import { estimateRecoveryProbability } from "../strategy-service.js";
import { resolveStoredVersionPolicy } from "../version-policy.js";
import { AgentDecision, AgentProposal, poolQuotePriceUsd, positivePriceOrNull } from "../types.js";
import { resolveRangeBandDepthUsd } from "./active-band-depth.js";
import { logger } from "./cycle-support.js";
import { rebalanceIntervalMsForPosition } from "./derived-money-audit.js";
import { evaluateExpectedProfitGate, evaluateLaunchEntryNetGate } from "./entry-economic-gates.js";
import { belowEnterMinTicketEffect } from "./entry-min-ticket.js";
import {
  binCrowdingMetricsSummary,
  crowdingLegsForExecutionPlan,
  firstCrowdingBlocker,
  isRunnerLaunchEntry,
  resolveEntryGatePlan,
  type GateEntryPlanResult,
} from "./entry-geometry.js";
import { targetPositionId } from "./live-exit-settlement.js";
import { rwaMarketHoursEnterBlockReason } from "./rwa-market-hours-gate.js";
import {
  buildProposalToEvaluate,
  capEntrySizeToPercentageCeiling,
  commitProposalDecision,
  driftHardFloorReason,
  feeIlHardFloorReason,
  launchDriftHardFloorReason,
  minTicketCapDetail,
  positionRangeChangedOrOpenedAt,
  rebalanceDailyFeesUsd,
  resolvePositionSharePct,
  resolveRebalanceGatePosition,
} from "./program-policy.js";
import {
  decisionChangesExecutableBehavior,
  finalizeAppliedProposalOrBlock,
  recordAppliedProposalRiskDenial,
  retryBlockedProposalConsumption,
  unconsumedBlockedProposalSet,
} from "./proposal-dispatch.js";
import { resizeEnterToFreeSol } from "./sol-budget.js";
import {
  driftGateRejectedKernel,
  estimateEntrySolLamportsKernel,
  prepareProposalWalletReserveKernel,
  resolveRiskWalletReserveKernel,
  shouldHoldForSupervisedApprovalKernel,
  versionPolicyBlocksActionKernel,
  WALLET_RESERVE_FAIL_CLOSED_DECISIONS,
  WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
} from "../blood-policy-kernels.js";
import { opsRiskGuardsKernel } from "../blood-ops-market-guards-kernels.js";
import { checkPerTokenPositionCap } from "../per-token-position-cap.js";
import type { RiskOpsGuardOverrides } from "../contracts/strategy-and-risk.js";
import { failOpenPromise } from "../promise-seam.js";
import { DEFAULT_MAX_NEGATIVE_DRIFT_BINS } from "../strategy-service.js";
import * as Effect from "effect/Effect";
import type { ValuedBinUsd } from "../fee-capture.js";
import type { PaperLadderSplit } from "../paper-ledger.js";
import type { RiskContext, RiskResult } from "../services.js";
import { resolveStopLossOverride } from "./capital-exit-kernels.js";
import { evaluateCapitalExitKernel } from "../blood-exit-ta-guard-kernels.js";
import type { CrowdingLeg, GateEntryPlan } from "./entry-geometry.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import {
  capitalPolicyFor,
  effectiveMaxOpenPositions,
  minEntrySizeUsdFor,
  percentageEntryCeilingPctFor,
} from "./runtime-capital.js";

/** [rwa-market-closed] ENTER gate shared by every ENTER lane's tail. */
function applyRwaMarketHoursEnterGate(
  frame: LivePoolFrame,
  rt: LiveProgramRuntime,
  decision: AgentDecision,
): Effect.Effect<string | null> {
  if (decision.action !== "ENTER") return Effect.succeed(null);
  return failOpenPromise(
    "cycle.rwa-market-hours-enter-blood",
    () => rwaMarketHoursEnterBlockReason(Date.now(), frame.pool, rt.config),
    () => null,
  ).pipe(
    Effect.map((reason) => {
      if (reason === null) return null;
      decision.reasoning = `${reason} — ${decision.reasoning}`;
      return reason;
    }),
  );
}

/** Risk verdict resolution for one decision (RWA block, pause, HOLD, evaluate). */
// oxlint-disable-next-line complexity -- ordered risk gate resolution with kernel overrides.
function resolveDecisionRiskResult(
  rt: LiveProgramRuntime,
  decision: AgentDecision,
  riskCtx: RiskContext,
  pauseBlockReason: string | null,
  rwaBlockReason: string | null,
): Effect.Effect<RiskResult, never> {
  // oxlint-disable-next-line complexity -- ordered risk gate resolution with kernel overrides.
  return Effect.gen(function* () {
    if (rwaBlockReason !== null) return { approved: false, reason: rwaBlockReason };
    if (pauseBlockReason !== null) return { approved: false, reason: pauseBlockReason };
    if (decision.action === "HOLD") {
      return { approved: true, reason: "HOLD — no execution; risk gates skipped" };
    }
    const stopLossOverride = yield* resolveStopLossOverride(
      rt.config.stopLossPct,
      decision,
      riskCtx,
      {
        pool: decision.poolAddress,
      },
    );
    // Blood `exit-ta-guards` `capital_exit`: EXIT approval precedence (the
    // confidence argument is accepted and dropped). Fail OPEN toward EXIT
    // approval: an unavailable kernel never blocks capital protection.
    const exitPriorityApproved = yield* failOpenPromise(
      "cycle.capital-exit-priority-blood",
      () =>
        evaluateCapitalExitKernel(
          {
            danger: decision.action === "EXIT",
            confidencePct: Number.isFinite(decision.confidence) ? decision.confidence * 100 : 0,
          },
          { pool: decision.poolAddress },
        ),
      () => decision.action === "EXIT",
    );
    const capitalExit = { ...stopLossOverride, exitPriorityApproved };
    const deploysFreshCapital =
      decision.action === "ENTER" ||
      (decision.action === "REBALANCE" && decision.rebalanceParams?.topUp !== undefined);
    const openInPool = riskCtx.openPositions.filter(
      (position) => position.poolAddress === decision.poolAddress,
    ).length;
    const opsGuardVerdict = yield* failOpenPromise(
      "cycle.ops-market-guards-risk-blood",
      () =>
        opsRiskGuardsKernel({
          isEnter: deploysFreshCapital,
          halted: riskCtx.rollingRealizedPnlHalted === true,
          poolPresent: decision.poolAddress !== "",
          openInPool,
          maxPerPool: rt.config.maxPositionsPerPool,
        }),
      () => null,
    );
    // Fail CLOSED: an unavailable risk-guard kernel blocks fresh capital.
    const opsGuards: RiskOpsGuardOverrides =
      opsGuardVerdict === null
        ? { haltBlocksEnter: true, poolCountBlocksEnter: true }
        : {
            haltBlocksEnter: opsGuardVerdict.haltBlocks,
            poolCountBlocksEnter: opsGuardVerdict.poolCapBlocks,
          };
    const maxPositionsPerToken = rt.config.maxPositionsPerToken ?? 0;
    const tokenCapVerdict =
      decision.action === "ENTER" && maxPositionsPerToken > 0
        ? yield* failOpenPromise(
            "cycle.risk.token-cap-blood",
            () =>
              checkPerTokenPositionCap({
                candidateTokenMints: riskCtx.candidateTokenMints ?? [],
                openPositions: [...riskCtx.openPositions, ...(riskCtx.externalTokenExposure ?? [])],
                maxPositionsPerToken,
                stablecoinMints: rt.config.stablecoinMints,
              }),
            () => ({
              allowed: false as const,
              mint: "unknown",
              openCount: 0,
              maxPositionsPerToken,
              reason:
                "[token-position-cap] Blood per-token cap kernel unavailable — refusing ENTER while the cap cannot be verified",
            }),
          )
        : undefined;
    const riskCtxWithTokenCap =
      tokenCapVerdict === undefined ? riskCtx : { ...riskCtx, tokenCapVerdict };
    const exposureUsd = riskCtx.openPositions
      .filter((p) => p.poolAddress === decision.poolAddress)
      .reduce((sum, p) => sum + p.currentValueUsd, 0);
    const overrides = yield* failOpenPromise(
      "cycle.risk.wallet-reserve-blood",
      () =>
        resolveRiskWalletReserveKernel(
          {
            portfolioValueUsd: riskCtx.portfolioValueUsd,
            recentPnlUsd: riskCtx.recentPnlUsd,
            maxDrawdownPct: 0.1,
            positionSizeUsd: decision.positionSizeUsd ?? 0,
            maxAllocationPct: rt.config.maxPerPoolAllocationPct,
            existingExposureUsd: exposureUsd,
          },
          { pool: decision.poolAddress },
        ),
      () => WALLET_RESERVE_FAIL_CLOSED_DECISIONS,
    );
    return rt.risk.evaluate(decision, riskCtxWithTokenCap, overrides, capitalExit, opsGuards);
  });
}

type DecisionRiskHelpers = Pick<
  LivePoolFrame,
  | "resolveQueuedProposal"
  | "applyDecisionProposal"
  | "checkSupervisedHold"
  | "applyCopySignalBoostStep"
  | "evaluateDecisionRisk"
  | "prepareEnterExecution"
>;

export function createDecisionRiskHelpers(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): DecisionRiskHelpers {
  // Supervised proposal resolve: latest approved DB-queue proposal for
  // this pool (autonomous mode never consults proposals).
  function resolveQueuedProposal(now: number): Effect.Effect<AgentProposal | null, never> {
    return Effect.gen(function* () {
      if (rt.config.agentProposalMode !== "supervised") return null;
      // SAFETY: the catch fallback is an empty list satisfying ReadonlyArray<AgentProposal>.
      const proposals = yield* rt.db
        .listProposals({ poolAddress: frame.poolAddress, statuses: ["approved"] })
        .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<AgentProposal>)));
      const found =
        rt.findPendingProposal(proposals, frame.poolAddress, rt.config.agentProposalStaleMs, now) ??
        null;
      if (found === null || rt.cycleAppliedProposalIds.has(found.proposalId)) return null;
      // A proposal whose execution dispatched but whose consumption never
      // became durable is blocked: retry consumption here and never
      // re-dispatch it this cycle (recovery cleans the row/marker up; a
      // second execution would duplicate the position).
      const blockedProposalIds = unconsumedBlockedProposalSet(rt);
      if (blockedProposalIds.has(found.proposalId)) {
        const cleared = yield* retryBlockedProposalConsumption(
          rt.db,
          blockedProposalIds,
          found.proposalId,
          found.action,
        );
        logger.warn(
          cleared
            ? "Blocked proposal consumption retried successfully — proposal will not be re-dispatched"
            : "Blocked proposal consumption still failing — proposal remains blocked from re-dispatch (fail closed)",
          { pool: frame.poolAddress, proposalId: found.proposalId },
        );
        return null;
      }
      // A row whose consumption failed to delete/reject can still read
      // `approved`; the durable consumed marker keeps it from replaying. A
      // FAILED marker read is unknown, not permission (fail closed): skip
      // the proposal this cycle rather than re-dispatch an entry that may
      // already exist on-chain.
      const consumed = yield* proposalConsumedState(rt.db, found.proposalId);
      if (consumed === "unknown") {
        logger.warn("Consumed-marker lookup failed — skipping proposal this cycle (fail closed)", {
          pool: frame.poolAddress,
          proposalId: found.proposalId,
        });
      }
      if (consumed !== "not_consumed") return null;
      // Atomic pre-execution claim: two dispatch workers (or a crash-retry)
      // must not both execute the same approved proposal.
      const claimed = yield* rt.db
        .claimProposalExecution(found.proposalId, now)
        .pipe(Effect.catch(() => Effect.succeed(false)));
      return claimed ? found : null;
    });
  }
  // Proposal apply: validate an adopted proposal and apply its adjustment.
  function applyDecisionProposal(
    decision: AgentDecision,
    agentProposal: AgentProposal,
    now: number,
  ): Effect.Effect<
    {
      decision: AgentDecision;
      preApplyDecision: AgentDecision | undefined;
      proposalValidated: boolean;
      appliedAgentProposal: boolean;
      appliedQueuedProposalId: string | undefined;
    },
    never
  > {
    return Effect.gen(function* () {
      let current = decision;
      let preApplyDecision: AgentDecision | undefined;
      let proposalValidated = false;
      let appliedAgentProposal = false;
      let appliedQueuedProposalId: string | undefined;

      // Supervised commit: apply the validated adjustment.
      function commitProposalAdjustment(
        adjustedDecision: AgentDecision,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          logger.info("Agent proposal applied", {
            pool: frame.poolAddress,
            from: decision.action,
            to: adjustedDecision.action,
          });
          preApplyDecision = decision;
          // Proposal hard-floor (0.2.27): a proposal-applied ENTER must
          // not bypass the engine's deterministic hard rejections. The
          // harness (full/supervised) may only operate WITHIN the same
          // safety envelope the deterministic chain enforces — it can
          // downgrade, resize, or echo, but it cannot enter a pool the
          // engine would hard-reject (drift, fee/IL, launch drift).
          // Re-run the same predicates against the ADJUSTED decision;
          // any hit forces HOLD with an audited reason.
          const hardRejectReason =
            feeIlHardFloorReason(
              rt.config.ilProtectionEnabled,
              feesMeasuredOf(frame.metrics),
              frame.feeIlRatio,
              rt.config.minFeeIlRatio,
            ) ??
            driftHardFloorReason(
              rt.launchScanPools.has(frame.poolAddress),
              frame.isMarketRunner(frame.poolAddress),
              frame.netDriftBins,
              rt.config.marketScanMaxNegativeDriftBins,
              yield* Effect.tryPromise(() =>
                driftGateRejectedKernel(
                  frame.netDriftBins,
                  rt.config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
                  { pool: frame.poolAddress },
                ),
              ).pipe(Effect.catch(() => Effect.succeed(true))),
            ) ??
            launchDriftHardFloorReason(
              rt.config.launchScanEnabled,
              frame.netDriftBins,
              rt.config.marketScanRunnerMinDriftBins,
            );
          const committed = commitProposalDecision({
            deterministic: decision,
            adjusted: adjustedDecision,
            hardFloorReason: hardRejectReason,
          });
          if (committed.hardFloorBlocked) {
            logger.warn("Agent proposal ENTER blocked by hard floor — forcing HOLD", {
              pool: frame.poolAddress,
              reason: hardRejectReason,
            });
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "HOLD",
                confidence: 0,
                reasoning: committed.decision.reasoning,
                metrics: frame.metrics,
                riskResult: {
                  approved: false,
                  reason: `[proposal-hard-floor] ${hardRejectReason}`,
                },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
          }
          current = committed.decision;
          proposalValidated = true;
          if (decisionChangesExecutableBehavior(decision, current, rt.config.confidenceThreshold)) {
            appliedAgentProposal = true;
          }

          // Queued proposals are retained until execution succeeds (or
          // the applied decision is a non-executing HOLD) so a
          // transient failure can be retried on the next cycle.
          // Deterministic risk denials reject/drop the proposal earlier.
          // No-op echoes still set the id so the queue entry is consumed.
          appliedQueuedProposalId = agentProposal.proposalId;
          rt.cycleAppliedProposalIds.add(agentProposal.proposalId);
        });
      }

      const proposalToEvaluate = buildProposalToEvaluate(
        agentProposal,
        decision.action,
        decision.confidence,
      );
      const proposalWalletReserve = yield* failOpenPromise(
        "cycle.proposal.wallet-reserve-blood",
        () =>
          prepareProposalWalletReserveKernel(
            {
              portfolioValueUsd: frame.portfolioValueUsd,
              agentProposalMaxPositionSizePct: rt.config.agentProposalMaxPositionSizePct,
              maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
              proposedDepositUsd: proposalToEvaluate.positionSizeUsd,
              action: proposalToEvaluate.action,
              poolAddress: proposalToEvaluate.poolAddress,
              openPositions: frame.openPositions.map((position) => ({
                id: position.id,
                poolAddress: position.poolAddress,
                currentValueUsd: position.currentValueUsd,
              })),
              maxOpenPositions: rt.config.maxOpenPositions,
              maxPositionsPerPool: rt.config.maxPositionsPerPool,
            },
            { pool: frame.poolAddress },
          ),
        () => ({ agentMaxSizeUsd: 0, perPoolCapUsd: 0, unavailable: true }),
      );
      let validation = evaluateAgentProposal(
        proposalToEvaluate,
        {
          openPositions: frame.openPositions,
          portfolioValueUsd: frame.portfolioValueUsd,
          recentPnlUsd: frame.recentPnlUsd,
          poolAddress: frame.poolAddress,
          originalDecision: decision,
          activeBinId: frame.pool.activeBinId,
          candidateTokenMints: [frame.pool.tokenX, frame.pool.tokenY],
        },
        rt.config,
        proposalWalletReserve,
      );

      // Re-run deterministic capital-protection gates for agent REBALANCE
      // so advisors cannot skip min-interval / gas / recovery policy.
      // The gated position is the adjusted decision's target (inherited
      // from the deterministic decision by proposal validation).
      validation = yield* checkProposalRebalanceGates(validation, decision, now);

      function checkProposalRebalanceGates(
        validation: ReturnType<typeof evaluateAgentProposal>,
        decision: AgentDecision,
        now: number,
      ): Effect.Effect<ReturnType<typeof evaluateAgentProposal>, never> {
        return Effect.gen(function* () {
          const gatePos = resolveRebalanceGatePosition(
            validation.adjustedDecision?.positionId,
            decision.positionId,
            rt.trackedPositions,
          );
          if (!(
            validation.valid &&
            validation.adjustedDecision?.action === "REBALANCE" &&
            gatePos !== undefined
          )) {
            return validation;
          }
          const positionCenter = (gatePos.lowerBinId + gatePos.upperBinId) / 2;
          const oorGraceExpired = gatePos.oorCycleCount >= rt.config.oorGracePeriodCycles;
          const recoveryProb = estimateRecoveryProbability(
            frame.recoveryBins,
            Math.abs(frame.pool.activeBinId - positionCenter),
          );
          const positionSharePct = resolvePositionSharePct(
            frame.pool.tvlUsd,
            gatePos.currentValueUsd,
          );
          const positionDailyFeesUsd = rebalanceDailyFeesUsd({
            paperTrading: rt.config.paperTrading,
            feesMeasured: feesMeasuredOf(frame.metrics),
            fees24hUsd: frame.pool.fees24hUsd,
            positionSharePct,
          });
          const capitalGate = evaluateAgentRebalanceCapitalGates({
            now,
            lastRebalanceAt: positionRangeChangedOrOpenedAt(gatePos),
            // AX-DERIVE: same derived dwell as the deterministic rebalance
            // path, so an advisor cannot rebalance on a shorter clock than the
            // engine's own break-even identity allows.
            minRebalanceIntervalMs: rebalanceIntervalMsForPosition(
              rt,
              gatePos,
              now,
              gatePos.lowerBinId <= frame.pool.activeBinId &&
                frame.pool.activeBinId <= gatePos.upperBinId,
            ).value,
            oorGraceExpired,
            minIntervalFloorMs: rt.config.rebalanceGraceFloorMs ?? 3_600_000,
            rebalanceGasCostSol: rt.config.rebalanceGasCostSol,
            solPriceUsd: resolveCycleSolPriceUsd({
              paperTrading: rt.config.paperTrading,
              entrySolPriceUsd: rt.entrySolPriceUsd,
              liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
              paperFallbackSolPriceUsd: rt.config.solPriceUsd,
            }),
            positionDailyFeesUsd,
            minDaysOfFeesPaidAhead: rt.config.gasAwareMinDaysOfFeesPaidAhead,
            recoveryProbability: recoveryProb,
            oorRecoveryHoldThreshold: rt.config.oorRecoveryHoldThreshold,
          });
          if (!capitalGate.approved) {
            return { valid: false, reason: capitalGate.reason };
          }
          return validation;
        });
      }

      function recordProposalRejection(reason: string | undefined): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          logger.warn("Agent proposal rejected", {
            pool: frame.poolAddress,
            reason,
          });
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Agent proposal rejected for ${frame.poolAddress}: ${reason}`,
              poolAddress: frame.poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* rt.db
            .setProposalStatus(agentProposal.proposalId, "rejected")
            .pipe(Effect.catch(() => Effect.void));
          yield* rt.agentState
            .setAgentPolicy({ lastProposalAt: now })
            .pipe(Effect.catch(() => Effect.void));
        });
      }

      if (validation.valid && validation.adjustedDecision) {
        yield* commitProposalAdjustment(validation.adjustedDecision);
        yield* rt.agentState
          .setAgentPolicy({ lastProposalAt: now })
          .pipe(Effect.catch(() => Effect.void));
      } else {
        yield* recordProposalRejection(validation.reason);
      }
      return {
        decision: current,
        preApplyDecision,
        proposalValidated,
        appliedAgentProposal,
        appliedQueuedProposalId,
      };
    });
  }
  // Supervised mode: hold ENTER/REBALANCE without an approved proposal.
  function checkSupervisedHold(
    decision: AgentDecision,
    appliedQueuedProposalId: string | undefined,
  ): Effect.Effect<AgentDecision, never> {
    return Effect.gen(function* () {
      let current = decision;
      const holds = yield* failOpenPromise(
        "cycle.supervised-hold-blood",
        () =>
          shouldHoldForSupervisedApprovalKernel(
            rt.config.agentProposalMode,
            appliedQueuedProposalId !== undefined,
            decision.action,
            { pool: frame.poolAddress },
          ),
        () => false,
      );
      if (holds) {
        logger.info("Supervised mode: holding decision pending approved proposal", {
          pool: frame.poolAddress,
          action: decision.action,
        });
        current = {
          ...decision,
          action: "HOLD",
          reasoning: `Supervised mode: awaiting approved proposal (held ${decision.action}: ${decision.reasoning})`,
        };
      }
      return current;
    });
  }
  // Copy-signal boost: bounded advisory confidence boost (never EXIT).
  function applyCopySignalBoostStep(decision: AgentDecision): Effect.Effect<AgentDecision, never> {
    return Effect.gen(function* () {
      let current = decision;
      const copySignalResult =
        rt.copySignalsOption._tag === "Some"
          ? yield* rt.copySignalsOption.value.getBoost(frame.poolAddress, Date.now())
          : { boost: 0, wallets: [], ignored: 0 };
      if (copySignalResult.boost > 0 && decision.action !== "EXIT") {
        current = applyCopySignalBoost(
          decision,
          copySignalResult,
          rt.config.copySignalsMaxBoost ?? 0.05,
        );
        logger.info("Applied bounded copy-trading signal boost", {
          pool: frame.poolAddress,
          boost: copySignalResult.boost,
          wallets: copySignalResult.wallets.length,
          ignored: copySignalResult.ignored,
          paperTrading: rt.config.paperTrading,
        });
      }
      // Verified v2: ENTER weight clamps the explicit size DOWN to the local
      // cap; creator EXIT is an annotated hint only. A local EXIT decision is
      // returned untouched (sovereignty) and risk evaluation still runs next.
      const beforeV2 = current;
      current = applyCopySignalV2ToDecision(current, copySignalResult);
      if (
        copySignalResult.v2?.creatorExitHint === true &&
        beforeV2.action !== "EXIT" &&
        current !== beforeV2
      ) {
        logger.warn(
          "Verified copy-signal v2 creator EXIT hint — advisory only, local decision stands",
          { pool: frame.poolAddress, seq: copySignalResult.v2.seq },
        );
      }
      return current;
    });
  }
  // Risk evaluation: ctx + evaluate + resize + denial (denied skips execution).
  function evaluateDecisionRisk(
    decision: AgentDecision,
    pos: PositionRecord | undefined,
    _appliedAgentProposal: boolean,
    _preApplyDecision: AgentDecision | undefined,
    appliedQueuedProposalId: string | undefined,
  ): Effect.Effect<{ decision: AgentDecision; riskResult: RiskResult; denied: boolean }, Error> {
    return Effect.gen(function* () {
      // Risk evaluation. HOLD executes nothing, so risk gates are skipped for
      // it — every rejection used to write a 60-day warning memory, and those
      // warnings then suppressed the good-HOLD branch (hasRecentWarning),
      // feeding a self-sustaining spam loop that flooded vector memory.
      const riskCtx = {
        openPositions: frame.openPositions,
        portfolioValueUsd: frame.portfolioValueUsd,
        recentPnlUsd: frame.recentPnlUsd,
        poolAddress: decision.poolAddress,
        activeBinId: frame.pool.activeBinId,
        positionId: decision.positionId,
        rollingRealizedPnlHalted: frame.cycle.rollingRealizedPnlHalted,
        candidateTokenMints: [frame.pool.tokenX, frame.pool.tokenY],
        // Read-only cross-lane exposure: open live DLMM Pro legs count toward
        // the same MAX_POSITIONS_PER_TOKEN cap (never risk sizing/marks). The
        // required flag makes an unhydrated/unreadable live book fail that cap
        // closed; a disabled lane stays zero-impact.
        externalTokenExposure: rt.dlmmProLiveOpenLegs,
        externalTokenExposureRequired: rt.config.dlmmProLiveEnabled === true,
      };
      // Issue #148: the wallet safety pause is informational in shadow mode
      // (no-send by design) — it must never block a decision there.
      const pauseBlockReason = safetyPauseBlockReason(
        rt.autonomousExecution?.mode,
        rt.activeSafetyPause,
        decision.action,
      );
      // [rwa-market-closed] opt-in RWA guard: every ENTER lane (normal,
      // launch/runner, hot-window, fallen-angel and applied
      // agent proposals) passes through this risk tail, so the closed-session
      // block + audit tag live here once. Disabled/non-RWA/open stays inert.
      const rwaBlockReason = yield* applyRwaMarketHoursEnterGate(frame, rt, decision);
      const riskResult: RiskResult = yield* resolveDecisionRiskResult(
        rt,
        decision,
        riskCtx,
        pauseBlockReason,
        rwaBlockReason,
      );

      // Apply risk-adjusted position size cap
      if (riskResult.adjustedSizeUsd && decision.action === "ENTER") {
        decision.positionSizeUsd = riskResult.adjustedSizeUsd;
        decision.reasoning += ` (size capped to $${riskResult.adjustedSizeUsd.toFixed(0)})`;
      }

      if (!riskResult.approved) {
        logger.warn("Risk engine rejected", {
          reason: riskResult.reason,
          pool: frame.poolAddress,
        });
        yield* rt.alertSvc.sendAlert({
          type: "risk_rejection",
          severity: "warning",
          message: `Risk gate rejected ${decision.action} on ${frame.pool.tokenXSymbol}/${frame.pool.tokenYSymbol}: ${riskResult.reason}`,
          poolAddress: decision.poolAddress,
          ...(pos !== undefined ? { positionId: pos.positionId } : undefined),
          data: { action: decision.action, reason: riskResult.reason },
        });
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: decision.poolAddress,
            action: decision.action,
            confidence: decision.confidence,
            reasoning: decision.reasoning,
            metrics: frame.metrics,
            riskResult,
            executed: false,
            paperTrading: rt.config.paperTrading,
            positionId: targetPositionId(decision, pos),
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* rt.memory
          .upsert({
            category: "warning",
            content: `Decision rejected: ${riskResult.reason}. Action: ${decision.action}`,
            poolAddress: decision.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));

        // Deterministic risk denial: reject the applied queued proposal
        // so it is not re-selected next cycle. Transient execution
        // failures still retry via finalize.
        yield* recordAppliedProposalRiskDenial(rt.db, appliedQueuedProposalId);
        frame.finalDecisions.push(decision);
        const denied: boolean = true;
        return { decision, riskResult, denied };
      }
      return { decision, riskResult, denied: false };
    });
  }
  // ENTER execution prep: live wallet gate, strategy/range logs, SOL budget gate.
  // done=true means the decision was fully handled (pushed + audited); skip the rest.
  /** Audit text for a scale-in top-up the capital policy would not fund. */
  function topUpDropReason(
    verdict: ReturnType<typeof evaluateCapitalPolicyGate>,
    requestedUsd: number,
  ): string {
    if (verdict.kind === "skip") return verdict.reason.replace("[capital-policy] ", "");
    return (
      `[capital-policy] scale-in top-up clamped from $${requestedUsd.toFixed(2)} to ` +
      `$${verdict.sizeUsd.toFixed(2)} (${verdict.cappedBy})`
    );
  }

  function prepareEnterExecution(
    decision: AgentDecision,
    appliedQueuedProposalId: string | undefined,
  ): Effect.Effect<{ done: boolean; reservedSolLamports?: bigint }, never> {
    // oxlint-disable-next-line complexity -- linear ENTER gate chain: each gate is its own closure, and every branch is one gate.
    return Effect.gen(function* () {
      function checkPaperValidationEnter(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (rt.config.paperTrading || decision.action !== "ENTER") return null;
          const paperDays = yield* rt.readPaperDays;
          const validation = evaluatePaperValidation({
            paperTrading: false,
            paperDaysAccumulated: paperDays,
            minDays: rt.config.paperValidationMinDays,
            enforce: rt.config.paperValidationEnforce,
          });
          if (validation.warning) {
            logger.warn(`[paper-validation] ${validation.warning}`);
          }
          if (validation.approved) return null;
          logger.warn(
            `[paper-validation] Blocking live ENTER on ${frame.poolAddress} — ${validation.reason}`,
          );
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Paper validation gate blocked live ENTER on ${frame.poolAddress}: ${validation.reason}`,
              poolAddress: frame.poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));

          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: decision.action,
              confidence: decision.confidence,
              reasoning: `[paper-validation] ${validation.reason}`,
              metrics: frame.metrics,
              riskResult: { approved: false, reason: validation.reason },
              executed: false,
              paperTrading: false,
            })
            .pipe(Effect.catch(() => Effect.void));
          frame.finalDecisions.push(decision);
          return { done: true };
        });
      }

      // Version policy enter-only halt (version-policy.json / deprecated
      // FORCE_UPDATE_*): ALL new ENTERs pass through this shared tail. A
      // policy halt skips the ENTER capacity-style (audited [version-gate],
      // warning memory, no entry-failure backoff, NEVER a process exit) and
      // NEVER touches EXIT / REBALANCE / settlement / claims / reconcile.
      // During a grace window the ENTER proceeds with an audit note appended.
      function checkVersionPolicyEnter(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          const evaluation = yield* resolveStoredVersionPolicy(rt.config, rt.db, Date.now());
          const versionBlocks = yield* Effect.tryPromise(() =>
            versionPolicyBlocksActionKernel(decision.action, evaluation, {
              pool: frame.poolAddress,
            }),
          ).pipe(Effect.catch(() => Effect.succeed(false)));
          if (versionBlocks) {
            const reason = `[version-gate] ${evaluation.reason ?? "version policy halts new ENTERs"} — new ENTER skipped (enter-only halt; EXIT/REBALANCE/settlements/claims/reconcile continue normally; not an execution failure)`;
            logger.warn("Enter skipped by version gate", {
              pool: frame.poolAddress,
              reason: evaluation.reason,
            });
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: decision.confidence,
                reasoning: reason,
                metrics: frame.metrics,
                riskResult: { approved: false, reason },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* rt.memory
              .upsert({
                category: "warning",
                content: `Entry skipped for ${frame.poolAddress}: ${reason}`,
                poolAddress: frame.poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* finalizeAppliedProposalOrBlock(
              rt.db,
              unconsumedBlockedProposalSet(rt),
              appliedQueuedProposalId,
              false,
              decision.action,
            );
            frame.finalDecisions.push(decision);
            return { done: true };
          }
          if (evaluation.status === "grace" && evaluation.graceEndsAtMs !== null) {
            decision.reasoning += ` [version-gate] grace window active until ${new Date(evaluation.graceEndsAtMs).toISOString()} (minSupported ${evaluation.policy?.minSupported ?? "unknown"}); ENTER allowed`;
          }
          return null;
        });
      }

      // Market-stage ENTER-only posture (Issue #574 Slice 3): crash blocks new
      // ENTERs (all lanes); thin raises the measured market fee-APR floor and
      // scales ENTER size down. Disabled/unknown/growth/reversal are no-ops.
      function currentMarketStagePolicy(): Promise<MarketStagePolicyDecision> {
        return resolveMarketStageEntryPolicyKernel({
          enabled: rt.config.marketStagePolicyEnabled === true,
          stage: rt.marketStageResult.stage,
          feeFloorMult: rt.config.marketStageThinFeeFloorMult,
          sizeMult: rt.config.marketStageThinSizeMult,
        });
      }

      function currentMarketStagePolicyEffect(): Effect.Effect<MarketStagePolicyDecision, never> {
        return Effect.tryPromise(() => currentMarketStagePolicy()).pipe(
          Effect.catch(() =>
            Effect.succeed<MarketStagePolicyDecision>({
              action: "none",
              blockEnter: false,
              feeFloorMult: 1,
              sizeMult: 1,
            }),
          ),
        );
      }

      function skipMarketStageEnter(
        reason: string,
        memoryContent: string,
      ): Effect.Effect<{ done: boolean }, never> {
        return Effect.gen(function* () {
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: decision.confidence,
              reasoning: reason,
              metrics: frame.metrics,
              riskResult: { approved: false, reason },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* rt.memory
            .upsert({ category: "warning", content: memoryContent, poolAddress: frame.poolAddress })
            .pipe(Effect.catch(() => Effect.void));
          yield* finalizeAppliedProposalOrBlock(
            rt.db,
            unconsumedBlockedProposalSet(rt),
            appliedQueuedProposalId,
            false,
            decision.action,
          );
          frame.finalDecisions.push(decision);
          return { done: true };
        });
      }

      function checkMarketStageCrashBlock(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          const policy = yield* currentMarketStagePolicyEffect();
          if (!policy.blockEnter) return null;
          const reason = `[market-stage] stage=${rt.marketStageResult.stage} MARKET_STAGE_POLICY_ENABLED=true — new ENTERs blocked (entry-only; EXIT/REBALANCE unaffected)`;
          logger.warn("Enter skipped by market-stage crash block", {
            pool: frame.poolAddress,
            stage: rt.marketStageResult.stage,
          });
          return yield* skipMarketStageEnter(
            reason,
            `Entry skipped for ${frame.poolAddress}: ${reason}`,
          );
        });
      }

      function checkMarketStageThinFeeFloor(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          const policy = yield* currentMarketStagePolicyEffect();
          if (policy.action !== "throttle" || policy.feeFloorMult <= 1) return null;
          // Measured datapi fees only — modeled/heuristic fees fail open here.
          if (!feesMeasuredOf(frame.metrics) || !Number.isFinite(frame.poolFeeAprPct)) {
            return null;
          }
          const baseFloor = effectiveMarketMinFeeApr(frame.pool, {
            minFeeApr: rt.config.marketScanMinFeeApr,
            majorMinFeeApr: rt.config.marketScanMajorMinFeeApr,
            stablecoinMints: rt.config.stablecoinMints,
          });
          const floor = baseFloor * policy.feeFloorMult;
          if (!(Number.isFinite(floor) && frame.poolFeeAprPct < floor)) return null;
          const reason = `[market-stage-throttle] stage=${rt.marketStageResult.stage} MARKET_STAGE_POLICY_ENABLED=true fee-floor=${floor.toFixed(1)}% (base ${baseFloor.toFixed(1)}% × ${policy.feeFloorMult}) > measured fee APR ${frame.poolFeeAprPct.toFixed(1)}% — ENTER skipped (entry-only; EXIT/REBALANCE unaffected)`;
          logger.info(reason, {
            pool: frame.poolAddress,
            stage: rt.marketStageResult.stage,
          });
          return yield* skipMarketStageEnter(
            reason,
            `Entry skipped for ${frame.poolAddress}: ${reason}`,
          );
        });
      }

      const versionGate = yield* checkVersionPolicyEnter();
      if (versionGate) return versionGate;

      const marketStageCrashGate = yield* checkMarketStageCrashBlock();
      if (marketStageCrashGate) return marketStageCrashGate;

      const marketStageFeeGate = yield* checkMarketStageThinFeeFloor();
      if (marketStageFeeGate) return marketStageFeeGate;

      // AX-X min-ticket expectancy guard: the FINAL size (post risk-cap,
      // post allocation — this tail is the shared choke point for the
      // normal, launch, hot-window, and fallen-angel ENTER lanes) is
      // skipped when positive-but-below MIN_ENTRY_SIZE_USD. Never raised
      // to meet the floor (that could breach the caps that sized it).
      // Capacity/policy skip, not a failure: audited + warning memory,
      // no entry-failure backoff; an applied queued proposal follows the
      // wallet-reserve contract (retained for retry next cycle).
      // Percentage ceiling is a GLOBAL ENTER cap: normal, launch,
      // hot-window and fallen-angel all pass through here. The static USD
      // ceiling remains conservative-lane-only.
      yield* capEntrySizeToPercentageCeiling(
        decision,
        frame.portfolioValueUsd,
        percentageEntryCeilingPctFor(rt, frame.portfolioValueUsd),
      );
      // AX-CAP final-size gate on every ENTER lane, after the percentage
      // ceiling so it sees the size that would actually be submitted. A
      // REFUSED policy blocks the entry outright (falling back to the static
      // limits on degenerate input is the tiny-trade-on-unmeasured-capital
      // case the refusal exists to prevent); a derived policy clamps the size
      // to its ticket and to the deployment headroom left by existing
      // exposure. EXITs never reach this gate.
      function checkCapitalPolicyEnter(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          const verdict = evaluateCapitalPolicyGate({
            policy: capitalPolicyFor(rt, frame.portfolioValueUsd),
            requestedSizeUsd: decision.positionSizeUsd ?? 0,
            existingExposureUsd: openExposureUsd(rt.trackedPositions.values()),
            tracked: [...rt.trackedPositions.values()],
          });
          if (verdict.kind === "allow") {
            if (verdict.cappedBy === "none") return null;
            decision.positionSizeUsd = verdict.sizeUsd;
            decision.reasoning += ` ([capital-policy] size clamped to $${verdict.sizeUsd.toFixed(2)} by the ${verdict.cappedBy})`;
            return null;
          }
          const reason = `[capital-policy] ENTER skipped — ${verdict.reason.replace("[capital-policy] ", "")}`;
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: decision.confidence,
              reasoning: reason,
              metrics: frame.metrics,
              riskResult: { approved: false, reason },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Entry skipped for ${frame.poolAddress}: ${reason}`,
              poolAddress: frame.poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* finalizeAppliedProposalOrBlock(
            rt.db,
            unconsumedBlockedProposalSet(rt),
            appliedQueuedProposalId,
            false,
            decision.action,
          );
          frame.finalDecisions.push(decision);
          return { done: true };
        });
      }

      // AX-CAP stage 2: a launch scale-in is a REBALANCE carrying FRESH
      // capital in rebalanceParams.topUp, and it never reached the ENTER gate
      // above — so it was sized off a flat per-lane dollar cap and the policy
      // had no vote on it. Same two clamps, with the ticket measured against
      // the position's RESULTING size rather than the increment. A top-up the
      // policy will not fund is DROPPED and the band move still executes, so a
      // clamped scale-in can never block a reposition.
      function checkCapitalPolicyTopUp(): Effect.Effect<null, never> {
        return Effect.gen(function* () {
          const topUp = resolveScaleInTopUp();
          if (topUp === null) return null;
          const verdict = evaluateCapitalPolicyGate({
            policy: capitalPolicyFor(rt, frame.portfolioValueUsd),
            requestedSizeUsd: topUp.usd,
            existingExposureUsd: openExposureUsd(rt.trackedPositions.values()),
            tracked: [...rt.trackedPositions.values()],
            mode: "top-up",
            existingPositionValueUsd: topUp.positionValueUsd,
          });
          if (verdict.kind === "allow" && verdict.sizeUsd >= topUp.usd) return null;
          const reason = topUpDropReason(verdict, topUp.usd);
          delete topUp.params.topUp;
          delete topUp.params.topUpUsd;
          // Provenance survives the dropped funding: the band still moved, so
          // the anchor price and step count must advance or the same step
          // trigger re-fires every cycle and re-issues this rebalance.
          topUp.params.launchScaleIn = true;
          decision.reasoning += ` ([capital-policy] scale-in top-up dropped — ${reason})`;
          logger.warn("[capital-policy] scale-in top-up dropped", {
            pool: frame.poolAddress,
            position: decision.positionId ?? "unknown",
            topUpUsd: topUp.usd,
            allowedUsd: verdict.kind === "allow" ? verdict.sizeUsd : 0,
            reason,
          });
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Scale-in top-up dropped for ${frame.poolAddress}: ${reason}`,
              poolAddress: frame.poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          return null;
        });
      }

      /** The scale-in increment this REBALANCE carries, or null when there is none. */
      function resolveScaleInTopUp(): {
        readonly params: NonNullable<AgentDecision["rebalanceParams"]>;
        readonly usd: number;
        readonly positionValueUsd: number;
      } | null {
        const params = decision.rebalanceParams;
        if (decision.action !== "REBALANCE" || params === undefined) return null;
        const topUpUsd = params.topUpUsd ?? 0;
        if (params.topUp === undefined || !(topUpUsd > 0)) return null;
        const position =
          decision.positionId !== undefined
            ? rt.trackedPositions.get(decision.positionId)
            : undefined;
        return {
          params,
          usd: topUpUsd,
          positionValueUsd: Math.max(0, position?.currentValueUsd ?? 0),
        };
      }

      function checkMinTicketEnter(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          const minEntrySizeUsd = minEntrySizeUsdFor(rt, frame.portfolioValueUsd);
          if (!(yield* belowEnterMinTicketEffect(rt, frame, decision.positionSizeUsd))) {
            return null;
          }
          const sizeUsd = decision.positionSizeUsd ?? 0;
          const capDetail = yield* failOpenPromise(
            "cycle.min-ticket-cap-detail",
            () => minTicketCapDetail(rt.config, frame.portfolioValueUsd),
            () => "",
          );
          const reason = `[min-ticket] finalized entry size $${sizeUsd.toFixed(2)} below MIN_ENTRY_SIZE_USD $${minEntrySizeUsd} — ENTER skipped (sub-minimum tickets ran PF < 1 on-chain; size not raised)${capDetail}`;
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: decision.confidence,
              reasoning: reason,
              metrics: frame.metrics,
              riskResult: { approved: false, reason },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Entry skipped for ${frame.poolAddress}: ${reason}`,
              poolAddress: frame.poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* finalizeAppliedProposalOrBlock(
            rt.db,
            unconsumedBlockedProposalSet(rt),
            appliedQueuedProposalId,
            false,
            decision.action,
          );
          frame.finalDecisions.push(decision);
          return { done: true };
        });
      }

      const capitalPolicyGate = yield* checkCapitalPolicyEnter();
      if (capitalPolicyGate) return capitalPolicyGate;

      yield* checkCapitalPolicyTopUp();

      // Active/range-band USD depth share cap on the FINALIZED ENTER size:
      // every lane (normal, launch, hot-window, fallen-angel, proposals) passes
      // through this tail. Caps the ticket at measured range-band depth ×
      // ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION so a deep pool with thin active
      // bins cannot self-dilute or exit into slippage. Unmeasured depth (bins
      // not fetched/priced, reservesKnown false) or fraction 0 leaves the size
      // untouched; a cap below the minimum ticket is then skipped by
      // [min-ticket] below (capacity-style, never raised to meet the floor).
      function capEntrySizeToActiveBandDepth(): Effect.Effect<
        | { readonly done: true }
        | { readonly preCapSizeUsd: number; readonly cappedSizeUsd: number }
        | null,
        never
      > {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          const sizeUsd = decision.positionSizeUsd;
          if (sizeUsd === undefined || !(sizeUsd > 0)) return null;
          const fraction = resolveEntrySizeActiveBinDepthFraction(
            rt.config.entrySizeActiveBinDepthFraction,
          );
          if (!(fraction > 0)) return null;
          const planResult = resolveGateEntryPlanForPool();
          if (!planResult.ok) return null;
          const depthUsd = yield* resolveRangeBandDepthUsd(
            rt,
            frame,
            planResult.plan.lowerBinId,
            planResult.plan.upperBinId,
          );
          if (depthUsd === null) return null;
          const capUsd = yield* failOpenPromise(
            "cycle.active-depth-cap-blood",
            () => activeDepthCapUsdKernel(depthUsd, fraction),
            () => null,
          );
          if (capUsd === null || !(capUsd < sizeUsd)) return null;
          if (capUsd === 0) {
            const reason = `[active-depth] active-band depth cap $0.00 = ${(fraction * 100).toFixed(1)}% of active-band depth $${depthUsd.toFixed(2)} — ENTER skipped (capacity-style; zero-capable ticket not raised)`;
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: decision.confidence,
                reasoning: reason,
                metrics: frame.metrics,
                riskResult: { approved: false, reason },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* rt.memory
              .upsert({
                category: "warning",
                content: `Entry skipped for ${frame.poolAddress}: ${reason}`,
                poolAddress: frame.poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* finalizeAppliedProposalOrBlock(
              rt.db,
              unconsumedBlockedProposalSet(rt),
              appliedQueuedProposalId,
              false,
              decision.action,
            );
            frame.finalDecisions.push(decision);
            return { done: true };
          }
          decision.positionSizeUsd = capUsd;
          decision.reasoning += ` ([active-depth] size capped to $${capUsd.toFixed(2)} = ${(fraction * 100).toFixed(1)}% of active-band depth $${depthUsd.toFixed(2)})`;
          logger.info("[active-depth] entry size capped to active-band depth share", {
            pool: frame.poolAddress,
            requestedSizeUsd: sizeUsd,
            cappedSizeUsd: capUsd,
            activeBandDepthUsd: depthUsd,
            fraction,
          });
          return { preCapSizeUsd: sizeUsd, cappedSizeUsd: capUsd };
        });
      }

      const activeDepthCap = yield* capEntrySizeToActiveBandDepth();
      if (activeDepthCap !== null && "done" in activeDepthCap) return activeDepthCap;

      // Thin-stage size throttle: reduce the finalized ENTER size by the
      // configured multiplier; never raised to meet the min ticket (a
      // below-minimum throttled size is skipped with a [market-stage-throttle]
      // row). Other stages / disabled policy are byte-identical no-ops.
      function applyMarketStageThinSize(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          const policy = yield* currentMarketStagePolicyEffect();
          if (policy.action !== "throttle" || policy.sizeMult >= 1) return null;
          const currentSize = decision.positionSizeUsd;
          if (currentSize === undefined || !(currentSize > 0)) return null;
          const reduced = applyMarketStageSizeMult(currentSize, policy.sizeMult);
          if (!(reduced > 0) || reduced >= currentSize) return null;
          if (yield* belowEnterMinTicketEffect(rt, frame, reduced)) {
            const minEntrySizeUsd = minEntrySizeUsdFor(rt, frame.portfolioValueUsd);
            const reason = `[market-stage-throttle] stage=${rt.marketStageResult.stage} MARKET_STAGE_POLICY_ENABLED=true size×${policy.sizeMult} ($${currentSize.toFixed(2)} -> $${reduced.toFixed(2)}) below minimum ticket $${minEntrySizeUsd.toFixed(2)} — ENTER skipped (size not raised; entry-only)`;
            logger.info(reason, { pool: frame.poolAddress, stage: rt.marketStageResult.stage });
            return yield* skipMarketStageEnter(
              reason,
              `Entry skipped for ${frame.poolAddress}: ${reason}`,
            );
          }
          decision.positionSizeUsd = reduced;
          decision.reasoning += ` ([market-stage-throttle] stage=${rt.marketStageResult.stage} size×${policy.sizeMult} $${currentSize.toFixed(2)} -> $${reduced.toFixed(2)})`;
          logger.info(
            `[market-stage-throttle] thin stage scaled ENTER size for ${frame.poolAddress}: $${currentSize.toFixed(2)} -> $${reduced.toFixed(2)}`,
            { stage: rt.marketStageResult.stage, sizeMult: policy.sizeMult },
          );
          return null;
        });
      }

      const marketStageSizeGate = yield* applyMarketStageThinSize();
      if (marketStageSizeGate) return marketStageSizeGate;

      const minTicketGate = yield* checkMinTicketEnter();
      if (minTicketGate) return minTicketGate;

      // A depth-capped ticket is a smaller deployment than the lane priced its
      // economic gate on: re-run the applicable gate against the capped size so
      // a sub-profitable post-cap entry is never admitted on pre-cap economics.
      function checkDepthCappedEntryEconomics(): Effect.Effect<{ done: boolean } | null, never> {
        // oxlint-disable-next-line complexity -- depth-cap size + lane mode guard + economic gate.
        return Effect.gen(function* () {
          if (
            activeDepthCap === null ||
            !("cappedSizeUsd" in activeDepthCap) ||
            !(activeDepthCap.cappedSizeUsd < activeDepthCap.preCapSizeUsd)
          ) {
            return null;
          }
          if (decision.action !== "ENTER") return null;
          const sizeUsd = decision.positionSizeUsd;
          if (sizeUsd === undefined || !(sizeUsd > 0)) return null;
          const mode = decision.positionMode;
          if (mode !== undefined && mode !== "launch" && mode !== "normal-bidask") return null;
          const verdict =
            mode === "launch"
              ? yield* evaluateLaunchEntryNetGate(rt, frame, sizeUsd)
              : yield* evaluateExpectedProfitGate(
                  rt,
                  frame,
                  sizeUsd,
                  undefined,
                  decision.entrySingleSidedSide !== undefined,
                  decision.entryBelowSpotBidAsk,
                );
          if (!verdict.blocked) return null;
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Entry skipped for ${frame.poolAddress}: ${verdict.reason}`,
              poolAddress: frame.poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* finalizeAppliedProposalOrBlock(
            rt.db,
            unconsumedBlockedProposalSet(rt),
            appliedQueuedProposalId,
            false,
            decision.action,
          );
          frame.finalDecisions.push(decision);
          return { done: true };
        });
      }

      const economicGate = yield* checkDepthCappedEntryEconomics();
      if (economicGate) return economicGate;

      const paperGate = yield* checkPaperValidationEnter();
      function checkPaperCashReserve(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (
            !rt.config.paperTrading ||
            decision.action !== "ENTER" ||
            decision.positionSizeUsd === undefined
          ) {
            return null;
          }
          const availableCashUsd = Math.max(rt.paperCashUsd, 0);
          if (decision.positionSizeUsd <= availableCashUsd) return null;
          const reason = `[paper-cash] entry $${decision.positionSizeUsd.toFixed(2)} exceeds available paper cash $${availableCashUsd.toFixed(2)} — skipped`;
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: decision.confidence,
              reasoning: reason,
              metrics: frame.metrics,
              riskResult: { approved: false, reason },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Entry skipped for ${frame.poolAddress}: ${reason}`,
              poolAddress: frame.poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* finalizeAppliedProposalOrBlock(
            rt.db,
            unconsumedBlockedProposalSet(rt),
            appliedQueuedProposalId,
            false,
            decision.action,
          );
          frame.finalDecisions.push(decision);
          return { done: true };
        });
      }

      const paperCashGate = yield* checkPaperCashReserve();
      if (paperCashGate) return paperCashGate;

      if (paperGate) return paperGate;

      function logEnterTelemetry(): void {
        if (decision.action === "ENTER" && rt.config.entryStrategyType === "auto") {
          logger.info(
            `[strategy-shape] auto resolved ${frame.entryStrategySpec} for ${frame.poolAddress}`,
            {
              volatilityStddev: frame.volatilityStddev,
              netDriftBins: frame.netDriftBins,
            },
          );
        }
        if (decision.action === "ENTER" && rt.config.volatilityAdaptiveRanges) {
          logger.info(`[adaptive-range] ${frame.poolAddress} halfWidth=${frame.rangeHalfWidth}`, {
            volatilityStddev: frame.volatilityStddev,
            binStep: frame.pool.binStep,
            configuredBaseHalfWidth: rt.config.entryRangeHalfWidthBins,
          });
        }
      }

      logEnterTelemetry();

      // Issue #170: batch wallet-reserve gate. In SOL-funded (autonomous
      // canary/live) mode the entry spends native SOL for its legs, and
      // without a batch-level budget the first 1-2 swaps of a qualifying
      // batch drain the wallet and every later entry fails
      // INSUFFICIENT_BALANCE_AFTER_SWAP — arming the execution_failures
      // safety pause and pausing the whole agent. Gate each live ENTER
      // against the per-cycle SOL budget (free SOL = wallet SOL minus gas
      // reserve, refreshed after every live mutation): entries that do not
      // fit are SKIPPED as capacity-limited (audited, never counted as
      // execution failures), and the pool re-qualifies next cycle. Pools
      // are scanned in fee-APR-ranked order in market-scan mode, so the
      // budget funds the highest-APR qualifiers first.
      function checkEnterSolReserve(): Effect.Effect<
        { done: boolean; reservedSolLamports?: bigint } | null,
        never
      > {
        return Effect.gen(function* () {
          if (rt.config.paperTrading || !rt.solFundedEntryMode || decision.action !== "ENTER") {
            return null;
          }
          const entrySizeUsd = decision.positionSizeUsd;
          if (entrySizeUsd === undefined) return null;
          const estimateInput = {
            positionSizeUsd: entrySizeUsd,
            solPriceUsd: rt.entrySolPriceUsd,
            poolHasSolLeg: hasNativeSolLeg(frame.pool),
            solFunded: true,
            minEntryLamports: rt.solMinEntryLamports,
            wrapBufferLamports: rt.solWrapBufferLamports,
          };
          const neededLamports = yield* failOpenPromise(
            "cycle.sol-reserve-blood",
            () => estimateEntrySolLamportsKernel(estimateInput, { pool: frame.poolAddress }),
            () => WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
          );
          if (rt.entrySolBudgetKnown && neededLamports <= rt.entrySolBudgetLamports) {
            // Budget is reserved by the execution tail AFTER the
            // exit-impact gate passes — a skipped entry must not consume
            // the rest of the cycle's SOL budget.
            return { done: false, reservedSolLamports: neededLamports };
          }
          const budgetHuman = rt.entrySolBudgetKnown
            ? (Number(rt.entrySolBudgetLamports) / 1e9).toFixed(4)
            : "unknown";
          // Capacity-limited, not a failure: shrink the entry to the free
          // SOL instead of skipping a qualifying pool (never below the $10
          // floor). Downstream risk/allocation caps re-run on the smaller
          // size, and the exact estimate is re-checked inside the fit.
          const resized = rt.entrySolBudgetKnown
            ? yield* resizeEnterToFreeSol({
                desiredSizeUsd: entrySizeUsd,
                freeSolLamports: rt.entrySolBudgetLamports,
                solPriceUsd: rt.entrySolPriceUsd,
                poolHasSolLeg: hasNativeSolLeg(frame.pool),
                minSizeUsd: minEntrySizeUsdFor(rt, frame.portfolioValueUsd),
                minEntryLamports: rt.solMinEntryLamports,
                wrapBufferLamports: rt.solWrapBufferLamports,
              })
            : null;
          if (resized !== null) {
            decision.positionSizeUsd = resized.sizeUsd;
            logger.info("[wallet-reserve] entry resized to fit free SOL", {
              pool: frame.poolAddress,
              desiredSizeUsd: entrySizeUsd,
              resizedSizeUsd: resized.sizeUsd,
              freeSol: budgetHuman,
            });
            return { done: false, reservedSolLamports: resized.lamports };
          }
          const neededHuman = (Number(neededLamports) / 1e9).toFixed(4);
          const reason = `[wallet-reserve] free SOL ${budgetHuman} < needed ${neededHuman} — entry skipped (capacity-limited, not an error)`;
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: decision.confidence,
              reasoning: reason,
              metrics: frame.metrics,
              riskResult: { approved: false, reason },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Entry skipped for ${frame.poolAddress}: free SOL ${budgetHuman} < needed ${neededHuman} — wallet cannot fund the batch; skipped without retry backoff.`,
              poolAddress: frame.poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
          // An applied queued proposal follows the failed-execution
          // contract: retained (executed=false) for retry next cycle —
          // capacity may free up (EXIT, fee accrual, top-up).
          yield* finalizeAppliedProposalOrBlock(
            rt.db,
            unconsumedBlockedProposalSet(rt),
            appliedQueuedProposalId,
            false,
            decision.action,
          );
          frame.finalDecisions.push(decision);
          return { done: true };
        });
      }

      const solGate = yield* checkEnterSolReserve();
      if (solGate) return solGate;

      // ─── v0.8 opt-in ENTER quality gates ─────────────────────────────
      // All three are capacity-style skips (audited + warning memory, no
      // entry-failure backoff, applied proposals retained for retry), and
      // all are ENTER-only by contract: EXIT never consults them.
      function skipForQualityGate(
        reason: string,
        memoryContent: string,
      ): Effect.Effect<{ done: boolean }, never> {
        return Effect.gen(function* () {
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: decision.confidence,
              reasoning: reason,
              metrics: frame.metrics,
              riskResult: { approved: false, reason },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          yield* rt.memory
            .upsert({ category: "warning", content: memoryContent, poolAddress: frame.poolAddress })
            .pipe(Effect.catch(() => Effect.void));
          yield* finalizeAppliedProposalOrBlock(
            rt.db,
            unconsumedBlockedProposalSet(rt),
            appliedQueuedProposalId,
            false,
            decision.action,
          );
          frame.finalDecisions.push(decision);
          return { done: true };
        });
      }

      /** Geometry the dispatch will use (same resolvers; no drift). */
      function resolveGateEntryPlanForPool(): GateEntryPlanResult {
        const runnerPool = frame.isMarketRunner(frame.poolAddress);
        const researchRunnerEntry =
          solBidResearchActive(rt.config.solBidResearchEnabled, rt.config.paperTrading) &&
          decision.positionMode === "launch" &&
          (rt.launchScanPools.has(frame.poolAddress) || runnerPool);
        return resolveEntryGatePlan({
          decision,
          pool: frame.pool,
          rangeHalfWidth: frame.rangeHalfWidth,
          runnerEntry:
            isRunnerLaunchEntry(
              frame.bloodEntryKernels?.runnerProvenance?.[
                decision.positionMode === "launch" ? "launch" : "notLaunch"
              ],
            ) || researchRunnerEntry,
          config: rt.config,
          strategy: rt.strategy,
          bloodDecisions: frame.bloodEntryKernels,
        });
      }

      /**
       * Ranges the PAPER dispatcher would actually fund. With LADDER_ENABLED
       * an ENTER splits into a tight + wide leg of half size each, so a
       * single-range crowding verdict would describe a position that is
       * never opened. Mirrors `paperLadderPlan` (eligibility + capacity)
       * and returns null when no split applies.
       */
      function resolveGatePaperLadderSplit(
        sizeUsd: number,
        entryPlan: GateEntryPlan,
      ): PaperLadderSplit | null {
        if (rt.config.paperTrading !== true) return null;
        const poolPositions = positionsForPool(rt.trackedPositions, frame.poolAddress);
        const liveExited = poolPositions.some(
          (p) => p.paperExitedAt != null && p.positionPubKey != null,
        );
        return resolvePaperLadderSplit({
          eligible:
            rt.config.ladderEnabled === true &&
            !liveExited &&
            !entryPlan.explicitBounds &&
            solBidResearchActive(rt.config.solBidResearchEnabled, rt.config.paperTrading) !== true,
          positionSizeUsd: sizeUsd,
          capacityOk:
            rt.trackedPositions.size + 2 <= effectiveMaxOpenPositions(rt) &&
            poolPositions.length + 2 <=
              effectiveMaxPositionsPerPool(
                rt.config.maxPositionsPerPool,
                rt.config.ladderEnabled === true,
              ),
          // SCREEN the width dispatch actually funds: the runner sell ladder
          // and any other lane geometry replace the normal half-width, and
          // splitting the normal width screened bins the dispatch never
          // touches (a verdict on a position that is never opened).
          halfWidth: entryPlan.halfWidthBins,
          tightMult: rt.config.ladderTightMult,
          wideMult: rt.config.ladderWideMult,
          minLegUsd: capitalPolicyFor(rt, frame.portfolioValueUsd).minTicketUsd ?? undefined,
        });
      }

      /** One range the crowding gate must screen (single or ladder leg). */
      function crowdingLegsFor(
        entryPlan: GateEntryPlan,
        sizeUsd: number,
        ladderSplit: PaperLadderSplit | null,
      ): ReadonlyArray<CrowdingLeg> {
        return crowdingLegsForExecutionPlan({
          bounds: entryPlan.explicitBounds
            ? { lowerBinId: entryPlan.lowerBinId, upperBinId: entryPlan.upperBinId }
            : undefined,
          dipOffsetBins: entryPlan.dipOffsetBins,
          halfWidthBins: entryPlan.halfWidthBins,
          positionSizeUsd: sizeUsd,
          ladderSplit,
          strategy: rt.strategy,
          pool: frame.pool,
        });
      }

      function binCrowdingBlocker(
        legs: ReadonlyArray<CrowdingLeg>,
        valuedBins: ReadonlyArray<ValuedBinUsd> | null,
      ): ReturnType<typeof firstCrowdingBlocker> {
        return firstCrowdingBlocker({
          legs,
          valuedBins,
          config: rt.config,
          activeBinId: frame.pool.activeBinId,
          coverageLowerBinId: frame.cycleBinArray?.lowerBinId ?? null,
          coverageUpperBinId: frame.cycleBinArray?.upperBinId ?? null,
        });
      }

      /**
       * Infeasible explicit below-market band (paper SOL deep-bid research or
       * the hot-window single-sided SOL bid): capacity-style skip BEFORE any
       * range-screening gate, so no gate ever screens — and no dispatcher ever
       * funds — the normal range this entry would otherwise fall back to.
       * Unconditional (not tied to the crowding toggle): an entry whose band
       * cannot cover the requested depth within the width cap is never
       * approved, whatever else is enabled.
       */
      function checkSolBidBandEnter(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          const planResult = resolveGateEntryPlanForPool();
          if (planResult.ok) return null;
          const reason = `${planResult.reason} — ENTER skipped (requested below-market bid band is infeasible; refusing to fund the normal entry range)`;
          return yield* skipForQualityGate(
            reason,
            `Entry skipped for ${frame.poolAddress}: ${reason} — the approved bid band cannot be funded as specified.`,
          );
        });
      }

      function checkBinCrowdingEnter(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          if (rt.config.binCrowdingEnabled !== true) return null;
          const sizeUsd = decision.positionSizeUsd;
          if (sizeUsd === undefined || !(sizeUsd > 0)) return null;
          const planResult = resolveGateEntryPlanForPool();
          // Infeasible band: checkSolBidBandEnter already skipped this entry
          // above, so there is no funded range left to screen.
          if (!planResult.ok) return null;
          const entryPlan: GateEntryPlan = planResult.plan;
          const valuedBins = yield* resolveGateValuedBins();
          const ladderSplit = resolveGatePaperLadderSplit(sizeUsd, entryPlan);
          const blocker = binCrowdingBlocker(
            crowdingLegsFor(entryPlan, sizeUsd, ladderSplit),
            valuedBins,
          );
          if (blocker === null) return null;
          const legLabel = ladderSplit === null ? "" : ` ${blocker.label} leg`;
          const reason = `[bin-crowding]${legLabel} ${blocker.reason}`;
          return yield* skipForQualityGate(
            reason,
            `Entry skipped for ${frame.poolAddress}: ${reason} (${binCrowdingMetricsSummary(blocker.metrics)}) — incumbents already hold the bins this range would occupy.`,
          );
        });
      }

      function checkSiblingRouteEnter(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          if (frame.siblingGuard.vampWarning !== null) {
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: decision.confidence,
                reasoning: frame.siblingGuard.vampWarning,
                metrics: frame.metrics,
                riskResult: { approved: true, reason: frame.siblingGuard.vampWarning },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* rt.memory
              .upsert({
                category: "warning",
                content: frame.siblingGuard.vampWarning,
                poolAddress: frame.poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
          }
          if (!frame.siblingGuard.skipEnter) return null;
          return yield* skipForQualityGate(
            frame.siblingGuard.reason,
            `Entry skipped for ${frame.poolAddress}: ${frame.siblingGuard.reason} (a cheaper-fee sibling dominates the pair route)`,
          );
        });
      }

      function checkDynamicFeeRegimeEnter(): Effect.Effect<{ done: boolean } | null, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          if (!frame.dynamicFeeRegime.blockEnter) return null;
          const reason = `[dynamic-fee] ${frame.dynamicFeeRegime.enterBlockReason ?? frame.dynamicFeeRegime.reason}`;
          return yield* skipForQualityGate(
            reason,
            `Entry skipped for ${frame.poolAddress}: ${reason} — entry economics would ride a transient fee spike or a dead fee regime.`,
          );
        });
      }

      function resolveGateValuedBins(): Effect.Effect<ReadonlyArray<ValuedBinUsd> | null, never> {
        if (
          frame.cycleBinArray == null ||
          frame.cycleBinArray.reservesKnown === false ||
          frame.cycleBinArray.bins.length === 0
        ) {
          return Effect.succeed(null);
        }
        const priceX = positivePriceOrNull(frame.pool.tokenXPriceUsd);
        const priceY = poolQuotePriceUsd(frame.pool);
        if (priceX == null || priceY == null) return Effect.succeed(null);
        return Effect.gen(function* () {
          const decX = yield* rt.adapter
            .getTokenDecimals(frame.pool.tokenX)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const decY = yield* rt.adapter
            .getTokenDecimals(frame.pool.tokenY)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          return valueBinsUsd({
            bins: frame.cycleBinArray.bins,
            tokenXPriceUsd: priceX,
            tokenYPriceUsd: priceY,
            tokenXDecimals: decX,
            tokenYDecimals: decY,
          });
        });
      }

      const solBidBandGate = yield* checkSolBidBandEnter();
      if (solBidBandGate) return solBidBandGate;
      const siblingGate = yield* checkSiblingRouteEnter();
      if (siblingGate) return siblingGate;
      const dynamicFeeGate = yield* checkDynamicFeeRegimeEnter();
      if (dynamicFeeGate) return dynamicFeeGate;
      const crowdingGate = yield* checkBinCrowdingEnter();
      if (crowdingGate) return crowdingGate;
      return { done: false };
    });
  }
  return {
    resolveQueuedProposal,
    applyDecisionProposal,
    checkSupervisedHold,
    applyCopySignalBoostStep,
    evaluateDecisionRisk,
    prepareEnterExecution,
  };
}
