/**
 * Per-decision execution tail, post-execution wallet/audit/bookkeeping and
 * pre-risk orchestration extracted from program.ts.
 */

import { setBoundedMap } from "../bounded-collections.js";
import { transitionCandidate } from "../candidate-policy.js";
import { SOL_MINT } from "../constants.js";
import { PositionRecord } from "../db-service.js";
import {
  isEntryFundingConditionError,
  isSwapQuoteFailureError,
  nextEntryFailureBackoff,
} from "../entry-backoff.js";
import { freeEntrySolLamports, hasNativeSolLeg } from "../entry-sol-budget.js";
import { tokenFailureBlockMints } from "../execution-helpers.js";
import {
  probeExitImpactLadder,
  probeExitImpactQuote,
  resolveExitImpactLadderProbe,
  resolveExitImpactProbe,
  takeExitImpactLadderShadowBudget,
  type ExitImpactLadderQuote,
} from "../exit-impact.js";
import { NEW_BIN_ARRAY_RENT_TAG } from "../entry-bin-array-rent.js";
import { deriveExitImpactMaxPct } from "../config/derived-policy.js";
import {
  evaluateVolAccelLpTier,
  evaluateVolAccelLpTierTs,
  minVolumeAccelBps,
  projectVolAccelLpTierInput,
  volAccelLpTierEnterEffect,
} from "../vol-accel-lp-tier.js";
import { failOpenPromise } from "../promise-seam.js";
import { feesMeasuredOf } from "../fee-known-replay.js";
import { resolveExpectedProfitHoldingDays } from "./paper-economics.js";
import { hotWindowDayKey } from "../hot-window.js";
import { DecisionExecPool, resolveDecisionExecPool } from "../paper-ledger.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import { AgentDecision, EntrySingleSidedSide } from "../types.js";
import {
  MAX_CANDIDATE_CACHE_ENTRIES,
  MAX_ENTRY_BACKOFF_ENTRIES,
  logger,
  poolCooldownKernelFailures,
  poolCooldownWriteFailures,
} from "./cycle-support.js";
import {
  isRunnerLaunchEntry,
  resolveRunnerEntryGeometry,
  type RunnerEntryGeometry,
} from "./entry-geometry.js";
import { saveSignalSnapshotForDecision } from "./execution-context.js";
import { finalAuditPositionIds } from "./live-exit-settlement.js";
import { executeLive } from "./live-rebalance-dispatch.js";
import {
  evaluateExpectedProfitGate,
  evaluateLaunchEntryNetGate,
  evaluateNetEvEntryGate,
} from "./entry-economic-gates.js";
import { executePaper } from "./paper-execution.js";
import { resolveNonMajorLegMarketCapUsd } from "../thesis-break.js";
import { clearRebalanceRangeStatsCache } from "./pool-state-hydration.js";
import {
  isCapacityExecutionFailure,
  shouldPaperExitGoLive,
  shouldRefreshWalletAfter,
  walletRefreshFailureBlocksEntries,
} from "./program-policy.js";
import {
  finalizeAppliedProposalOrBlock,
  findEligibleAutonomousCandidateId,
  unconsumedBlockedProposalSet,
} from "./proposal-dispatch.js";
import * as Effect from "effect/Effect";
import type { RiskResult } from "../services.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { capitalPolicyFor, effectiveMaxOpenPositions } from "./runtime-capital.js";
import {
  applyEmptyReapBaselineOutcome,
  correctDailyBaselineForEmptyReap,
} from "./daily-baseline-stage.js";
import { applyExecutionOutcome, recordExecutionOutcomeState } from "./execution-outcome-stage.js";

interface ExitImpactExceededView {
  readonly impactPct: number | null;
  readonly quotedOutputUsd: number | null;
  readonly reason?: string | undefined;
}

/**
 * Entry-thesis market cap for an ENTER decision: the measured non-major-leg
 * cap from this cycle's Data API print, stamped ONCE on the new position by
 * the executor. EXITs never stamp (the record carries its original anchor).
 */
function resolveDecisionEntryMcapUsd(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  decision: AgentDecision,
): number | null {
  if (decision.action !== "ENTER") return null;
  return resolveNonMajorLegMarketCapUsd({
    tokenX: frame.pool.tokenX,
    tokenY: frame.pool.tokenY,
    stats: frame.datapiStats,
    stablecoinMints: rt.config.stablecoinMints ?? new Set<string>(),
  });
}

/**
 * Audit reasoning for a refused exit-impact probe. A measured impact names its
 * exact figure; an adapter that refused the measurement quote at its execution
 * cap confirms excessive impact but leaves the exact figure unmeasured.
 */
function exitImpactExceededReason(
  outcome: ExitImpactExceededView,
  probe: { readonly sellAmountUsd: number; readonly sellMint: string },
  maxPct: number,
): string {
  if (outcome.reason !== undefined) {
    return `[exit-impact] ${outcome.reason} — ENTER skipped`;
  }
  if (outcome.impactPct === null || outcome.quotedOutputUsd === null) {
    return `[exit-impact] Jupiter refused the exit-leg sell quote above the 100bps execution cap; impact unmeasured but confirmed excessive (EXIT_IMPACT_MAX_PCT ${(maxPct * 100).toFixed(1)}%, sell $${probe.sellAmountUsd.toFixed(2)} ${probe.sellMint.slice(0, 4)}…) — ENTER skipped (exit leg cannot be sold near spot)`;
  }
  return `[exit-impact] quoted exit impact ${(outcome.impactPct * 100).toFixed(1)}% exceeds EXIT_IMPACT_MAX_PCT ${(maxPct * 100).toFixed(1)}% (sell $${probe.sellAmountUsd.toFixed(2)} ${probe.sellMint.slice(0, 4)}… quoted $${outcome.quotedOutputUsd.toFixed(2)}) — ENTER skipped (exit leg cannot be sold near spot)`;
}

type DecisionExecutionHelpers = Pick<
  LivePoolFrame,
  | "commitReservedSolLamports"
  | "refundReservedSolLamportsOnSkip"
  | "executeDecisionTail"
  | "refreshPostExecutionWallet"
  | "recordPostExecutionAudit"
  | "updatePostExecutionBookkeeping"
  | "runDecisionPreRisk"
>;

export function createDecisionExecutionHelpers(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): DecisionExecutionHelpers {
  function commitReservedSolLamports(reserved: bigint | undefined): void {
    if (reserved !== undefined && reserved > 0n) rt.entrySolBudgetLamports -= reserved;
  }
  function refundReservedSolLamportsOnSkip(
    reserved: bigint | undefined,
    executionSkipped: boolean,
  ): void {
    if (executionSkipped && reserved !== undefined && reserved > 0n) {
      rt.entrySolBudgetLamports += reserved;
    }
  }
  // Decision execution: EXIT cooldown, signal snapshot, ENTER prep, dispatch.
  // done=true means the decision was fully handled; skip the rest.
  function notifyExitFailure(
    decision: AgentDecision,
    targetPool: DecisionExecPool,
    executed: boolean,
    executionSkipped: boolean,
    executionError: string | undefined,
    pos: PositionRecord | undefined,
  ): Effect.Effect<void, never> {
    if (
      decision.action !== "EXIT" ||
      executed ||
      executionSkipped ||
      executionError === undefined
    ) {
      return Effect.void;
    }
    return rt.alertSvc.sendAlert({
      type: "exit_failed",
      severity: "critical",
      message: `EXIT failed on ${targetPool.tokenXSymbol}/${targetPool.tokenYSymbol}: ${executionError}`,
      poolAddress: decision.poolAddress,
      ...(pos !== undefined ? { positionId: pos.positionId } : undefined),
      data: {
        reasoning: decision.reasoning,
        error: executionError,
        paperTrading: rt.config.paperTrading,
      },
    });
  }

  // EXIT cooldown: persist the post-exit re-entry cooldown ONLY after a
  // confirmed close and AFTER its audit row is written. Arming on the mere
  // decision let evaporated EXITs (no tracked position, nothing closed, no
  // tx) suppress legitimate re-entries for hours — live-forensiced 2026-08:
  // 27 ghost rotation EXITs armed churn-throttle cooldowns on an empty pool.
  // Failed exits re-arm on the retry cycle that actually closes. Recording
  // the audit row first keeps the decision visible while the Blood kernel
  // evaluates the arm.
  function armExitCooldownAfterClose(
    decision: AgentDecision,
    pos: PositionRecord | undefined,
  ): Effect.Effect<void, Error> {
    return Effect.gen(function* () {
      const pendingCooldown = yield* frame.resolveExitCooldown(decision, pos);
      if (pendingCooldown) {
        const persisted = yield* rt.db.setPoolCooldown(pendingCooldown).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!persisted) {
          poolCooldownWriteFailures.add(pendingCooldown.poolAddress);
          logger.warn(
            "[cooldown-gate] cooldown write FAILED — ENTER blocked fail-closed for this process until a cooldown arm persists",
            { pool: pendingCooldown.poolAddress },
          );
          return;
        }
        poolCooldownWriteFailures.delete(pendingCooldown.poolAddress);
        poolCooldownKernelFailures.delete(pendingCooldown.poolAddress);
      }
    });
  }

  function executeDecisionTail(
    decision: AgentDecision,
    pos: PositionRecord | undefined,
    appliedQueuedProposalId: string | undefined,
  ): Effect.Effect<
    {
      done: boolean;
      executed: boolean;
      executionError: string | undefined;
      executionSkipped: boolean;
      movedLiveFunds: boolean;
      pendingVerification: boolean;
      positionIds: readonly string[];
      ladderPairId?: string | undefined;
      targetPool: DecisionExecPool;
    },
    Error
  > {
    return Effect.gen(function* () {
      const signalTimestamp = Date.now();
      const targetPool = yield* resolveDecisionExecPool(
        rt.adapter,
        decision,
        pos,
        frame.pool,
        frame.poolAddress,
      );
      const targetPoolAddress = decision.poolAddress;
      const entryMcapUsd = resolveDecisionEntryMcapUsd(rt, frame, decision);
      const signalSnapshotId = yield* saveSignalSnapshotForDecision(rt.db, {
        action: decision.action,
        poolAddress: targetPoolAddress,
        timestamp: signalTimestamp,
        metrics: frame.metrics,
        tvlUsd: frame.pool.tvlUsd,
        volatilityStddev: frame.volatilityStddev,
        binStep: frame.pool.binStep,
        confidence: decision.confidence,
        positionMode: decision.positionMode ?? null,
      });

      // Execute
      let executed = false;
      let executionError: string | undefined = undefined;
      let executionSkipped = false;
      let pendingVerification = false;
      let positionIds: readonly string[] = [];
      let ladderPairId: string | undefined = undefined;
      // MEASURED exit shortfall from the exit-impact quote, scaled to
      // TICKET-level cost fraction (the two-sided probe sells half the
      // ticket). Null until a probe measures it — feeds the opt-in Net-EV
      // scorer's round-trip cost.
      let measuredExitTicketCostPct: number | null = null;

      // F6: paper-trading validation gate — only blocks ENTER, runs only in live mode
      const enterPrep = yield* frame.prepareEnterExecution(decision, appliedQueuedProposalId);
      if (enterPrep.done)
        return {
          done: true,
          executed: false,
          executionError: undefined,
          executionSkipped: false,
          movedLiveFunds: false,
          pendingVerification: false,
          positionIds: [],
          targetPool,
        };

      const paperExitShouldGoLive = shouldPaperExitGoLive({
        paperTrading: rt.config.paperTrading,
        action: decision.action,
        positionPubKey: pos?.positionPubKey,
        paperModeExitLive: rt.config.paperModeExitLive,
      });

      // True when this decision ran through the live executor and therefore
      // may have moved funds wallet<->position; only then do we re-read the
      // wallet so later pools in the same cycle don't double-count capital.
      let movedLiveFunds = false;
      const dispatchDerived = resolveDispatchDerived();
      const autonomousCandidateId = dispatchDerived.autonomousCandidateId;
      const entryDipOffsetBins = dispatchDerived.entryDipOffsetBins;
      const entrySingleSidedSide = dispatchDerived.entrySingleSidedSide;
      const effectiveEntryHalfWidth = dispatchDerived.effectiveEntryHalfWidth;
      const entryRangeBounds = dispatchDerived.entryRangeBounds;
      const launchRunner = dispatchDerived.launchRunner;

      // Hybrid live EXIT for a paper-tracked position.
      function runPaperExitLive(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          logger.warn(
            `[PAPER] PAPER_MODE_EXIT_LIVE is enabled — executing live EXIT for ${targetPoolAddress}`,
          );
          const liveResult = yield* executeLive(
            {
              adapter: rt.adapter,
              strategy: rt.strategy,
              db: rt.db,
              revenueConfigSvc: rt.revenueConfigSvc,
              trackedPositions: rt.trackedPositions,
              entryPrep: frame.entryPrep,
              solPriceUsd: rt.liveCycleSolPriceUsd ?? 0,
              entryStrategySpec: decision.entryStrategySpec ?? frame.entryStrategySpec,
              entryRangeHalfWidth: effectiveEntryHalfWidth,
              entryRangeBounds,
              entryDipOffsetBins,
              entrySingleSidedSide,
              launchRunner,
              entryMcapUsd,
              reconcileRequestedPools: rt.reconcileRequestedPools,
              memory: rt.memory,
              unpricedExitWarnedPools: rt.unpricedExitWarnedPools,
              onEmptyReap: ({ markUsd, positionTimestampMs, positionId }) =>
                correctDailyBaselineForEmptyReap(rt, {
                  markUsd,
                  positionTimestampMs,
                  positionId,
                }).pipe(
                  Effect.tap((outcome) =>
                    Effect.sync(() => applyEmptyReapBaselineOutcome(rt, outcome)),
                  ),
                  Effect.asVoid,
                ),
              ...rt.runnerDispatchDeps(decision.poolAddress),
              ...rt.harvestDispatchDeps(),
              ...rt.liveCostDispatchDeps(),
              ...rt.rugDispatchDeps(),
              ...(autonomousCandidateId !== undefined
                ? { candidateId: autonomousCandidateId }
                : undefined),
              ...(rt.autonomousExecution ? { autonomous: rt.autonomousExecution } : undefined),
            },
            decision,
            targetPool,
            signalTimestamp,
            signalSnapshotId ?? undefined,
          );
          executed = liveResult.executed;
          executionError = liveResult.error;
          executionSkipped = liveResult.skipped === true;
          positionIds = liveResult.positionIds ?? [];
          movedLiveFunds = liveResult.fundsMoved ?? !executionSkipped;
        });
      }

      // Paper executor (no chain interaction).
      function runPaperExecution(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          logger.info("[PAPER] Would execute", {
            action: decision.action,
            pool: targetPoolAddress,
          });
          const paperResult = yield* executePaper(
            {
              ...rt.paperCostDispatchDeps(),
              db: rt.db,
              trackedPositions: rt.trackedPositions,
              strategy: rt.strategy,
              entryStrategySpec: decision.entryStrategySpec ?? frame.entryStrategySpec,
              entryRangeHalfWidth: effectiveEntryHalfWidth,
              entryRangeBounds,
              entryDipOffsetBins,
              entrySingleSidedSide,
              launchRunner,
              entryMcapUsd,
              ladderEnabled: rt.config.ladderEnabled ?? false,
              ladderTightMult: rt.config.ladderTightMult ?? 0.6,
              ladderWideMult: rt.config.ladderWideMult ?? 1.6,
              paperLadderMinLegUsd:
                capitalPolicyFor(rt, frame.portfolioValueUsd).minTicketUsd ?? undefined,
              maxOpenPositions: effectiveMaxOpenPositions(rt),
              maxPositionsPerPool: rt.config.maxPositionsPerPool,
              poolStateFresh: frame.poolStateFresh,
              ...rt.runnerDispatchDeps(decision.poolAddress),
              ...rt.rugDispatchDeps(),
            },
            decision,
            targetPool,
            signalTimestamp,
            signalSnapshotId ?? undefined,
          );
          executed = paperResult.executed;
          executionError = paperResult.error;
          positionIds = paperResult.positionIds ?? [];
          ladderPairId = paperResult.ladderPairId;
        });
      }

      // Live executor (chain interaction).
      function runLiveExecution(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          const liveResult = yield* executeLive(
            {
              adapter: rt.adapter,
              strategy: rt.strategy,
              db: rt.db,
              revenueConfigSvc: rt.revenueConfigSvc,
              trackedPositions: rt.trackedPositions,
              entryPrep: frame.entryPrep,
              solPriceUsd: rt.liveCycleSolPriceUsd ?? 0,
              entryStrategySpec: decision.entryStrategySpec ?? frame.entryStrategySpec,
              entryRangeHalfWidth: effectiveEntryHalfWidth,
              entryRangeBounds,
              entryDipOffsetBins,
              entrySingleSidedSide,
              launchRunner,
              entryMcapUsd,
              reconcileRequestedPools: rt.reconcileRequestedPools,
              memory: rt.memory,
              unpricedExitWarnedPools: rt.unpricedExitWarnedPools,
              onEmptyReap: ({ markUsd, positionTimestampMs, positionId }) =>
                correctDailyBaselineForEmptyReap(rt, {
                  markUsd,
                  positionTimestampMs,
                  positionId,
                }).pipe(
                  Effect.tap((outcome) =>
                    Effect.sync(() => applyEmptyReapBaselineOutcome(rt, outcome)),
                  ),
                  Effect.asVoid,
                ),
              ...rt.runnerDispatchDeps(decision.poolAddress),
              ...rt.harvestDispatchDeps(),
              ...rt.liveCostDispatchDeps(),
              ...rt.rugDispatchDeps(),
              ...(autonomousCandidateId !== undefined
                ? { candidateId: autonomousCandidateId }
                : undefined),
              ...(rt.autonomousExecution ? { autonomous: rt.autonomousExecution } : undefined),
            },
            decision,
            targetPool,
            signalTimestamp,
            signalSnapshotId ?? undefined,
          );
          executed = liveResult.executed;
          executionError = liveResult.error;
          executionSkipped = liveResult.skipped === true;
          positionIds = liveResult.positionIds ?? [];
          movedLiveFunds = liveResult.fundsMoved ?? !executionSkipped;
          if (liveResult.pendingVerification === true) {
            pendingVerification = true;
            rt.liveEntriesBlockedRestOfCycle = true;
          }
        });
      }

      // Dispatch derived values: candidate id + runner-lane entry shape.
      function researchRunnerLaunchEligible(): boolean {
        return (
          solBidResearchActive(rt.config.solBidResearchEnabled, rt.config.paperTrading) &&
          decision.positionMode === "launch" &&
          (rt.launchScanPools.has(frame.poolAddress) || frame.isMarketRunner(frame.poolAddress))
        );
      }

      function resolveRunnerEntryDipOffset(): number {
        return decision.entryDipOffsetBins ?? 0;
      }
      function resolveRunnerEntrySingleSided(): EntrySingleSidedSide | undefined {
        const side = decision.entrySingleSidedSide;
        return side === "x" || side === "y" ? side : undefined;
      }
      // Dip fields for dispatch: runner geometry (Heart Attack dip band /
      // sell ladder / paper SOL deep-bid research band) wins; a non-runner
      // entry keeps the decision's own dip offset/side. An infeasible
      // approved band surfaces as `infeasibleReason` — the caller must skip,
      // never fund the fallback values.
      function resolveDispatchDipFields(
        geometry: RunnerEntryGeometry | null,
        infeasibleReason: string | null,
      ) {
        return {
          entryDipOffsetBins:
            geometry !== null ? geometry.dipOffsetBins : resolveRunnerEntryDipOffset(),
          entrySingleSidedSide:
            geometry !== null ? geometry.singleSidedSide : resolveRunnerEntrySingleSided(),
          effectiveEntryHalfWidth: geometry?.halfWidthBins ?? frame.rangeHalfWidth,
          // The applied runner sell ladder is an EXPLICIT above-market band:
          // dispatch and the crowding gate use these bounds, and the generic
          // paper ladder split is disabled for it (explicit bounds), so paper
          // execution funds the same single ask band it screens.
          entryRangeBounds: geometry?.bounds ?? undefined,
          infeasibleReason,
        };
      }

      // oxlint-disable-next-line complexity -- batched runner provenance lookup adds one fallback branch.
      function resolveDispatchDerived() {
        const autonomousCandidateId = rt.autonomousExecution
          ? findEligibleAutonomousCandidateId(rt.autonomousCandidates, frame.poolAddress)
          : undefined;
        // Runner mode (Heart Attack): LAUNCH-lane ENTERs anchor below the
        // active bin; paper SOL deep-bid research shares the lane with its
        // deep flat band, and the sell ladder replaces it above market.
        const runnerLaunchEntry =
          isRunnerLaunchEntry(
            frame.bloodEntryKernels?.runnerProvenance?.[
              decision.positionMode === "launch" ? "launch" : "notLaunch"
            ],
          ) || researchRunnerLaunchEligible();
        const runnerResult = resolveRunnerEntryGeometry(
          rt.config,
          frame.pool.binStep,
          frame.pool.activeBinId,
          runnerLaunchEntry,
          frame.bloodEntryKernels,
        );
        const runnerDerived = resolveDispatchDipFields(
          runnerResult?.ok === true ? runnerResult.geometry : null,
          runnerResult?.ok === false ? runnerResult.reason : null,
        );
        return { autonomousCandidateId, launchRunner: runnerLaunchEntry, ...runnerDerived };
      }

      // Infeasible SOL-bid research band: capacity-style skip (audited, no
      // execution failure/backoff), mirroring the exit-impact gate. Runs
      // before the exit-impact probe — there is no exit leg to probe for an
      // entry whose approved band cannot be funded at all.
      function checkSolBidBandGate(): Effect.Effect<{ done: boolean }, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return { done: false };
          const bandReason = dispatchDerived.infeasibleReason;
          if (bandReason === null) return { done: false };
          const reason = `${bandReason} — ENTER skipped (requested SOL-bid research band is infeasible; refusing to fund the normal entry range)`;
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

      // Volume acceleration + LP-wallet tiering (ENTER-only, default-off).
      // Runs on the FINALIZED ticket (post risk-cap/allocation/SOL resize),
      // before the exit-impact probe so the probe quotes the shrunk size.
      // Unknown 1h volume / LP-wallet count fails OPEN; the LP tier is
      // shrink-only (<= 10000 bps) so it never raises a ticket. EXIT and
      // REBALANCE never reach this tail branch.
      function checkVolAccelLpTierGate(): Effect.Effect<{ done: boolean }, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return { done: false };
          const minAccelBps = minVolumeAccelBps(rt.config.entryMinVolumeAccelRatio);
          if (minAccelBps === 0 && rt.config.entryLpWalletTieringEnabled !== true) {
            return { done: false };
          }
          const input = projectVolAccelLpTierInput(
            {
              minVolumeAccelRatio: rt.config.entryMinVolumeAccelRatio,
              lpWalletTieringEnabled: rt.config.entryLpWalletTieringEnabled,
            },
            {
              volume1hUsd: frame.datapiStats?.volume1hUsd,
              volume24hUsd: frame.datapiStats?.volume24hUsd ?? frame.pool.volume24hUsd,
              lpWalletCount: frame.datapiStats?.lpWalletCount,
            },
          );
          const fallback = evaluateVolAccelLpTierTs(input);
          const evaluation = yield* failOpenPromise(
            "cycle.vol-accel-lp-tier-blood",
            () => evaluateVolAccelLpTier(input),
            () => ({ verdict: fallback, source: "fallback" as const }),
          );
          const effect = volAccelLpTierEnterEffect({
            action: decision.action,
            verdict: evaluation.verdict,
            input,
            positionSizeUsd: decision.positionSizeUsd,
          });
          if (effect.kind === "skip") {
            const reason = effect.reason;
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
          if (effect.kind === "shrink") {
            const sizeUsd = decision.positionSizeUsd;
            decision.positionSizeUsd = effect.sizeUsd;
            decision.reasoning += ` ${effect.note}`;
            logger.info(effect.note, {
              pool: frame.poolAddress,
              sizeUsd,
              shrunkUsd: effect.sizeUsd,
              lpWalletCount: input.lpWalletCount,
            });
          }
          return { done: false };
        });
      }

      // Price a successful probe's measured exit shortfall into the lane's
      // economic gate. Returns true when the measured quote turned the entry
      // uneconomic (the caller treats that as a capacity-style skip).
      function checkMeasuredExitImpactEconomics(impactPct: number): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          const sizeUsd = decision.positionSizeUsd ?? 0;
          const economic =
            decision.positionMode === "launch"
              ? yield* evaluateLaunchEntryNetGate(rt, frame, sizeUsd, impactPct)
              : yield* evaluateExpectedProfitGate(
                  rt,
                  frame,
                  sizeUsd,
                  impactPct,
                  entrySingleSidedSide !== undefined,
                  decision.entryBelowSpotBidAsk,
                );
          if (!economic.blocked) return false;
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Entry skipped for ${frame.poolAddress}: ${economic.reason}`,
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
          return true;
        });
      }

      // AX-X exit-impact probe: hot-window/runner-launch ENTERs only,
      // sized final (post risk-cap, post SOL resize), pre-execution.
      // The worst-case exit leg is quote-sold via Jupiter (never
      // submitted); impact above EXIT_IMPACT_MAX_PCT skips the entry
      // capacity-style (audited, no failure/backoff). Unavailable
      // quotes fail OPEN with a warn + reasoning audit note.
      /**
       * T1-13: for Tier 0 profiles with unset `EXIT_IMPACT_MAX_PCT`, derive the
       * cap from the pool's measured expected remaining hold fee capture
       * (bounded floor/ceiling). Unmeasured pool fees keep the static fallback.
       */
      function exitImpactMaxPctDerivation() {
        const fallback = rt.config.exitImpactMaxPct ?? 0.05;
        if (
          rt.config.tier0Active !== true ||
          rt.config.exitImpactMaxPctExplicit === true ||
          !feesMeasuredOf(frame.metrics) ||
          !Number.isFinite(frame.poolFeeAprPct)
        ) {
          return deriveExitImpactMaxPct({
            expectedRemainingHoldFeeCapturePct: null,
            staticFallbackPct: fallback,
          });
        }
        const holdingDays = resolveExpectedProfitHoldingDays(rt.config);
        const expectedCapturePct = (Math.max(0, frame.poolFeeAprPct) / 100) * (holdingDays / 365);
        return deriveExitImpactMaxPct({
          expectedRemainingHoldFeeCapturePct: expectedCapturePct,
          staticFallbackPct: fallback,
        });
      }

      /**
       * F3: shadow exit-impact ladder (measurement only). Quotes fixed USD sell
       * sizes for every ENTER that reaches the execution tail, fire-and-forget,
       * so a measured capacity curve accumulates without touching the gate.
       * Budgeted to at most two probes per cycle, spaced at least 30s apart
       * across cycles, so it can never storm the quote provider; every failure
       * degrades to an unavailable observation.
       */
      function shadowExitImpactLadder(): Effect.Effect<void, never> {
        if (rt.config.exitImpactLadderShadowEnabled !== true) return Effect.void;
        if (decision.action !== "ENTER") return Effect.void;
        // Shadow autonomous mode executes nothing — keep the probe budget for
        // cycles that actually trade.
        if (rt.config.autonomousTokenMode === "shadow") return Effect.void;
        const budget = takeExitImpactLadderShadowBudget(
          {
            cycleId: rt.exitImpactLadderCycleId,
            runsThisCycle: rt.exitImpactLadderRunsThisCycle,
            lastRunAtMs: rt.exitImpactLadderLastRunAtMs,
          },
          { cycleId: frame.cycleId, nowMs: Date.now() },
        );
        if (!budget.allowed) return Effect.void;
        const probe = resolveExitImpactLadderProbe({
          tokenXMint: frame.pool.tokenX,
          tokenYMint: frame.pool.tokenY,
          tokenXPriceUsd: frame.pool.tokenXPriceUsd,
          tokenYPriceUsd: frame.pool.tokenYPriceUsd,
          majorMints: new Set([SOL_MINT, ...(rt.config.stablecoinMints ?? [])]),
        });
        if (probe === null) return Effect.void;
        rt.exitImpactLadderCycleId = budget.next.cycleId;
        rt.exitImpactLadderRunsThisCycle = budget.next.runsThisCycle;
        rt.exitImpactLadderLastRunAtMs = budget.next.lastRunAtMs;
        return Effect.forkChild(
          probeExitImpactLadder(
            {
              quoteSwap: rt.adapter.quoteSwap,
              getTokenDecimals: rt.adapter.getTokenDecimals,
              maxSwapSlippageBps: rt.config.maxSwapSlippageBps,
            },
            {
              poolAddress: frame.poolAddress,
              lane: decision.positionMode ?? null,
              probe,
            },
          ).pipe(
            Effect.tap((observation) =>
              Effect.sync(() => {
                logger.info("[exit-impact-shadow] ladder", {
                  pool: observation.poolAddress,
                  lane: observation.lane,
                  sellMint: observation.sellMint,
                  buyMint: observation.buyMint,
                  observedAt: observation.observedAt,
                  ladder: observation.quotes.map((quote: ExitImpactLadderQuote) => ({
                    sizeUsd: quote.sizeUsd,
                    status: quote.status,
                    impactBps: quote.impactBps,
                    quotedOutputUsd: quote.quotedOutputUsd,
                    reason: quote.reason ?? null,
                  })),
                });
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
        ).pipe(Effect.asVoid);
      }

      function checkExitImpactGate(): Effect.Effect<{ done: boolean }, never> {
        // oxlint-disable-next-line complexity -- probe gate chain (enablement, shadow, measurement, exceed branches).
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return { done: false };
          const netEvEnabled = rt.config.netEvEntryGateEnabled === true;
          if (rt.config.exitImpactEnabled === false && !netEvEnabled) return { done: false };
          if (rt.config.autonomousTokenMode === "shadow") return { done: false };
          const probe = resolveExitImpactProbe({
            lane: decision.positionMode,
            normalLaneEnabled: rt.config.exitImpactNormalLaneEnabled === true || netEvEnabled,
            probeBothMajor: netEvEnabled,
            positionSizeUsd: decision.positionSizeUsd,
            singleSided: entrySingleSidedSide !== undefined,
            solFundedQuoteDeposit: rt.solFundedEntryMode && hasNativeSolLeg(frame.pool),
            tokenXMint: frame.pool.tokenX,
            tokenYMint: frame.pool.tokenY,
            tokenXPriceUsd: frame.pool.tokenXPriceUsd,
            tokenYPriceUsd: frame.pool.tokenYPriceUsd,
            majorMints: new Set([SOL_MINT, ...(rt.config.stablecoinMints ?? [])]),
          });
          if (probe === null) return { done: false };
          const maxPctDerivation = exitImpactMaxPctDerivation();
          if (maxPctDerivation.binding === "derived") {
            decision.reasoning += ` [exit-impact cap ${maxPctDerivation.value} ${maxPctDerivation.rule} derived: ${maxPctDerivation.detail}]`;
          }
          const outcome = yield* probeExitImpactQuote(
            {
              quoteSwap: rt.adapter.quoteSwap,
              getTokenDecimals: rt.adapter.getTokenDecimals,
              maxSwapSlippageBps: rt.config.maxSwapSlippageBps,
            },
            probe,
            maxPctDerivation.value,
          );
          if (outcome.status === "unavailable") {
            logger.warn("[exit-impact] probe unavailable — proceeding fail-open", {
              pool: frame.poolAddress,
              lane: decision.positionMode,
              reason: outcome.reason,
            });
            decision.reasoning += ` [exit-impact unavailable: ${outcome.reason} — proceeded fail-open]`;
            return { done: false };
          }
          if (outcome.status === "within") {
            // The probe measured the real Jupiter exit shortfall for this
            // finalized ticket; reject when it turns expected net negative.
            // Scale the sell-leg impact to ticket-level cost: a two-sided
            // deposit sells half the ticket, so its 2% shortfall costs the
            // ticket 1%. A premium quote (negative impact) clamps to 0 —
            // a measured zero cost, never unknown.
            measuredExitTicketCostPct = ticketLevelExitCostPct(
              outcome.impactPct,
              probe.sellAmountUsd,
              decision.positionSizeUsd ?? 0,
            );
            return { done: yield* checkMeasuredExitImpactEconomics(outcome.impactPct) };
          }
          const reason = exitImpactExceededReason(outcome, probe, maxPctDerivation.value);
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

      function ticketLevelExitCostPct(
        impactPct: number,
        sellAmountUsd: number,
        ticketSizeUsd: number,
      ): number | null {
        if (!(ticketSizeUsd > 0)) return null;
        const scaled = Math.max(0, impactPct) * (sellAmountUsd / ticketSizeUsd);
        return Number.isFinite(scaled) ? scaled : null;
      }

      // Wave 5 unified Net-EV ENTER scorer gate (opt-in, default off): scores
      // expected fee capture − expected IL − measured round-trip cost in USD.
      // Capacity-style skip (audited, no execution failure/backoff), mirroring
      // the exit-impact gate. Fails CLOSED (`unknown-ev`) when measured fees,
      // volatility or costs are unavailable.
      function checkNetEvGate(): Effect.Effect<{ done: boolean }, never> {
        return Effect.gen(function* () {
          if (decision.action !== "ENTER") return { done: false };
          if (rt.config.netEvEntryGateEnabled !== true) return { done: false };
          if (rt.config.autonomousTokenMode === "shadow") return { done: false };
          const verdict = yield* evaluateNetEvEntryGate(
            rt,
            frame,
            decision.positionSizeUsd ?? 0,
            measuredExitTicketCostPct,
            effectiveEntryHalfWidth,
            entryRangeBounds ?? null,
          );
          if (!verdict.blocked) return { done: false };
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

      function dispatchDecisionExecution(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          if (paperExitShouldGoLive) {
            yield* runPaperExitLive();
          } else if (rt.config.paperTrading) {
            yield* runPaperExecution();
          } else if (rt.config.autonomousTokenMode === "shadow" && decision.action !== "HOLD") {
            executionSkipped = true;
          } else {
            yield* runLiveExecution();
          }
        });
      }

      const solBidBandGate = yield* checkSolBidBandGate();
      if (solBidBandGate.done)
        return {
          done: true,
          executed: false,
          executionError: undefined,
          executionSkipped: false,
          movedLiveFunds: false,
          pendingVerification: false,
          positionIds: [],
          targetPool,
        };

      const volAccelLpTierGate = yield* checkVolAccelLpTierGate();
      if (volAccelLpTierGate.done)
        return {
          done: true,
          executed: false,
          executionError: undefined,
          executionSkipped: false,
          movedLiveFunds: false,
          pendingVerification: false,
          positionIds: [],
          targetPool,
        };

      yield* shadowExitImpactLadder();
      const exitImpactGate = yield* checkExitImpactGate();
      if (exitImpactGate.done)
        return {
          done: true,
          executed: false,
          executionError: undefined,
          executionSkipped: false,
          movedLiveFunds: false,
          pendingVerification: false,
          positionIds: [],
          targetPool,
        };

      const netEvGate = yield* checkNetEvGate();
      if (netEvGate.done)
        return {
          done: true,
          executed: false,
          executionError: undefined,
          executionSkipped: false,
          movedLiveFunds: false,
          pendingVerification: false,
          positionIds: [],
          targetPool,
        };

      // The SOL estimate was only reserved during ENTER prep; commit it
      // now that every pre-dispatch skip (including the SOL-bid band and
      // exit-impact gates) passed.
      const reservedSolLamports = enterPrep.reservedSolLamports;
      commitReservedSolLamports(reservedSolLamports);
      yield* dispatchDecisionExecution();
      yield* notifyExitFailure(
        decision,
        targetPool,
        executed,
        executionSkipped,
        executionError,
        pos,
      );
      clearRebalanceRangeStatsCache(
        decision,
        pos,
        executed,
        executionError,
        rt.positionRangeStatsCache,
      );
      refundReservedSolLamportsOnSkip(reservedSolLamports, executionSkipped);
      return {
        done: false,
        executed,
        executionError,
        executionSkipped,
        movedLiveFunds,
        pendingVerification,
        positionIds,
        ladderPairId,
        targetPool,
      };
    });
  }
  // Post-execution wallet refresh (live mutations only).
  function refreshPostExecutionWallet(
    decision: AgentDecision,
    movedLiveFunds: boolean,
  ): Effect.Effect<void, Error> {
    return Effect.gen(function* () {
      // After any live ENTER/EXIT attempt, funds may have moved even when the
      // result is unknown. Re-read the wallet so later pools do not combine a
      // stale balance with updated or pending exposure. The adapter invalidates
      // its balance caches on every exit attempt. A REBALANCE with a top-up
      // spends fresh wallet capital (scale-in), so it must refresh too.
      // Paper cycles never refresh from chain — gated on !paperTrading so a
      // hybrid live EXIT (PAPER_MODE_EXIT_LIVE) cannot replace the paper
      // portfolio with real chain funds mid-cycle and size later paper pools
      // against an unrelated wallet balance.
      if (!rt.config.paperTrading && shouldRefreshWalletAfter(decision, movedLiveFunds)) {
        const refreshed = yield* rt.readCoherentLiveWalletValuation().pipe(
          Effect.map((value) => ({ ...value, measured: true as const })),
          Effect.catch(() => {
            // An ENTER/scale-in failure may have deployed capital while the
            // stale balance still counts it; block further entries so later
            // pools cannot double-count and breach the allocation cap. An
            // EXIT only returns cash, so an EXIT-origin failure leaves the
            // cycle-top balance conservative (never overstates capacity);
            // an unknown close is blocked separately by its pending marker.
            if (walletRefreshFailureBlocksEntries(decision)) {
              rt.liveEntriesBlockedRestOfCycle = true;
              logger.warn(
                "Wallet balance refresh failed after a live capital deployment — blocking further entries this cycle",
                { pool: frame.poolAddress },
              );
            } else {
              logger.warn("Wallet re-read after live execution failed; keeping cycle-top balance", {
                pool: frame.poolAddress,
              });
            }
            return Effect.succeed({
              walletBalanceUsd: rt.lastWalletBalanceUsd,
              solPriceUsd: null,
              measured: false as const,
            });
          }),
        );
        rt.applyRefreshedWalletValuation(refreshed);
      }

      // Issue #170: refresh the batch SOL budget from chain after ANY live
      // ENTER/EXIT attempt — executed entries consumed SOL (committed below),
      // a failed ENTER may still have landed a partial prep swap, and an
      // EXIT may have returned SOL. The adapter invalidates balance caches
      // after mutating txs, so this is one fresh read when funds moved and a
      // cache hit otherwise. A failed read fails closed: budget 0 blocks
      // further SOL-funded entries this cycle rather than over-committing.
      if (!rt.config.paperTrading && rt.solFundedEntryMode && movedLiveFunds) {
        rt.entrySolBudgetLamports = yield* rt.adapter.getNativeSolBalance().pipe(
          Effect.map((lamports) => freeEntrySolLamports(lamports, rt.solGasReserveLamports)),
          Effect.catch(() => Effect.succeed(0n)),
        );
        rt.entrySolBudgetKnown = true;
      }
    });
  }
  // Post-execution candidate + audit record.
  function recordPostExecutionAudit(
    decision: AgentDecision,
    executed: boolean,
    executionError: string | undefined,
    executionSkipped: boolean,
    targetPool: DecisionExecPool,
  ): Effect.Effect<void, Error> {
    return Effect.gen(function* () {
      function confirmEnteredCandidate(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          if (!(executed && decision.action === "ENTER" && rt.autonomousExecution)) return;
          const candidate = [...rt.autonomousCandidates.values()].find(
            (item) => item.poolAddress === frame.poolAddress && item.state === "eligible",
          );
          if (!candidate) return;
          const enteredCandidate = transitionCandidate(
            candidate,
            { kind: "entry_confirmed", occurredAt: Date.now() },
            {
              minHealthyScans: rt.config.candidateMinHealthyScans,
              minObservationMs: rt.config.candidateMinObservationMs,
            },
          );
          setBoundedMap(
            rt.autonomousCandidates,
            enteredCandidate.id,
            enteredCandidate,
            MAX_CANDIDATE_CACHE_ENTRIES,
          );
          yield* rt.db.saveTokenCandidate(enteredCandidate).pipe(Effect.catch(() => Effect.void));
        });
      }

      yield* confirmEnteredCandidate();
      // Token-level execution-failure breaker (Robinhood rule 12): arm
      // `token_block:<mint>` for non-major legs after a genuine live EXIT
      // failure. Base legs (SOL + allowlisted stablecoins) are never blocked:
      // one failed exit must not black out SOL/USDC across every market pool.
      function armTokenFailureBlock(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          if (decision.action !== "EXIT" || rt.config.paperTrading) return;
          const expiresAt = Date.now() + rt.config.tokenFailureBlockMs;
          const mints = tokenFailureBlockMints({
            tokenX: targetPool.tokenX,
            tokenY: targetPool.tokenY,
            stablecoinMints: rt.config.stablecoinMints,
          });
          for (const mint of mints) {
            yield* rt.db.setMetadata(`token_block:${mint}`, String(expiresAt)).pipe(
              Effect.catch((err) =>
                Effect.sync(() =>
                  logger.warn("Failed to record token execution-failure block", {
                    pool: decision.poolAddress,
                    mint,
                    error: String(err),
                  }),
                ),
              ),
            );
          }
        });
      }

      if (decision.action !== "HOLD" && !executionSkipped) {
        if (executed) {
          frame.cycle.poolsExecuted++;
          applyExecutionOutcome(rt, recordExecutionOutcomeState(rt, true));
          if (decision.action === "ENTER") rt.sessionEntriesExecuted++;
          else if (decision.action === "EXIT") rt.sessionExitsExecuted++;
        } else if (
          // Issue #170: in SOL-funded mode, an ENTER failing on a funding
          // condition (insufficient token balance after swap / insufficient
          // SOL / insufficient USDC) is a wallet-capacity outcome, not an
          // execution error — the batch wallet-reserve gate prevents the
          // over-commitment that used to cause it, and what remains is a
          // race or a small-wallet reality. It must NOT arm the
          // execution_failures safety pause (which paused the whole agent
          // for hours on a $54 wallet) and is not counted as a pool failure.
          // The entry-failure backoff still arms below, so the pool is not
          // retried for 30min-6h. Scoped to solFundedEntryMode: in plain
          // live (USDC-funded) mode the batch gate does not run, so funding
          // failures there keep their pause-breaker teeth.
          !isCapacityExecutionFailure(decision.action, rt.solFundedEntryMode, executionError)
        ) {
          frame.cycle.poolsFailed++;
          applyExecutionOutcome(rt, recordExecutionOutcomeState(rt, false));
          // Token-level execution-failure breaker (Robinhood rule 12): a
          // genuine live EXIT failure means the route OUT of this pool's
          // legs is broken — block new deployment into ANY pool holding
          // either leg for the configured window (see findBlockedToken on
          // the ENTER gates). Stores the block EXPIRY so the failure window
          // and the rug window can differ per key. Paper skips and
          // risk/capacity outcomes never reach this branch; only the same
          // classification that arms the execution_failures pause. A
          // metadata write failure fails open (warn) — never breaks a cycle.
          yield* armTokenFailureBlock();
        }
      }
    });
  }
  // Post-execution bookkeeping: EXIT settle, backoff, candidates.
  function updatePostExecutionBookkeeping(
    decision: AgentDecision,
    executed: boolean,
    executionError: string | undefined,
    pos: PositionRecord | undefined,
    appliedQueuedProposalId: string | undefined,
    riskResult: RiskResult,
    positionIds: readonly string[],
    targetPool: DecisionExecPool,
    pendingVerification: boolean,
  ): Effect.Effect<void, Error> {
    return Effect.gen(function* () {
      function coolExitCandidate(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          if (!(executed && decision.action === "EXIT")) return;
          const targetPoolAddress = decision.poolAddress;
          const candidate = [...rt.autonomousCandidates.values()].find(
            (item) => item.poolAddress === targetPoolAddress && item.state === "entered",
          );
          if (candidate) {
            const coolingCandidate = transitionCandidate(
              candidate,
              {
                kind: "cooldown_started",
                occurredAt: Date.now(),
                cooldownUntil: Date.now() + rt.config.oorCooldownMs,
              },
              {
                minHealthyScans: rt.config.candidateMinHealthyScans,
                minObservationMs: rt.config.candidateMinObservationMs,
              },
            );
            setBoundedMap(
              rt.autonomousCandidates,
              coolingCandidate.id,
              coolingCandidate,
              MAX_CANDIDATE_CACHE_ENTRIES,
            );
            yield* rt.db.saveTokenCandidate(coolingCandidate).pipe(Effect.catch(() => Effect.void));
          }
          // Follow-up 3655404926: record every executed EXIT (deterministic or
          // agent-adjusted) so the redeploy pass cannot re-enter this pool the
          // same cycle once the freed slot re-passes the position-count checks.
          frame.executedExitPools.add(targetPoolAddress);
          yield* rt.alertSvc.sendAlert({
            type: "exit_executed",
            severity: "critical",
            message: `EXIT executed on ${targetPool.tokenXSymbol}/${targetPool.tokenYSymbol}: ${decision.reasoning}`,
            poolAddress: targetPoolAddress,
            ...(pos !== undefined ? { positionId: pos.positionId } : undefined),
            data: { reasoning: decision.reasoning, paperTrading: rt.config.paperTrading },
          });
        });
      }

      yield* coolExitCandidate();
      function recordEntryFundingBackoff(error: string | undefined): void {
        const backoff = nextEntryFailureBackoff(rt.entryFailureBackoff.get(frame.poolAddress));
        setBoundedMap(
          rt.entryFailureBackoff,
          frame.poolAddress,
          backoff,
          MAX_ENTRY_BACKOFF_ENTRIES,
        );
        if (isSwapQuoteFailureError(error)) {
          for (const mint of tokenFailureBlockMints({
            tokenX: targetPool.tokenX,
            tokenY: targetPool.tokenY,
            stablecoinMints: rt.config.stablecoinMints,
          })) {
            setBoundedMap(
              rt.entryMintBackoff,
              mint,
              nextEntryFailureBackoff(rt.entryMintBackoff.get(mint)),
              MAX_ENTRY_BACKOFF_ENTRIES,
            );
          }
        }
        logger.warn("Entry suppressed after entry funding condition", {
          pool: frame.poolAddress,
          retryAfterMs: backoff.nextAttemptAt - Date.now(),
          failures: backoff.failures,
        });
      }
      function clearEntryBackoffAfterSuccess(): void {
        rt.entryFailureBackoff.delete(frame.poolAddress);
        for (const mint of tokenFailureBlockMints({
          tokenX: targetPool.tokenX,
          tokenY: targetPool.tokenY,
          stablecoinMints: rt.config.stablecoinMints,
        })) {
          rt.entryMintBackoff.delete(mint);
        }
      }
      function syncEntryPostExecution(): Effect.Effect<void, Error> {
        return Effect.gen(function* () {
          if (
            decision.action === "ENTER" &&
            (isEntryFundingConditionError(executionError) ||
              // A confirmed new-bin-array rent abort is a capacity-style skip,
              // but retrying the same range every cycle would still pay prep
              // swap costs before the same refusal — arm the bounded
              // entry-failure backoff so the pool waits for the array.
              decision.reasoning.includes(NEW_BIN_ARRAY_RENT_TAG))
          ) {
            recordEntryFundingBackoff(executionError);
            return;
          }
          if (!(decision.action === "ENTER" && executed)) return;
          clearEntryBackoffAfterSuccess();
          if (decision.positionMode === "hot-window") {
            const tripKey = `hot_trips:${hotWindowDayKey(Date.now())}`;
            const previousTrips = yield* rt.db
              .getMetadata(tripKey)
              .pipe(Effect.catch(() => Effect.succeed(null)));
            yield* rt.db
              .setMetadata(tripKey, String((Number(previousTrips) || 0) + 1))
              .pipe(Effect.catch(() => Effect.void));
          }
        });
      }

      yield* syncEntryPostExecution();

      // Risk-rejected paths reject/drop the proposal before this point.
      // Paper-validation-blocked and definite failed executions retain for
      // retry; a SUBMITTED-but-unresolved ENTER is consumed (never retried)
      // because it may already exist on-chain.
      yield* finalizeAppliedProposalOrBlock(
        rt.db,
        unconsumedBlockedProposalSet(rt),
        appliedQueuedProposalId,
        executed,
        decision.action,
        pendingVerification,
      );

      // Audit after execution. Ladder ENTERs emit one row per created position.
      for (const positionId of finalAuditPositionIds(decision, pos, positionIds)) {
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
            executed,
            error: executionError,
            paperTrading: rt.config.paperTrading,
            positionId,
          })
          .pipe(Effect.catch(() => Effect.void));
      }

      if (decision.action === "EXIT" && executed && executionError === undefined) {
        yield* armExitCooldownAfterClose(decision, pos);
      }

      // Threshold evolution: increment counter on EXIT, try evolve at interval
      if (decision.action === "EXIT" && executed) {
        yield* rt.incrementEvolutionCount.pipe(Effect.catch(() => Effect.void));
        yield* rt.tryEvolveThresholds.pipe(Effect.catch(() => Effect.void));
      }
    });
  }
  // Decision pre-risk: supervised proposal apply + copy-signal boost.
  function runDecisionPreRisk(
    decision: AgentDecision,
    _pos: PositionRecord | undefined,
    _hasOpenPosition: boolean,
  ): Effect.Effect<
    {
      decision: AgentDecision;
      appliedQueuedProposalId: string | undefined;
      appliedAgentProposal: boolean;
      proposalValidated: boolean;
      preApplyDecision: AgentDecision | undefined;
    },
    Error
  > {
    return Effect.gen(function* () {
      let appliedQueuedProposalId: string | undefined;
      let appliedAgentProposal = false;
      let proposalValidated = false;
      let preApplyDecision: AgentDecision | undefined;
      if (rt.config.agentProposalMode === "supervised") {
        const now = Date.now();
        const agentProposal = yield* frame.resolveQueuedProposal(now);
        if (agentProposal) {
          const applied = yield* frame.applyDecisionProposal(decision, agentProposal, now);
          decision = applied.decision;
          preApplyDecision = applied.preApplyDecision;
          proposalValidated = applied.proposalValidated;
          appliedAgentProposal = applied.appliedAgentProposal;
          appliedQueuedProposalId = applied.appliedQueuedProposalId;
        }
      }

      // Supervised mode gates execution on human approval: without an applied
      // approved proposal, ENTER/REBALANCE decisions are held until one is
      // available. Deterministic EXITs are exempt — they are safety actions
      // the engine keeps final authority over.
      decision = yield* frame.checkSupervisedHold(decision, appliedQueuedProposalId);

      decision = yield* frame.applyCopySignalBoostStep(decision);
      return {
        decision,
        appliedQueuedProposalId,
        appliedAgentProposal,
        proposalValidated,
        preApplyDecision,
      };
    });
  }
  return {
    commitReservedSolLamports,
    refundReservedSolLamportsOnSkip,
    executeDecisionTail,
    refreshPostExecutionWallet,
    recordPostExecutionAudit,
    updatePostExecutionBookkeeping,
    runDecisionPreRisk,
  };
}
