/**
 * Proposal overlay, supervised hold, risk evaluation and ENTER execution
 * preparation for the per-decision tail extracted from program.ts.
 */

import { feesMeasuredOf } from "../fee-known-replay.js";
import { safetyPauseBlockReason } from "../autonomous-runtime.js";
import { PositionRecord } from "../db-service.js";
import { evaluateCapitalPolicyGate, openExposureUsd } from "../capital-policy.js";
import { resolveEntrySizeActiveBinDepthFraction } from "../entry-sizing.js";
import { activeDepthCapUsdKernel } from "../blood-policy-gates.js";
import { hasNativeSolLeg } from "../entry-sol-budget.js";
import {} from "../fee-capture.js";
import { deriveActiveBandDepthFloorUsd } from "../config/derived-policy.js";
import {} from "../paper-ledger.js";
import { evaluatePaperValidation } from "../risk-service.js";
import {} from "../sol-bid-research.js";
import { effectiveMarketMinFeeApr } from "../market-gate.js";
import {
  applyMarketStageSizeMult,
  resolveMarketStagePosture,
  type MarketStagePolicyDecision,
  type MarketStagePostureDecision,
} from "../market-stage-policy.js";
import { resolveMarketStageEntryPolicyKernel } from "../blood-market-stage-kernels.js";
import {} from "../strategy-service.js";
import { resolveStoredVersionPolicy } from "../version-policy.js";
import { AgentDecision } from "../types.js";
import { resolveRangeBandDepthUsd } from "./active-band-depth.js";
import { logger } from "./cycle-support.js";
import {} from "./derived-money-audit.js";
import { evaluateExpectedProfitGate, evaluateLaunchEntryNetGate } from "./entry-economic-gates.js";
import { belowEnterMinTicketEffect } from "./entry-min-ticket.js";
import { targetPositionId } from "./live-exit-settlement.js";
import { resolveRebalanceCountCapVerdict } from "./rebalance-count-cap-gate.js";
import { REBALANCE_COUNT_CAP_TAG } from "../rebalance-count-cap.js";
import { createDecisionProposalHelpers } from "./live-decision-proposal.js";
import { resolveEnterGatePlan, runEnterQualityGates } from "./live-enter-quality-gates.js";
import { rwaMarketHoursEnterBlockReason } from "./rwa-market-hours-gate.js";
import { capEntrySizeToPercentageCeiling, minTicketCapDetail } from "./program-policy.js";
import {
  finalizeAppliedProposalOrBlock,
  recordAppliedProposalRiskDenial,
  unconsumedBlockedProposalSet,
} from "./proposal-dispatch.js";
import { resizeEnterToFreeSol } from "./sol-budget.js";
import {
  estimateEntrySolLamportsKernel,
  resolveRiskWalletReserveKernel,
  versionPolicyBlocksActionKernel,
  WALLET_RESERVE_FAIL_CLOSED_DECISIONS,
  WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
} from "../blood-policy-kernels.js";
import { opsRiskGuardsKernel } from "../blood-ops-market-guards-kernels.js";
import { checkPerTokenPositionCap } from "../per-token-position-cap.js";
import type { RiskOpsGuardOverrides } from "../contracts/strategy-and-risk.js";
import { failOpenPromise } from "../promise-seam.js";
import {} from "../strategy-service.js";
import * as Effect from "effect/Effect";
import type {} from "../fee-capture.js";
import type {} from "../paper-ledger.js";
import type { RiskContext, RiskResult } from "../services.js";
import { resolveStopLossOverride } from "./capital-exit-kernels.js";
import { evaluateCapitalExitKernel } from "../blood-exit-ta-guard-kernels.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import {
  capitalPolicyFor,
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
  const proposalHelpers = createDecisionProposalHelpers(rt, frame);
  // Supervised proposal resolve: latest approved DB-queue proposal for
  // this pool (autonomous mode never consults proposals).
  // proposal/overlay helpers live in live-decision-proposal.ts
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
        // [max-rebalances] lifetime rebalance cap (default 0 = off): the count
        // is the position's recorded REBALANCE rows, and the integer kernel
        // (Blood shadow/fallback, TS authoritative) decides the verdict. Only
        // a REBALANCE can be blocked; EXIT is never gated.
        rebalanceCapVerdict: yield* resolveRebalanceCountCapVerdict(rt, decision, pos),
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
        // [max-rebalances] is a lifetime structural rejection: surface it in
        // the audit reasoning itself so the skip reason is greppable, not only
        // inside the serialized riskResult.
        if (riskResult.reason.startsWith(REBALANCE_COUNT_CAP_TAG)) {
          decision.reasoning = `${riskResult.reason} — ${decision.reasoning}`;
        }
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
      // The paper-first `MARKET_STAGE_POSTURE_ENABLED` A/B maps the same
      // verdicts onto an explicit regime posture (growth = full + win-churn
      // eligible) and takes precedence when enabled.
      function currentMarketStagePosture(): MarketStagePostureDecision | null {
        if (rt.config.marketStagePostureEnabled !== true) return null;
        return resolveMarketStagePosture({
          enabled: true,
          stage: rt.marketStageResult.stage,
          thinFeeFloorMult: rt.config.marketStageThinFeeFloorMult,
          thinSizeMult: rt.config.marketStageThinSizeMult,
        });
      }
      function marketStageFlagLabel(): string {
        return rt.config.marketStagePostureEnabled === true
          ? "MARKET_STAGE_POSTURE_ENABLED=true"
          : "MARKET_STAGE_POLICY_ENABLED=true";
      }
      function currentMarketStagePolicy(): Promise<MarketStagePolicyDecision> {
        const posture = currentMarketStagePosture();
        if (posture !== null) {
          return Promise.resolve({
            action: posture.blockEnter
              ? "block"
              : posture.posture === "tighten"
                ? "throttle"
                : "none",
            blockEnter: posture.blockEnter,
            feeFloorMult: posture.feeFloorMult,
            sizeMult: posture.sizeMult,
          });
        }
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
          const posture = currentMarketStagePosture();
          const postureTag =
            posture === null ? "" : ` posture=${posture.posture} (${posture.detail})`;
          const reason = `[market-stage] stage=${rt.marketStageResult.stage} ${marketStageFlagLabel()}${postureTag} — new ENTERs blocked (entry-only; EXIT/REBALANCE unaffected)`;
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
          const reason = `[market-stage-throttle] stage=${rt.marketStageResult.stage} ${marketStageFlagLabel()} fee-floor=${floor.toFixed(1)}% (base ${baseFloor.toFixed(1)}% × ${policy.feeFloorMult}) > measured fee APR ${frame.poolFeeAprPct.toFixed(1)}% — ENTER skipped (entry-only; EXIT/REBALANCE unaffected)`;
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
        // oxlint-disable-next-line complexity -- active-band floor + depth-cap skip branches.
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return null;
          const sizeUsd = decision.positionSizeUsd;
          if (sizeUsd === undefined || !(sizeUsd > 0)) return null;
          const fraction = resolveEntrySizeActiveBinDepthFraction(
            rt.config.entrySizeActiveBinDepthFraction,
          );
          if (!(fraction > 0)) return null;
          const planResult = resolveEnterGatePlan({ rt, frame, decision });
          if (!planResult.ok) return null;
          const depthUsd = yield* resolveRangeBandDepthUsd(
            rt,
            frame,
            planResult.plan.lowerBinId,
            planResult.plan.upperBinId,
          );
          if (depthUsd === null) return null;
          // T1-15 dynamic active-band depth floor: the minimum measured depth
          // the derived ticket needs at the configured share fraction. Scales
          // with the ticket size (equity $100 → $300 → $1,000+); Tier 0 only,
          // and an unmeasured depth already returned above (fail-open).
          if (rt.config.tier0Active === true) {
            const requiredDepth = deriveActiveBandDepthFloorUsd({
              ticketSizeUsd: sizeUsd,
              depthShareFraction: fraction,
            });
            if (requiredDepth.binding === "derived" && depthUsd < requiredDepth.value) {
              const reason = `[active-depth-floor] measured active-band depth $${depthUsd.toFixed(2)} below the derived floor $${requiredDepth.value.toFixed(2)} for a $${sizeUsd.toFixed(2)} ticket (${requiredDepth.rule}: ${requiredDepth.detail}) — ENTER skipped (capacity-style; ticket not raised)`;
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
          }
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
            const reason = `[market-stage-throttle] stage=${rt.marketStageResult.stage} ${marketStageFlagLabel()} size×${policy.sizeMult} ($${currentSize.toFixed(2)} -> $${reduced.toFixed(2)}) below minimum ticket $${minEntrySizeUsd.toFixed(2)} — ENTER skipped (size not raised; entry-only)`;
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

      // Regime posture is stamped on every ENTER audit row when the paper A/B
      // is on (disabled posture never touches the reasoning string).
      const postureForEnter = currentMarketStagePosture();
      if (postureForEnter !== null && decision.action === "ENTER") {
        decision.reasoning += ` [market-stage-posture] ${postureForEnter.detail} size=$${(decision.positionSizeUsd ?? 0).toFixed(2)}`;
      }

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

      const tailGate = yield* runEnterQualityGates({
        rt,
        frame,
        decision,
        appliedQueuedProposalId,
      });
      return tailGate?.done === true ? { done: true } : { done: false };
    });
  }
  return {
    ...proposalHelpers,
    evaluateDecisionRisk,
    prepareEnterExecution,
  };
}
