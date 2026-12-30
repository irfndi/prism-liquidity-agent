/**
 * Supervised-proposal overlay, hold adjudication and copy-signal boost helpers
 * split out of live-decision-risk.ts.
 */

import * as Effect from "effect/Effect";

import { applyCopySignalBoost, applyCopySignalV2ToDecision } from "../copy-trading-signals.js";
import { proposalConsumedState } from "../execution-helpers.js";
import { feesMeasuredOf } from "../fee-known-replay.js";
import { evaluateAgentProposal, evaluateAgentRebalanceCapitalGates } from "../risk-service.js";
import { AgentDecision, AgentProposal } from "../types.js";
import { logger } from "./cycle-support.js";
import { rebalanceIntervalMsForPosition } from "./derived-money-audit.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import {
  buildProposalToEvaluate,
  commitProposalDecision,
  driftHardFloorReason,
  feeIlHardFloorReason,
  launchDriftHardFloorReason,
  positionRangeChangedOrOpenedAt,
  rebalanceDailyFeesUsd,
  resolvePositionSharePct,
  resolveRebalanceGatePosition,
} from "./program-policy.js";
import {
  decisionChangesExecutableBehavior,
  retryBlockedProposalConsumption,
  unconsumedBlockedProposalSet,
} from "./proposal-dispatch.js";
import {
  driftGateRejectedKernel,
  prepareProposalWalletReserveKernel,
  shouldHoldForSupervisedApprovalKernel,
} from "../blood-policy-kernels.js";
import { estimateRecoveryProbability } from "../strategy-service.js";
import { failOpenPromise } from "../promise-seam.js";
import { DEFAULT_MAX_NEGATIVE_DRIFT_BINS } from "../strategy-service.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

type DecisionProposalHelpers = Pick<
  LivePoolFrame,
  | "resolveQueuedProposal"
  | "applyDecisionProposal"
  | "checkSupervisedHold"
  | "applyCopySignalBoostStep"
>;

export function createDecisionProposalHelpers(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): DecisionProposalHelpers {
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
  return {
    resolveQueuedProposal,
    applyDecisionProposal,
    checkSupervisedHold,
    applyCopySignalBoostStep,
  };
}
