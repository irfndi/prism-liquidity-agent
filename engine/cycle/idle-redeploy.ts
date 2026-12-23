/**
 * Idle-capital auto-redeploy pass (opt-in), extracted move-only from program.ts.
 */

import { safetyPauseBlockReason } from "../autonomous-runtime.js";
import { setBoundedMap } from "../bounded-collections.js";
import { transitionCandidate } from "../candidate-policy.js";
import { SOL_MINT } from "../constants.js";
import { applyCopySignalBoost, applyCopySignalV2ToDecision } from "../copy-trading-signals.js";
import {
  isEntryFundingConditionError,
  isSwapQuoteFailureError,
  nextEntryFailureBackoff,
} from "../entry-backoff.js";
import { evaluateCapitalPolicyGate, openExposureUsd } from "../capital-policy.js";
import { computeIdleRedeploySizeUsd, isBelowMinTicket } from "../entry-sizing.js";
import { freeEntrySolLamports, hasNativeSolLeg } from "../entry-sol-budget.js";
import {
  positionsForPool,
  proposalConsumedState,
  tokenFailureBlockMints,
} from "../execution-helpers.js";
import { valueBinsUsd } from "../fee-capture.js";
import { resolvePaperLadderSplit } from "../paper-ledger.js";
import { rangeWidthGateCheck } from "../range-stats.js";
import {
  evaluateAgentProposal,
  evaluatePaperValidation,
  evaluatePerPoolAllocation,
} from "../risk-service.js";
import { EntryPrepService } from "../services.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import { recommendStrategy, resolveRangeHalfWidth } from "../strategy-service.js";
import { resolveStoredVersionPolicy, versionPolicyBlocksAction } from "../version-policy.js";
import { buildTpLadder, serializeTpLadder } from "../tp-ladder.js";
import {
  AgentCycle,
  AgentDecision,
  AgentProposal,
  EntryStrategySpec,
  hasMeasuredFees,
  hasMeasuredVolume,
  poolQuotePriceUsd,
  positivePriceOrNull,
} from "../types.js";
import {
  MAX_CANDIDATE_CACHE_ENTRIES,
  MAX_ENTRY_BACKOFF_ENTRIES,
  idleRedeployLogger,
  logger,
} from "./cycle-support.js";
import {
  binCrowdingMetricsSummary,
  crowdingLegsForExecutionPlan,
  firstCrowdingBlocker,
  resolveRedeployRunnerLane,
  resolveRunnerEntryGeometry,
} from "./entry-geometry.js";
import { finalAuditPositionIds } from "./live-exit-settlement.js";
import { executeLive } from "./live-rebalance-dispatch.js";
import { rwaMarketHoursEnterBlockReason } from "./rwa-market-hours-gate.js";
import { executePaper } from "./paper-execution.js";
import {
  IdleRedeployCandidate,
  computeIdleRedeployConfidence,
  toRiskPosition,
} from "./position-reconcile.js";
import {
  buildProposalToEvaluate,
  driftHardFloorReason,
  feeIlHardFloorReason,
  minTicketCapDetail,
  resolveRedeployPortfolioValueUsd,
} from "./program-policy.js";
import {
  decisionChangesExecutableBehavior,
  finalizeAppliedProposalOrBlock,
  recordAppliedProposalRiskDenial,
  retryBlockedProposalConsumption,
  shouldHoldForSupervisedApproval,
  unconsumedBlockedProposalSet,
} from "./proposal-dispatch.js";
import { planRedeploySolGate } from "./sol-budget.js";
import { Effect } from "effect";
import type { ValuedBinUsd } from "../fee-capture.js";
import type { PaperLadderSplit } from "../paper-ledger.js";
import type { PerPoolAllocationResult } from "../risk-service.js";
import type { RiskResult } from "../services.js";
import type {
  RedeployCandidateContext,
  RedeployCandidateVerdict,
  RedeployDipPlan,
  RedeployDispatchOutcome,
  RedeployExecutionPlan,
  RedeployOverlayState,
} from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

export interface LiveIdleHolding {
  readonly amountAtomic: bigint;
  readonly decimals: number;
}

export interface LiveIdleCapitalUsdInput {
  /** SPL wallet holdings from the adapter snapshot (USDC + token residues). */
  readonly holdings: ReadonlyMap<string, LiveIdleHolding>;
  /**
   * Live USD prices per mint. A mint missing from the map (or with a
   * non-finite/non-positive price) contributes 0 — unknown price fails
   * closed, never a fabricated USD figure. USDC prices from this dynamic
   * map like every other mint (no $1 par assumption).
   */
  readonly prices: ReadonlyMap<string, number>;
  /**
   * Free native SOL lamports AFTER the gas reserve (0 when balance/price is
   * unknown). Priced from `prices[SOL_MINT]`; unknown SOL price contributes
   * 0 (fail closed).
   */
  readonly freeNativeSolLamports: bigint;
}

function usablePrice(price: number | undefined): number | null {
  if (price === undefined || !Number.isFinite(price) || price <= 0) return null;
  return price;
}

function finitePositive(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Atomic amount to decimal units without Number(bigint) precision loss. */
function atomicToUnitsOrZero(amountAtomic: bigint, decimals: number): number {
  if (amountAtomic <= 0n) return 0;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) return 0;
  const base = 10n ** BigInt(decimals);
  const units = Number(amountAtomic / base) + Number(amountAtomic % base) / Number(base);
  return finitePositive(units);
}

function holdingUsdForIdle(
  mint: string,
  holding: LiveIdleHolding,
  prices: ReadonlyMap<string, number>,
): number {
  const price = usablePrice(prices.get(mint));
  if (price === null) return 0;
  return finitePositive(atomicToUnitsOrZero(holding.amountAtomic, holding.decimals) * price);
}

function nativeSolUsdForIdle(freeLamports: bigint, prices: ReadonlyMap<string, number>): number {
  const price = usablePrice(prices.get(SOL_MINT));
  if (price === null) return 0;
  return finitePositive(atomicToUnitsOrZero(freeLamports, 9) * price);
}

/**
 * Live idle capital for the redeploy pass: priced SPL wallet holdings
 * (USDC included, at its dynamic price) plus free native SOL (already
 * gas-reserve-subtracted) at the live SOL price. Unknown prices contribute
 * 0 (fail closed), so a price-provider outage shrinks idle capital rather
 * than inventing a deployable figure.
 */
export function computeLiveIdleCapitalUsd(input: LiveIdleCapitalUsdInput): number {
  let totalUsd = 0;
  for (const [mint, holding] of input.holdings) {
    totalUsd += holdingUsdForIdle(mint, holding, input.prices);
  }
  totalUsd += nativeSolUsdForIdle(input.freeNativeSolLamports, input.prices);
  return finitePositive(totalUsd);
}

/**
 * Idle-capital auto-redeploy pass helpers extracted from program.ts.
 */
export function installIdleRedeployHelpers(rt: LiveProgramRuntime): void {
  // Follow-up 3655288395: every per-candidate rejection records its own audit
  // decision; cycle-global aborts and dispatched executions end the walk.
  function recordRedeploySkip(
    candidate: IdleRedeployCandidate,
    cycleId: string,
    reasoning: string,
    riskReason: string,
  ): Effect.Effect<void, never> {
    return rt.audit
      .recordDecision({
        timestamp: Date.now(),
        cycleId,
        poolAddress: candidate.poolAddress,
        action: "ENTER",
        confidence: 0,
        reasoning,
        metrics: candidate.metrics,
        riskResult: { approved: false, reason: riskReason },
        executed: false,
        paperTrading: rt.config.paperTrading,
      })
      .pipe(Effect.catch(() => Effect.void));
  }
  // Fresh per-candidate gates: exit-pool exclusion, entry-backoff honor,
  // open-position cap, widened-size floor, allocation headroom. "next" walks
  // to the next candidate, "done" aborts the pass, "go" carries the capped size.
  function redeployBackoffReason(candidate: IdleRedeployCandidate, nowMs: number): string | null {
    const poolBackoff = rt.entryFailureBackoff.get(candidate.poolAddress);
    const poolRetryAt =
      poolBackoff !== undefined && poolBackoff.nextAttemptAt > nowMs
        ? poolBackoff.nextAttemptAt
        : 0;
    let mintRetryAt = 0;
    let mintMint: string | null = null;
    for (const mint of tokenFailureBlockMints({
      tokenX: candidate.pool.tokenX,
      tokenY: candidate.pool.tokenY,
      stablecoinMints: rt.config.stablecoinMints,
    })) {
      const mintBackoff = rt.entryMintBackoff.get(mint);
      if (
        mintBackoff !== undefined &&
        mintBackoff.nextAttemptAt > nowMs &&
        mintBackoff.nextAttemptAt > mintRetryAt
      ) {
        mintRetryAt = mintBackoff.nextAttemptAt;
        mintMint = mint;
      }
    }
    const retryAt = Math.max(poolRetryAt, mintRetryAt);
    if (retryAt <= nowMs) return null;
    const retryMinutes = Math.ceil((retryAt - nowMs) / 60_000);
    const why = mintMint !== null ? `token ${mintMint} quote failure` : "entry funding condition";
    return `[idle-redeploy] skipped — entry backoff active (${why}; retry in ${retryMinutes} minutes)`;
  }
  function checkRedeployEligibility(
    ctx: RedeployCandidateContext,
  ): Effect.Effect<
    | RedeployCandidateVerdict
    | { readonly verdict: "go"; readonly allocation: PerPoolAllocationResult },
    never
  > {
    const { candidate, cycleId } = ctx;
    return Effect.gen(function* () {
      // [regime-gate] systemic-stress herding blocks NEW capital in every
      // lane, including idle redeploy (EXIT/REBALANCE stay free).
      if (rt.cycleHerdingBlock) {
        yield* rt.recordRedeploySkip(
          candidate,
          cycleId,
          "[regime-gate] cross-pool herding above threshold — systemic-stress window, no new capital",
          "[regime-gate] herding",
        );
        return { verdict: "done" } as const;
      }
      // Follow-up 3655404926: a pool whose EXIT executed earlier THIS cycle may
      // NOT re-enter in the same cycle — the no-exit-and-reenter invariant.
      if (ctx.executedExitPools.has(candidate.poolAddress)) {
        yield* rt.recordRedeploySkip(
          candidate,
          cycleId,
          "[idle-redeploy] skipped — an EXIT executed on this pool earlier this cycle (no exit-and-reenter)",
          "[idle-redeploy] pool exited earlier this cycle",
        );
        return { verdict: "next" } as const;
      }
      // P2 (3654054425, entry backoff): honor the SAME active-backoff predicate
      // the normal ENTER gate uses — retrying at the widened size would repeat
      // a known-doomed entry.
      const backoffReason = redeployBackoffReason(candidate, Date.now());
      if (backoffReason !== null) {
        yield* rt.recordRedeploySkip(
          candidate,
          cycleId,
          backoffReason,
          "[idle-redeploy] entry-failure backoff active",
        );
        return { verdict: "next" } as const;
      }
      // The pass never pushes past the hard open-position cap.
      if (ctx.openPositions.length >= rt.effectiveMaxOpenPositions()) {
        yield* rt.recordRedeploySkip(
          candidate,
          cycleId,
          `[idle-redeploy] skipped — max open positions reached (${ctx.openPositions.length}/${rt.effectiveMaxOpenPositions()})`,
          `[idle-redeploy] max open positions reached (${ctx.openPositions.length}/${rt.effectiveMaxOpenPositions()})`,
        );
        return { verdict: "done" } as const;
      }
      // Wider size: half the idle capital, bounded by the per-pool allocation
      // share of the portfolio AND the configured idle ceiling.
      const proposedSizeUsd = computeIdleRedeploySizeUsd({
        idleCapitalUsd: ctx.idleCapitalUsd,
        portfolioValueUsd: ctx.portfolioValueUsd,
        maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
        maxSizeUsd: rt.idleRedeployMaxSizeUsdFor(ctx.portfolioValueUsd),
        walletFraction: rt.config.entrySizeWalletFraction,
      });
      if (proposedSizeUsd < rt.entryFloorUsd()) {
        yield* rt.recordRedeploySkip(
          candidate,
          cycleId,
          `[idle-redeploy] skipped — widened size $${proposedSizeUsd.toFixed(2)} below $${rt.entryFloorUsd()} floor`,
          "[idle-redeploy] proposed size below entry floor",
        );
        return { verdict: "done" } as const;
      }
      const allocation = evaluatePerPoolAllocation({
        proposedDepositUsd: proposedSizeUsd,
        portfolioValueUsd: ctx.portfolioValueUsd,
        openPositions: ctx.openPositions,
        maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
        maxOpenPositions: rt.effectiveMaxOpenPositions(),
        poolAddress: candidate.poolAddress,
        maxPositionsPerPool: rt.config.maxPositionsPerPool,
      });
      if (!allocation.approved) {
        idleRedeployLogger.info("Idle redeploy capped by allocation", {
          pool: candidate.poolAddress,
          reason: allocation.reason,
        });
        yield* rt.recordRedeploySkip(
          candidate,
          cycleId,
          `[idle-redeploy] capped — ${allocation.reason}`,
          `[idle-redeploy] ${allocation.reason}`,
        );
        return { verdict: "next" } as const;
      }
      return { verdict: "go", allocation } as const;
    });
  }
  // Build the redeploy ENTER decision (same single-rung TP ladder as the
  // in-slot normal ENTER when TAKE_PROFIT_ENABLED).
  function buildRedeployDecision(
    ctx: RedeployCandidateContext,
    allocation: PerPoolAllocationResult,
  ): AgentDecision {
    const { candidate } = ctx;
    return {
      action: "ENTER",
      poolAddress: candidate.poolAddress,
      // P2 (3654054423) + follow-up 3655288403: a modeled fee/IL ratio
      // (gecko, feeIlRatioKnown=false) gets NO fee vote; when fee/IL is
      // unknown confidence is derived from the signals that ARE known.
      confidence: computeIdleRedeployConfidence({
        feeIlRatio: candidate.feeIlRatio,
        feeIlRatioKnown: hasMeasuredFees(candidate.metrics),
        volumeAuthenticity: candidate.metrics.volumeAuthenticity,
        volumeAuthenticityKnown: hasMeasuredVolume(candidate.metrics),
        binUtilization: candidate.metrics.binUtilization,
        binUtilizationKnown: candidate.metrics.binUtilizationKnown,
      }),
      reasoning: `[idle-redeploy] Deploying $${ctx.idleCapitalUsd.toFixed(0)} idle capital — Fee/IL ${candidate.feeIlRatio.toFixed(2)}, score ${candidate.entryScore.toFixed(3)}, TVL $${candidate.pool.tvlUsd.toFixed(0)}`,
      positionSizeUsd: allocation.adjustedDepositUsd,
      // Mirror the in-slot normal ENTER: a redeployed position carries the
      // same single-rung TP ladder when TAKE_PROFIT_ENABLED (CodeRabbit P2).
      ...((rt.config.takeProfitEnabled ?? false) === true
        ? (() => {
            const tpLadder = buildTpLadder(candidate.pool.currentPrice, {
              rungs: [rt.config.takeProfitPct ?? 0.15],
              fractions: [1],
              invalidationStopPct: rt.config.trailingStopPct ?? 0.1,
            });
            if (tpLadder === null) return {};
            return {
              tpLadderJson: serializeTpLadder(tpLadder.ladder) ?? undefined,
              invalidationStopPrice: tpLadder.invalidationPrice,
            };
          })()
        : undefined),
    };
  }
  /** Agent-overlay proposal fetch: veto override or queued/synced proposal. */
  function fetchRedeployAgentProposal(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): Effect.Effect<
    {
      readonly decision: AgentDecision;
      readonly agentProposal: AgentProposal | null;
    },
    never
  > {
    const overlayPoolAddress = ctx.candidate.poolAddress;
    return Effect.gen(function* () {
      if (rt.config.agentProposalMode !== "supervised") {
        return { decision, agentProposal: null } as const;
      }
      // SAFETY: the catch fallback is an empty list satisfying ReadonlyArray<AgentProposal>.
      const proposals = yield* rt.db
        .listProposals({ poolAddress: overlayPoolAddress, statuses: ["approved"] })
        .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<AgentProposal>)));
      const found =
        rt.findPendingProposal(
          proposals,
          overlayPoolAddress,
          rt.config.agentProposalStaleMs,
          Date.now(),
        ) ?? null;
      if (found === null || rt.cycleAppliedProposalIds.has(found.proposalId)) {
        return { decision, agentProposal: null } as const;
      }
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
          { pool: overlayPoolAddress, proposalId: found.proposalId },
        );
        return { decision, agentProposal: null } as const;
      }
      // A row whose consumption failed to delete/reject can still read
      // `approved`; the durable consumed marker keeps it from replaying. A
      // FAILED marker read is unknown, not permission: the row may be the only
      // evidence that an unresolved ENTER already applied, so it is skipped for
      // this cycle (fail closed) instead of re-dispatched.
      const consumed = yield* proposalConsumedState(rt.db, found.proposalId);
      if (consumed === "unknown") {
        logger.warn("Consumed-marker lookup failed — skipping proposal this cycle (fail closed)", {
          pool: overlayPoolAddress,
          proposalId: found.proposalId,
        });
      }
      const agentProposal = consumed === "not_consumed" ? found : null;
      return { decision, agentProposal } as const;
    });
  }
  // Apply a resolved (approved) proposal to the redeploy decision: an ENTER
  // must clear the proposal hard floor, anything else cancels.
  function applyRedeployProposalValidation(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
    agentProposal: AgentProposal | null,
  ): Effect.Effect<RedeployOverlayState, never> {
    const { candidate } = ctx;
    const overlayPoolAddress = candidate.poolAddress;
    const idle: RedeployOverlayState = {
      decision,
      overlaySkip: false,
      appliedProposalId: undefined,
      preApplyDecision: undefined,
      appliedAgentProposal: false,
      proposalValidated: false,
    };
    if (!agentProposal) return Effect.succeed(idle);
    return Effect.gen(function* () {
      const proposalMode = rt.config.agentProposalMode;
      const proposalToEvaluate: AgentProposal = buildProposalToEvaluate(
        agentProposal,
        decision.action,
        decision.confidence,
      );
      const validation = evaluateAgentProposal(
        proposalToEvaluate,
        {
          openPositions: ctx.openPositions,
          portfolioValueUsd: ctx.portfolioValueUsd,
          recentPnlUsd: ctx.recentPnlUsd,
          poolAddress: overlayPoolAddress,
          originalDecision: decision,
          activeBinId: candidate.pool.activeBinId,
        },
        rt.config,
      );
      if (validation.valid && validation.adjustedDecision) {
        if (validation.adjustedDecision.action === "ENTER") {
          // Proposal hard-floor (0.2.27): the idle-redeploy overlay can also
          // apply an agent ENTER — it must not bypass the engine's hard
          // rejections. Re-run the same predicates the in-slot tail enforces.
          const candidateMetrics = candidate.metrics;
          const candidateDrift = candidate.netDriftBins;
          const hardRejectReason: string | null =
            feeIlHardFloorReason(
              rt.config.ilProtectionEnabled,
              hasMeasuredFees(candidateMetrics),
              candidateMetrics.feeIlRatio,
              rt.config.minFeeIlRatio,
            ) ??
            // No lane exemptions on the redeploy floor: the drift gate fires
            // unconditionally, mirroring the in-slot tail's hard rejections.
            driftHardFloorReason(
              false,
              false,
              candidateDrift,
              rt.config.marketScanMaxNegativeDriftBins,
            );
          if (hardRejectReason !== null) {
            idleRedeployLogger.warn("Agent proposal ENTER blocked by hard floor on idle-redeploy", {
              pool: overlayPoolAddress,
              reason: hardRejectReason,
            });
            yield* rt.recordRedeploySkip(
              candidate,
              ctx.cycleId,
              `[proposal-hard-floor] ${hardRejectReason} — agent-proposed redeploy ENTER overridden`,
              `[proposal-hard-floor] ${hardRejectReason}`,
            );
            return { ...idle, overlaySkip: true };
          }
          idleRedeployLogger.info("Agent proposal applied to idle-redeploy", {
            pool: overlayPoolAddress,
            to: validation.adjustedDecision.action,
          });
          // Follow-up 3655404920: capture the pre-apply decision and flag a
          // real executable change so a later deterministic risk denial can
          // penalize the advisor exactly as the in-slot tail does.
          const applied = validation.adjustedDecision;
          const changed = decisionChangesExecutableBehavior(
            decision,
            applied,
            rt.config.confidenceThreshold,
          );
          rt.cycleAppliedProposalIds.add(agentProposal.proposalId);
          return {
            decision: applied,
            overlaySkip: false,
            appliedProposalId: agentProposal.proposalId,
            preApplyDecision: decision,
            appliedAgentProposal: changed,
            proposalValidated: true,
          };
        }
        idleRedeployLogger.info("Agent proposal cancelled idle-redeploy", {
          pool: overlayPoolAddress,
          to: validation.adjustedDecision.action,
        });
        yield* rt.recordRedeploySkip(
          candidate,
          ctx.cycleId,
          `[idle-redeploy] [${proposalMode}] agent proposal adjusted to ${validation.adjustedDecision.action} — redeploy cancelled`,
          `[idle-redeploy] agent proposal adjusted to ${validation.adjustedDecision.action}`,
        );
        return { ...idle, overlaySkip: true };
      }
      // An invalid proposal must not let the redeploy proceed as if
      // unconstrained; reject it in the DB queue and skip.
      idleRedeployLogger.warn("Agent proposal rejected on idle-redeploy", {
        pool: overlayPoolAddress,
        reason: validation.reason,
      });
      yield* rt.db
        .setProposalStatus(agentProposal.proposalId, "rejected")
        .pipe(Effect.catch(() => Effect.void));
      return idle;
    });
  }
  // Supervised approval hold + non-ENTER overlay outcomes both skip the
  // redeploy (it has no HOLD/EXIT execution path).
  function finishRedeployOverlay(
    ctx: RedeployCandidateContext,
    state: RedeployOverlayState,
  ): Effect.Effect<RedeployOverlayState, never> {
    const { candidate } = ctx;
    const overlayPoolAddress = candidate.poolAddress;
    return Effect.gen(function* () {
      // Supervised mode gates execution on human approval: without an applied
      // approved queued proposal an ENTER (the redeploy) is held — and the
      // redeploy has no HOLD execution path, so a held redeploy is a skip.
      if (
        !state.overlaySkip &&
        shouldHoldForSupervisedApproval(
          rt.config.agentProposalMode,
          state.appliedProposalId !== undefined,
          state.decision.action,
        )
      ) {
        idleRedeployLogger.info("Supervised mode: holding idle-redeploy pending approval", {
          pool: overlayPoolAddress,
        });
        yield* rt.recordRedeploySkip(
          candidate,
          ctx.cycleId,
          `[idle-redeploy] [supervised] awaiting approved proposal — redeploy held (${state.decision.action})`,
          "[idle-redeploy] supervised mode requires an approved proposal",
        );
        return { ...state, overlaySkip: true };
      }
      // A veto/proposal that forces HOLD means "don't enter"; a defensive
      // non-ENTER override (EXIT/REBALANCE) has no position to act on.
      if (!state.overlaySkip && state.decision.action !== "ENTER") {
        idleRedeployLogger.info("Idle-redeploy overlay forced non-ENTER — skipping", {
          pool: overlayPoolAddress,
          action: state.decision.action,
        });
        yield* rt.recordRedeploySkip(
          candidate,
          ctx.cycleId,
          state.decision.action === "HOLD"
            ? "[idle-redeploy] vetoed to HOLD by agent overlay — redeploy skipped"
            : `[idle-redeploy] agent overlay adjusted to ${state.decision.action} — redeploy skipped`,
          state.decision.action === "HOLD"
            ? "[idle-redeploy] agent overlay forced HOLD"
            : `[idle-redeploy] agent overlay adjusted to ${state.decision.action}`,
        );
        return { ...state, overlaySkip: true };
      }
      return state;
    });
  }
  // Agent overlay entry: autonomous mode skips the whole block (zero
  // behavior change); otherwise fetch → validate/apply → supervised/non-ENTER.
  function applyRedeployOverlay(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): Effect.Effect<RedeployOverlayState, never> {
    if (rt.config.agentProposalMode !== "supervised") {
      return Effect.succeed({
        decision,
        overlaySkip: false,
        appliedProposalId: undefined,
        preApplyDecision: undefined,
        appliedAgentProposal: false,
        proposalValidated: false,
      });
    }
    return Effect.gen(function* () {
      const fetched = yield* rt.fetchRedeployAgentProposal(ctx, decision);
      const applied = yield* rt.applyRedeployProposalValidation(
        ctx,
        fetched.decision,
        fetched.agentProposal,
      );
      return yield* rt.finishRedeployOverlay(ctx, applied);
    });
  }
  // Follow-up 3655404912: the SAME bounded allowlisted copy-signal boost the
  // in-slot tail applies before risk evaluation.
  function applyRedeployCopyBoost(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): Effect.Effect<AgentDecision, never> {
    return Effect.gen(function* () {
      const redeployCopySignalResult =
        rt.copySignalsOption._tag === "Some"
          ? yield* rt.copySignalsOption.value.getBoost(ctx.candidate.poolAddress, Date.now())
          : { boost: 0, wallets: [], ignored: 0 };
      let current = decision;
      if (redeployCopySignalResult.boost > 0 && decision.action !== "EXIT") {
        current = applyCopySignalBoost(
          decision,
          redeployCopySignalResult,
          rt.config.copySignalsMaxBoost ?? 0.05,
        );
        idleRedeployLogger.info("Applied bounded copy-trading signal boost on idle-redeploy", {
          pool: ctx.candidate.poolAddress,
          boost: redeployCopySignalResult.boost,
          wallets: redeployCopySignalResult.wallets.length,
          ignored: redeployCopySignalResult.ignored,
        });
      }
      // Same verified-v2 treatment as the in-slot tail: downward ENTER clamp,
      // creator EXIT hint only, local EXIT untouched; risk gates run after.
      return applyCopySignalV2ToDecision(current, redeployCopySignalResult);
    });
  }
  // Risk evaluation for the redeploy ENTER (same gates as a normal ENTER).
  // A denial records the rejection and walks on; approval carries the
  // (possibly resized) decision forward.
  function evaluateRedeployRisk(
    ctx: RedeployCandidateContext,
    state: RedeployOverlayState,
  ): Effect.Effect<
    | RedeployCandidateVerdict
    | {
        readonly verdict: "go";
        readonly decision: AgentDecision;
        readonly riskResult: RiskResult;
      },
    never
  > {
    return Effect.gen(function* () {
      let decision = state.decision;
      const riskCtx = {
        openPositions: ctx.openPositions,
        portfolioValueUsd: ctx.portfolioValueUsd,
        recentPnlUsd: ctx.recentPnlUsd,
        poolAddress: ctx.candidate.poolAddress,
        activeBinId: ctx.candidate.pool.activeBinId,
        rollingRealizedPnlHalted: ctx.rollingRealizedPnlHalted,
        // Issue #201 review (P1): launch entries stay subject to the
        // portfolio-wide MAX_OPEN_POSITIONS — the launch lane adds its own
        // launchMaxOpenPositions sub-cap on top; it must not let the total
        // exceed the configured global cap.
        ...(decision.action === "ENTER" && decision.positionMode === "launch"
          ? { maxOpenPositions: rt.effectiveMaxOpenPositions() }
          : undefined),
      };
      // Issue #148: the wallet safety pause is informational in shadow mode
      // (no-send by design) — it must never block a decision there.
      const pauseBlockReason = safetyPauseBlockReason(
        rt.autonomousExecution?.mode,
        rt.activeSafetyPause,
        decision.action,
      );
      // [rwa-market-closed] idle-redeploy carries its own risk tail (it does
      // not pass through live-decision-risk), so the same opt-in RWA ENTER
      // block is applied here with the identical audited reason tag.
      const rwaBlockReason =
        decision.action === "ENTER"
          ? rwaMarketHoursEnterBlockReason(Date.now(), ctx.candidate.pool, rt.config)
          : null;
      if (rwaBlockReason !== null) {
        decision = {
          ...decision,
          reasoning: `${rwaBlockReason} — ${decision.reasoning}`,
        };
      }
      const riskResult: RiskResult =
        rwaBlockReason !== null
          ? { approved: false, reason: rwaBlockReason }
          : pauseBlockReason === null
            ? rt.risk.evaluate(decision, riskCtx)
            : {
                approved: false,
                reason: pauseBlockReason,
              };
      if (riskResult.adjustedSizeUsd) {
        decision = {
          ...decision,
          positionSizeUsd: riskResult.adjustedSizeUsd,
          reasoning: `${decision.reasoning} (size capped to $${riskResult.adjustedSizeUsd.toFixed(0)})`,
        };
      }
      if (!riskResult.approved) {
        idleRedeployLogger.info("Idle redeploy rejected by risk gate", {
          pool: ctx.candidate.poolAddress,
          reason: riskResult.reason,
        });
        yield* rt.alertSvc.sendAlert({
          type: "risk_rejection",
          severity: "warning",
          message: `Risk gate rejected idle-redeploy ENTER on ${ctx.candidate.pool.tokenXSymbol}/${ctx.candidate.pool.tokenYSymbol}: ${riskResult.reason}`,
          poolAddress: ctx.candidate.poolAddress,
          data: { action: "ENTER", reason: riskResult.reason },
        });
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: ctx.cycleId,
            poolAddress: ctx.candidate.poolAddress,
            action: "ENTER",
            confidence: decision.confidence,
            reasoning: decision.reasoning,
            metrics: ctx.candidate.metrics,
            riskResult,
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        // Mirror the in-slot tail: a deterministic risk denial after an
        // applied proposal rejects the queued proposal.
        yield* recordAppliedProposalRiskDenial(rt.db, state.appliedProposalId);
        return { verdict: "next" } as const;
      }
      return { verdict: "go", decision, riskResult } as const;
    });
  }
  // Widened-size guard (must strictly exceed the normal entry), fresh signal
  // snapshot, and the token-level execution-failure breaker.
  function checkRedeploySizeAndSnapshot(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): Effect.Effect<
    | RedeployCandidateVerdict
    | {
        readonly verdict: "go";
        readonly signalTimestamp: number;
        readonly signalSnapshotId: number | null;
      },
    never
  > {
    const { candidate } = ctx;
    // oxlint-disable-next-line complexity -- linear redeploy gate chain: each gate is its own branch and the order is the contract.
    return Effect.gen(function* () {
      // This lane is NOT capped by the global per-entry percentage ceiling. Its
      // size is the operator's explicit IDLE_REDEPLOY_MAX_SIZE_USD (or the
      // equity-scaled IDLE_REDEPLOY_MAX_SIZE_PCT form) plus the per-pool
      // allocation, and its whole purpose is a position WIDER than a normal
      // entry. Capping it by the percentage collapsed it into a normal entry, so
      // the widened-size guard below skipped it every cycle: at the 5% default a
      // $2,000 redeploy ceiling met a $500 pct-capped normal entry and deployed
      // nothing, where it used to deploy $2,000. MAX_ENTRY_SIZE_PCT remains the
      // ceiling for every other ENTER lane.
      // P2 (3654054429, widened size): compare against the POST-CAP deposit the
      // redeploy would actually deploy, not the raw proposed figure. A
      // modeled/unknown size (undefined) fails closed to 0 → skip.
      // AX-CAP: the derived ticket is a ceiling for the redeploy lane too, and
      // a refused policy blocks it. The widened size deliberately exceeds the
      // normal entry, so without this clamp the redeploy lane would be the one
      // path able to breach the derived per-position ticket; the deployment
      // ceiling is likewise measured against existing exposure, not the count.
      const redeployPolicy = evaluateCapitalPolicyGate({
        policy: rt.capitalPolicyFor(ctx.portfolioValueUsd),
        requestedSizeUsd: decision.positionSizeUsd ?? 0,
        existingExposureUsd: openExposureUsd(rt.trackedPositions.values()),
        tracked: [...rt.trackedPositions.values()],
      });
      if (redeployPolicy.kind === "skip") {
        yield* rt.recordRedeploySkip(
          candidate,
          ctx.cycleId,
          redeployPolicy.reason,
          `[capital-policy] ${redeployPolicy.code}`,
        );
        return { verdict: "next" } as const;
      }
      decision.positionSizeUsd = redeployPolicy.sizeUsd;
      const finalRedeploySizeUsd = decision.positionSizeUsd ?? 0;
      const minEntrySizeUsd = rt.minEntrySizeUsdFor(ctx.portfolioValueUsd);
      if (isBelowMinTicket(finalRedeploySizeUsd, minEntrySizeUsd)) {
        const capDetail = minTicketCapDetail(rt.config, ctx.portfolioValueUsd);
        yield* rt.recordRedeploySkip(
          candidate,
          ctx.cycleId,
          `[min-ticket] [idle-redeploy] finalized size $${finalRedeploySizeUsd.toFixed(2)} below MIN_ENTRY_SIZE_USD $${minEntrySizeUsd} — skipped (size not raised)${capDetail}`,
          `[min-ticket] $${finalRedeploySizeUsd.toFixed(2)} < $${minEntrySizeUsd}`,
        );
        return { verdict: "next" } as const;
      }
      if (finalRedeploySizeUsd <= candidate.normalEntrySizeUsd) {
        idleRedeployLogger.info("Idle redeploy widened size does not exceed normal entry", {
          pool: candidate.poolAddress,
          finalSizeUsd: finalRedeploySizeUsd,
          normalEntrySizeUsd: candidate.normalEntrySizeUsd,
        });
        yield* rt.recordRedeploySkip(
          candidate,
          ctx.cycleId,
          `[idle-redeploy] widened size $${finalRedeploySizeUsd.toFixed(2)} does not exceed normal entry $${candidate.normalEntrySizeUsd.toFixed(2)} — skipped`,
          "[idle-redeploy] widened size does not exceed normal entry size",
        );
        return { verdict: "next" } as const;
      }
      if (rt.config.paperTrading && finalRedeploySizeUsd > Math.max(rt.paperCashUsd, 0)) {
        const availableCashUsd = Math.max(rt.paperCashUsd, 0);
        const reason = `[idle-redeploy] entry $${finalRedeploySizeUsd.toFixed(2)} exceeds available paper cash $${availableCashUsd.toFixed(2)} — skipped`;
        yield* rt.recordRedeploySkip(
          candidate,
          ctx.cycleId,
          reason,
          "[idle-redeploy] paper cash reserve insufficient",
        );
        return { verdict: "next" } as const;
      }

      const signalTimestamp = Date.now();
      const signalSnapshotId = yield* rt.db
        .saveSignalSnapshot({
          poolAddress: candidate.poolAddress,
          timestamp: signalTimestamp,
          feeIlRatio: candidate.metrics.feeIlRatio,
          volumeAuthenticity: candidate.metrics.volumeAuthenticity,
          binUtilization: candidate.metrics.binUtilization,
          tvlUsd: candidate.pool.tvlUsd,
          tvlVelocity: candidate.metrics.tvlVelocity,
          volatilityStddev: candidate.volatilityStddev,
          binStep: candidate.pool.binStep,
          action: decision.action,
          confidence: decision.confidence,
          positionMode: decision.positionMode ?? null,
          // Provenance known-flags (v34): evolution must not train on modeled
          // values — fee/IL known only when datapi-measured, volume when the
          // source is measured, bin util when stocked bins were observed.
          feeIlKnown: hasMeasuredFees(candidate.metrics),
          volumeAuthKnown: hasMeasuredVolume(candidate.metrics),
          binUtilKnown: candidate.metrics.binUtilizationKnown,
        })
        .pipe(Effect.catch(() => Effect.succeed(null)));
      // Token-level execution-failure breaker (Robinhood rule 12): a redeploy
      // is a live ENTER — the same per-leg block gate as the in-slot ENTER path.
      const blockedToken = yield* rt.findBlockedToken(candidate.pool);
      if (blockedToken !== null) {
        const blockLabel =
          blockedToken.kind === "rug" ? "rug/drain block" : "execution-failure block";
        idleRedeployLogger.warn(`Idle redeploy blocked by token ${blockLabel}`, {
          pool: candidate.poolAddress,
          token: blockedToken.mint,
        });
        yield* rt.recordRedeploySkip(
          candidate,
          ctx.cycleId,
          `[idle-redeploy] [token-block] token ${blockedToken.mint} under ${blockLabel} — redeploy ENTER rejected`,
          `[token-block] token ${blockedToken.mint} under ${blockLabel}`,
        );
        return { verdict: "next" } as const;
      }
      return { verdict: "go", signalTimestamp, signalSnapshotId } as const;
    });
  }
  function resolveRedeployStrategySpec(candidate: IdleRedeployCandidate): EntryStrategySpec {
    if (rt.config.entryStrategyType !== "auto") return rt.config.entryStrategyType;
    return recommendStrategy({
      volatilityStddev: candidate.volatilityStddev,
      highVolThreshold: rt.config.volatilityExitStddev,
      netDriftBins: candidate.netDriftBins,
      athProximity: candidate.taAthProximity ?? null,
      athBidaskThreshold: rt.config.taAthBidaskThreshold,
      atSupport: candidate.taAtSupport ?? false,
    });
  }
  function resolveRedeployDip(
    candidate: IdleRedeployCandidate,
    _decision: AgentDecision,
  ): RedeployDipPlan {
    // Runner mode (Heart Attack): the lane is a property of the POOL (captured
    // at candidate time), not of a decision — a redeploy decision never carries
    // `positionMode`, so reading it here always missed the runner lane and
    // funded the opposite side of the book. The paper SOL deep-bid research
    // lane shares the same runner eligibility.
    const isRunnerLaunchEntry = resolveRedeployRunnerLane({
      runner: candidate.runner,
      launchRunnerModeEnabled: rt.config.launchRunnerModeEnabled,
      researchActive: solBidResearchActive(rt.config.solBidResearchEnabled, rt.config.paperTrading),
    });
    if (!isRunnerLaunchEntry) {
      return {
        entryDipOffsetBins: candidate.taDip?.dipOffsetBins ?? 0,
        entrySingleSidedSide: candidate.taDip?.singleSided ?? undefined,
        isRunnerLaunchEntry: false,
      };
    }
    return {
      entryDipOffsetBins: 0,
      entrySingleSidedSide: undefined,
      isRunnerLaunchEntry: true,
    };
  }
  /** Pure execution-plan resolution for a redeploy ENTER (shape + range + dip offset). */
  function resolveRedeployExecutionPlan(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): RedeployExecutionPlan {
    const { candidate } = ctx;
    // Same entry-shape / range-width resolution the in-slot tail uses.
    const entryStrategySpec = rt.resolveRedeployStrategySpec(candidate);
    const entryRangeHalfWidth = resolveRangeHalfWidth({
      binStep: candidate.pool.binStep,
      configuredBaseHalfWidth: rt.config.entryRangeHalfWidthBins,
      adaptiveEnabled: rt.config.volatilityAdaptiveRanges,
      volatilityStddev: candidate.volatilityStddev,
      maxFullRangeBins: rt.config.maxRebalanceRangeBins,
      minPriceCoveragePct: rt.config.minRangeHalfWidthPct,
    });
    const dipPlan = rt.resolveRedeployDip(candidate, decision);
    if (dipPlan.isRunnerLaunchEntry) {
      // RUNNER_SELL_LADDER / research lane policy is resolved by the ONE shared
      // geometry kernel: an above-market ask when the sell ladder is applied, a
      // below-market research bid when the paper deep-bid lane is active, and
      // the dip band otherwise. Delegating keeps this dispatcher and the in-slot
      // tail on the same side of the book.
      const geometryResult = resolveRunnerEntryGeometry(
        rt.config,
        candidate.pool.binStep,
        candidate.pool.activeBinId,
        true,
      );
      if (geometryResult?.ok === false) {
        // Infeasible approved band: carry the reason so dispatch skips the
        // redeploy fail-closed. The shape fields below are inert placeholders
        // (never funded) — substituting the normal range would pollute the
        // research book with an entry the lane never approved.
        return {
          entryStrategySpec,
          entryDipOffsetBins: 0,
          entrySingleSidedSide: undefined,
          isRunnerLaunchEntry: true,
          effectiveEntryHalfWidth: entryRangeHalfWidth,
          entryRangeBounds: undefined,
          infeasibleReason: geometryResult.reason,
        };
      }
      if (geometryResult !== null) {
        const geometry = geometryResult.geometry;
        return {
          entryStrategySpec,
          entryDipOffsetBins: geometry.dipOffsetBins,
          entrySingleSidedSide: geometry.singleSidedSide,
          isRunnerLaunchEntry: true,
          effectiveEntryHalfWidth: geometry.halfWidthBins ?? entryRangeHalfWidth,
          entryRangeBounds: geometry.bounds ?? undefined,
        };
      }
    }
    return {
      entryStrategySpec,
      entryDipOffsetBins: dipPlan.entryDipOffsetBins,
      entrySingleSidedSide: dipPlan.entrySingleSidedSide,
      isRunnerLaunchEntry: dipPlan.isRunnerLaunchEntry,
      effectiveEntryHalfWidth: entryRangeHalfWidth,
      entryRangeBounds: undefined,
    };
  }
  // ─── Idle-redeploy ENTER quality gates ─────────────────────────────────────
  //
  // The in-slot ENTER tail runs sibling-route, dynamic-fee and bin-crowding
  // gates; the redeploy pass dispatches its OWN (wider) ENTER after that tail
  // already ran for the pool. Re-running them here on the FINAL redeploy plan
  // is what keeps a gate-blocked entry from spending idle capital through the
  // side door (the Codex P2 / CodeRabbit major finding).

  /** Valued bins for the crowding screen from the candidate's cycle bin array. */
  function resolveRedeployValuedBins(
    candidate: IdleRedeployCandidate,
  ): Effect.Effect<ReadonlyArray<ValuedBinUsd> | null, never> {
    const binArray = candidate.binArray;
    if (binArray === null || binArray.reservesKnown === false || binArray.bins.length === 0) {
      return Effect.succeed(null);
    }
    const priceX = positivePriceOrNull(candidate.pool.tokenXPriceUsd);
    const priceY = poolQuotePriceUsd(candidate.pool);
    if (priceX === null || priceY === null) return Effect.succeed(null);
    return Effect.gen(function* () {
      const decX = yield* rt.adapter
        .getTokenDecimals(candidate.pool.tokenX)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const decY = yield* rt.adapter
        .getTokenDecimals(candidate.pool.tokenY)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return valueBinsUsd({
        bins: binArray.bins,
        tokenXPriceUsd: priceX,
        tokenYPriceUsd: priceY,
        tokenXDecimals: decX,
        tokenYDecimals: decY,
      });
    });
  }
  /** Paper ladder split the redeploy dispatch would fund (mirrors `paperLadderPlan`). */
  function redeployPaperLadderSplit(
    candidate: IdleRedeployCandidate,
    sizeUsd: number,
    plan: RedeployExecutionPlan,
  ): PaperLadderSplit | null {
    if (rt.config.paperTrading !== true) return null;
    if (plan.entryRangeBounds !== undefined) return null;
    const poolPositions = positionsForPool(rt.trackedPositions, candidate.poolAddress);
    const liveExited = poolPositions.some(
      (p) => p.paperExitedAt != null && p.positionPubKey != null,
    );
    return resolvePaperLadderSplit({
      eligible:
        rt.config.ladderEnabled === true &&
        !liveExited &&
        solBidResearchActive(rt.config.solBidResearchEnabled, rt.config.paperTrading) !== true,
      positionSizeUsd: sizeUsd,
      capacityOk:
        rt.trackedPositions.size + 2 <= rt.effectiveMaxOpenPositions() &&
        poolPositions.length + 2 <= (rt.config.maxPositionsPerPool ?? 2),
      halfWidth: plan.effectiveEntryHalfWidth,
      tightMult: rt.config.ladderTightMult,
      wideMult: rt.config.ladderWideMult,
      minLegUsd:
        rt.capitalPolicyFor(rt.paperCashUsd + rt.paperRentLockedUsd + rt.lastWalletBalanceUsd)
          .minTicketUsd ?? undefined,
    });
  }
  /** Audit + warning-memory skip for a redeploy blocked by an ENTER quality gate. */
  function skipRedeployQualityGate(
    ctx: RedeployCandidateContext,
    reason: string,
    memoryContent: string,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      yield* rt.recordRedeploySkip(ctx.candidate, ctx.cycleId, reason, reason);
      yield* rt.memory
        .upsert({
          category: "warning",
          content: memoryContent,
          poolAddress: ctx.candidate.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      idleRedeployLogger.info("Idle redeploy blocked by an ENTER quality gate", {
        pool: ctx.candidate.poolAddress,
        reason,
      });
    });
  }
  /** Sibling route/vamp block for the redeploy plan (null = not blocked). */
  function siblingRedeployBlock(
    ctx: RedeployCandidateContext,
  ): Effect.Effect<string | null, never> {
    const guard = ctx.candidate.siblingGuard;
    if (!guard.skipEnter) return Effect.succeed(null);
    const reason = `[idle-redeploy] [sibling-route] ${guard.reason}`;
    return rt
      .skipRedeployQualityGate(
        ctx,
        reason,
        `Idle redeploy skipped for ${ctx.candidate.poolAddress}: ${reason} (a cheaper-fee sibling dominates the pair route)`,
      )
      .pipe(Effect.as(reason));
  }
  /** Dynamic-fee regime block for the redeploy plan (null = not blocked). */
  function dynamicFeeRedeployBlock(
    ctx: RedeployCandidateContext,
  ): Effect.Effect<string | null, never> {
    const regime = ctx.candidate.dynamicFeeRegime;
    if (!regime.blockEnter) return Effect.succeed(null);
    const reason = `[idle-redeploy] [dynamic-fee] ${regime.enterBlockReason ?? regime.reason}`;
    return rt
      .skipRedeployQualityGate(
        ctx,
        reason,
        `Idle redeploy skipped for ${ctx.candidate.poolAddress}: ${reason} — entry economics would ride a transient fee spike or a dead fee regime.`,
      )
      .pipe(Effect.as(reason));
  }
  /** Bin-crowding block on the FINAL redeploy legs (null = not blocked). */
  function crowdingRedeployBlock(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
    plan: RedeployExecutionPlan,
  ): Effect.Effect<string | null, never> {
    return Effect.gen(function* () {
      if (rt.config.binCrowdingEnabled !== true) return null;
      const sizeUsd = decision.positionSizeUsd;
      if (sizeUsd === undefined || !(sizeUsd > 0)) return null;
      const { candidate } = ctx;
      const valuedBins = yield* rt.resolveRedeployValuedBins(candidate);
      const ladderSplit = rt.redeployPaperLadderSplit(candidate, sizeUsd, plan);
      const blocker = firstCrowdingBlocker({
        legs: crowdingLegsForExecutionPlan({
          bounds: plan.entryRangeBounds,
          dipOffsetBins: plan.entryDipOffsetBins,
          halfWidthBins: plan.effectiveEntryHalfWidth,
          positionSizeUsd: sizeUsd,
          ladderSplit,
          strategy: rt.strategy,
          pool: candidate.pool,
        }),
        valuedBins,
        config: rt.config,
        activeBinId: candidate.pool.activeBinId,
        coverageLowerBinId: candidate.binArray?.lowerBinId ?? null,
        coverageUpperBinId: candidate.binArray?.upperBinId ?? null,
      });
      if (blocker === null) return null;
      const legLabel = ladderSplit === null ? "" : ` ${blocker.label} leg`;
      const reason = `[idle-redeploy] [bin-crowding]${legLabel} ${blocker.reason}`;
      yield* rt.skipRedeployQualityGate(
        ctx,
        reason,
        `Idle redeploy skipped for ${candidate.poolAddress}: ${reason} (${binCrowdingMetricsSummary(blocker.metrics)}) — incumbents already hold the bins this range would occupy.`,
      );
      return reason;
    });
  }
  /**
   * Re-run the ENTER quality gates on the FINAL idle-redeploy plan (size, legs
   * and shape resolved by the same dispatch that will execute). Returns the
   * skip reason when blocked, else null. Fail-open on unknown inputs is
   * inherited from each gate (bin coverage unknown → crowding passes).
   */
  function checkRedeployQualityGates(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
    plan: RedeployExecutionPlan,
  ): Effect.Effect<string | null, never> {
    if (decision.action !== "ENTER") return Effect.succeed(null);
    return Effect.gen(function* () {
      const sibling = yield* rt.siblingRedeployBlock(ctx);
      if (sibling !== null) return sibling;
      const dynamicFee = yield* rt.dynamicFeeRedeployBlock(ctx);
      if (dynamicFee !== null) return dynamicFee;
      return yield* rt.crowdingRedeployBlock(ctx, decision, plan);
    });
  }
  function redeployRangeWidthRejectReason(
    candidate: IdleRedeployCandidate,
    decision: AgentDecision,
    effectiveEntryHalfWidth: number,
  ): string | null {
    if (decision.positionMode === "launch" || decision.positionMode === "hot-window") return null;
    const gate = rangeWidthGateCheck({
      binStep: candidate.pool.binStep,
      halfWidthBins: effectiveEntryHalfWidth,
      minRangeHalfWidthPct: rt.config.minRangeHalfWidthPct,
    });
    return gate.ok
      ? null
      : (gate.reason ??
          `[range-width] resolved half-width ${effectiveEntryHalfWidth} bins below MIN_RANGE_HALF_WIDTH_PCT ${rt.config.minRangeHalfWidthPct}% — idle redeploy skipped`);
  }
  /**
   * Infeasible approved runner band (paper SOL deep-bid research): skip the
   * redeploy fail-closed (audited + warning memory, never an execution
   * failure) instead of funding the normal range carried by the inert plan
   * placeholders. True when the redeploy was blocked.
   */
  function checkRedeploySolBidBand(
    ctx: RedeployCandidateContext,
    plan: RedeployExecutionPlan,
  ): Effect.Effect<boolean, never> {
    return Effect.gen(function* () {
      if (plan.infeasibleReason == null) return false;
      const reason = `[idle-redeploy] ${plan.infeasibleReason} — ENTER skipped (requested SOL-bid research band is infeasible; refusing to fund the normal entry range)`;
      yield* rt.skipRedeployQualityGate(
        ctx,
        reason,
        `Idle redeploy skipped for ${ctx.candidate.poolAddress}: ${reason} — the approved research band cannot be funded as specified.`,
      );
      return true;
    });
  }
  /**
   * Version policy enter-only halt for the idle-redeploy ENTER path (normal
   * in-slot ENTERs share `prepareEnterExecution`). Capacity-style skip:
   * audited `[version-gate]` decision + warning memory, never an execution
   * failure/backoff, never a process exit, never blocks EXIT/REBALANCE/etc.
   */
  function checkRedeployVersionPolicy(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
  ): Effect.Effect<boolean, never> {
    return Effect.gen(function* () {
      if (decision.action !== "ENTER") return false;
      const evaluation = yield* resolveStoredVersionPolicy(rt.config, rt.db, Date.now());
      if (!versionPolicyBlocksAction(decision.action, evaluation)) {
        if (evaluation.status === "grace" && evaluation.graceEndsAtMs !== null) {
          decision.reasoning += ` [version-gate] grace window active until ${new Date(evaluation.graceEndsAtMs).toISOString()} (minSupported ${evaluation.policy?.minSupported ?? "unknown"}); ENTER allowed`;
        }
        return false;
      }
      const reason = `[version-gate] ${evaluation.reason ?? "version policy halts new ENTERs"} — redeploy ENTER skipped (enter-only halt; EXIT/REBALANCE/settlements/claims/reconcile continue normally; not an execution failure)`;
      idleRedeployLogger.warn("Idle redeploy skipped by version gate", {
        pool: ctx.candidate.poolAddress,
        reason: evaluation.reason,
      });
      yield* rt.recordRedeploySkip(ctx.candidate, ctx.cycleId, reason, reason);
      yield* rt.memory
        .upsert({
          category: "warning",
          content: `Idle redeploy skipped for ${ctx.candidate.poolAddress}: ${reason}`,
          poolAddress: ctx.candidate.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      return true;
    });
  }
  function dispatchRedeployExecution(
    ctx: RedeployCandidateContext,
    decision: AgentDecision,
    signalTimestamp: number,
    signalSnapshotId: number | null,
  ): Effect.Effect<RedeployDispatchOutcome, never, EntryPrepService> {
    const { candidate } = ctx;
    // oxlint-disable-next-line complexity -- ordered redeploy dispatch: version and SOL-bid band gates, width/quality gates, then paper/live execution.
    return Effect.gen(function* () {
      const versionBlocked = yield* checkRedeployVersionPolicy(ctx, decision);
      if (versionBlocked) {
        return {
          verdict: "next",
          executed: false,
          executionError: undefined,
          positionIds: [],
          pendingVerification: false,
        };
      }
      const plan = rt.resolveRedeployExecutionPlan(ctx, decision);
      const bandBlocked = yield* checkRedeploySolBidBand(ctx, plan);
      if (bandBlocked) {
        return {
          verdict: "next",
          executed: false,
          executionError: undefined,
          positionIds: [],
          pendingVerification: false,
        };
      }
      const widthReject = rt.redeployRangeWidthRejectReason(
        candidate,
        decision,
        plan.effectiveEntryHalfWidth,
      );
      if (widthReject !== null) {
        yield* rt.recordRedeploySkip(candidate, ctx.cycleId, widthReject, widthReject);
        return {
          verdict: "next",
          executed: false,
          executionError: undefined,
          positionIds: [],
          pendingVerification: false,
        };
      }
      // ENTER quality-gate parity with the in-slot tail: the pass dispatches a
      // WIDER ticket than the in-slot screen saw, so the sibling, dynamic-fee
      // and crowding gates run again on this final plan before any capital moves.
      const qualityGateReason = yield* rt.checkRedeployQualityGates(ctx, decision, plan);
      if (qualityGateReason !== null) {
        return {
          verdict: "next",
          executed: false,
          executionError: undefined,
          positionIds: [],
          pendingVerification: false,
        };
      }
      const snapshotId = signalSnapshotId ?? undefined;
      let executed = false;
      let executionError: string | undefined = undefined;
      let positionIds: readonly string[] | undefined;
      if (rt.config.paperTrading) {
        const paperResult = yield* executePaper(
          {
            ...rt.paperCostDispatchDeps(),
            db: rt.db,
            trackedPositions: rt.trackedPositions,
            strategy: rt.strategy,
            entryStrategySpec: plan.entryStrategySpec,
            entryRangeHalfWidth: plan.effectiveEntryHalfWidth,
            entryRangeBounds: plan.entryRangeBounds,
            entryDipOffsetBins: plan.entryDipOffsetBins,
            entrySingleSidedSide: plan.entrySingleSidedSide,
            launchRunner: plan.isRunnerLaunchEntry,
            ladderEnabled: rt.config.ladderEnabled ?? false,
            ladderTightMult: rt.config.ladderTightMult ?? 0.6,
            ladderWideMult: rt.config.ladderWideMult ?? 1.6,
            paperLadderMinLegUsd: rt.capitalMinTicketUsd(),
            maxOpenPositions: rt.effectiveMaxOpenPositions(),
            maxPositionsPerPool: rt.config.maxPositionsPerPool,
            ...rt.runnerDispatchDeps(decision.poolAddress),
            ...rt.paperCostDispatchDeps(),
            ...rt.rugDispatchDeps(),
          },
          decision,
          candidate.pool,
          signalTimestamp,
          snapshotId,
        );
        executed = paperResult.executed;
        executionError = paperResult.error;
        positionIds = paperResult.positionIds;
      } else if (rt.config.autonomousTokenMode === "shadow") {
        // Shadow mode is no-send for live execution — the redeploy has no HOLD
        // execution path, so the shadow-skipped redeploy is a recorded skip.
        idleRedeployLogger.info("Shadow mode: idle redeploy skipped (no-send)", {
          pool: candidate.poolAddress,
        });
        yield* rt.recordRedeploySkip(
          candidate,
          ctx.cycleId,
          "[idle-redeploy] skipped — AUTONOMOUS_TOKEN_MODE=shadow blocks live execution (no-send)",
          "[idle-redeploy] shadow mode is no-send for live entries",
        );
        return {
          verdict: "next",
          executed: false,
          executionError: undefined,
          positionIds: [],
          pendingVerification: false,
        };
      } else {
        // The live path runs the unchanged paper-validation gate first, then
        // the batch SOL reserve gate, execution, and post-tx refresh.
        function dispatchRedeployLive(): Effect.Effect<
          RedeployDispatchOutcome,
          never,
          EntryPrepService
        > {
          // oxlint-disable-next-line complexity -- linear live-redeploy path: validation → SOL gates → execution → pending verification → post-tx refresh/budget.
          return Effect.gen(function* () {
            let executed = false;
            let executionError: string | undefined = undefined;
            let positionIds: readonly string[] | undefined;
            let pendingVerification = false;
            // The live path runs the unchanged paper-validation gate first.
            const paperDays = yield* rt.readPaperDays;
            const validation = evaluatePaperValidation({
              paperTrading: false,
              paperDaysAccumulated: paperDays,
              minDays: rt.config.paperValidationMinDays,
              enforce: rt.config.paperValidationEnforce,
            });
            if (!validation.approved) {
              idleRedeployLogger.warn("Idle redeploy blocked by paper-validation gate", {
                pool: candidate.poolAddress,
                reason: validation.reason,
              });
              yield* rt.recordRedeploySkip(
                candidate,
                ctx.cycleId,
                `[idle-redeploy] [paper-validation] ${validation.reason}`,
                validation.reason,
              );
              return {
                verdict: "done",
                executed: false,
                executionError: undefined,
                positionIds: [],
                pendingVerification: false,
              };
            }
            // Issue #170: the same batch wallet-reserve gate as the in-slot ENTER
            // path — shrink to the free SOL when the widened size does not fit,
            // else skip capacity-limited; the next cycle re-evaluates.
            if (rt.solFundedEntryMode && decision.positionSizeUsd !== undefined) {
              const gate = planRedeploySolGate({
                requestedSizeUsd: decision.positionSizeUsd,
                normalEntrySizeUsd: candidate.normalEntrySizeUsd,
                budgetKnown: rt.entrySolBudgetKnown,
                freeSolLamports: rt.entrySolBudgetLamports,
                solPriceUsd: rt.entrySolPriceUsd,
                poolHasSolLeg: hasNativeSolLeg(candidate.pool),
                minSizeUsd: rt.minEntrySizeUsdFor(ctx.portfolioValueUsd),
                minEntryLamports: rt.solMinEntryLamports,
                wrapBufferLamports: rt.solWrapBufferLamports,
              });
              if (gate.kind === "skip") {
                idleRedeployLogger.info("Idle redeploy blocked by the wallet SOL reserve", {
                  pool: candidate.poolAddress,
                  freeSol: rt.entrySolBudgetKnown
                    ? (Number(rt.entrySolBudgetLamports) / 1e9).toFixed(4)
                    : "unknown",
                });
                yield* rt.recordRedeploySkip(
                  candidate,
                  ctx.cycleId,
                  gate.reason,
                  "[idle-redeploy] wallet SOL reserve insufficient",
                );
                yield* finalizeAppliedProposalOrBlock(
                  rt.db,
                  unconsumedBlockedProposalSet(rt),
                  undefined,
                  false,
                  decision.action,
                );
                return {
                  verdict: "next",
                  executed: false,
                  executionError: undefined,
                  positionIds: [],
                  pendingVerification: false,
                };
              }
              if (gate.kind === "resized") {
                idleRedeployLogger.info("Idle redeploy resized to fit free SOL (wallet reserve)", {
                  pool: candidate.poolAddress,
                  resizedSizeUsd: gate.sizeUsd,
                });
                decision.positionSizeUsd = gate.sizeUsd;
              }
              rt.entrySolBudgetLamports -= gate.lamports;
            }
            const entryPrep = yield* EntryPrepService;
            const liveResult = yield* executeLive(
              {
                adapter: rt.adapter,
                strategy: rt.strategy,
                db: rt.db,
                revenueConfigSvc: rt.revenueConfigSvc,
                trackedPositions: rt.trackedPositions,
                entryPrep,
                solPriceUsd: rt.liveCycleSolPriceUsd ?? 0,
                entryStrategySpec: plan.entryStrategySpec,
                entryRangeHalfWidth: plan.effectiveEntryHalfWidth,
                entryRangeBounds: plan.entryRangeBounds,
                entryDipOffsetBins: plan.entryDipOffsetBins,
                entrySingleSidedSide: plan.entrySingleSidedSide,
                launchRunner: plan.isRunnerLaunchEntry,
                reconcileRequestedPools: rt.reconcileRequestedPools,
                memory: rt.memory,
                unpricedExitWarnedPools: rt.unpricedExitWarnedPools,
                ...rt.runnerDispatchDeps(decision.poolAddress),
                ...rt.harvestDispatchDeps(),
                ...rt.liveCostDispatchDeps(),
                ...rt.rugDispatchDeps(),
                ...(rt.autonomousExecution ? { autonomous: rt.autonomousExecution } : undefined),
              },
              decision,
              candidate.pool,
              signalTimestamp,
              snapshotId,
            );
            executed = liveResult.executed;
            executionError = liveResult.error;
            positionIds = liveResult.positionIds;
            if (liveResult.pendingVerification === true) {
              // The ENTER may already exist on-chain: stop further entries and
              // consume the applied proposal instead of leaving it retryable.
              pendingVerification = true;
              rt.liveEntriesBlockedRestOfCycle = true;
            }
            // A live redeploy moved funds out of the wallet: re-read so the rest
            // of the engine sees the post-transaction balance (mirrors the in-slot
            // tail). A failed re-read blocks further entries this cycle.
            if (executed) {
              yield* rt.refreshWalletAfterIdleRedeployEntry(candidate.poolAddress);
            }
            // Issue #170: refresh the batch SOL budget after the live redeploy
            // attempt (executed or failed — a partial prep swap may have spent
            // SOL). Fail closed on read failure.
            if (rt.solFundedEntryMode) {
              rt.entrySolBudgetLamports = yield* rt.adapter.getNativeSolBalance().pipe(
                Effect.map((lamports) => freeEntrySolLamports(lamports, rt.solGasReserveLamports)),
                Effect.catch(() => Effect.succeed(0n)),
              );
              rt.entrySolBudgetKnown = true;
            }
            return {
              verdict: "go",
              executed,
              executionError,
              positionIds,
              pendingVerification,
            };
          });
        }

        return yield* dispatchRedeployLive();
      }
      return {
        verdict: "go",
        executed,
        executionError,
        positionIds,
        pendingVerification: false,
      } as const;
    });
  }
  // Post-execution bookkeeping: entry-failure backoff, proposal finalization,
  // execution counters, and the dispatch audit record.
  function finalizeRedeployOutcome(
    ctx: RedeployCandidateContext,
    cycle: AgentCycle,
    decision: AgentDecision,
    riskResult: RiskResult,
    appliedProposalId: string | undefined,
    executed: boolean,
    executionError: string | undefined,
    positionIds: readonly string[] | undefined,
    pendingVerification: boolean,
  ): Effect.Effect<void, never> {
    const { candidate } = ctx;
    // oxlint-disable-next-line complexity -- ordered post-execution bookkeeping across backoff/proposal/counters/audit/linkage.
    return Effect.gen(function* () {
      if (isEntryFundingConditionError(executionError)) {
        const backoff = nextEntryFailureBackoff(rt.entryFailureBackoff.get(candidate.poolAddress));
        setBoundedMap(
          rt.entryFailureBackoff,
          candidate.poolAddress,
          backoff,
          MAX_ENTRY_BACKOFF_ENTRIES,
        );
        if (isSwapQuoteFailureError(executionError)) {
          for (const mint of tokenFailureBlockMints({
            tokenX: candidate.pool.tokenX,
            tokenY: candidate.pool.tokenY,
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
      } else if (executed) {
        rt.entryFailureBackoff.delete(candidate.poolAddress);
        for (const mint of tokenFailureBlockMints({
          tokenX: candidate.pool.tokenX,
          tokenY: candidate.pool.tokenY,
          stablecoinMints: rt.config.stablecoinMints,
        })) {
          rt.entryMintBackoff.delete(mint);
        }
        if (rt.autonomousExecution) {
          const autonomousCandidate = [...rt.autonomousCandidates.values()].find(
            (item) => item.poolAddress === candidate.poolAddress && item.state === "eligible",
          );
          if (autonomousCandidate) {
            const enteredCandidate = transitionCandidate(
              autonomousCandidate,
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
          }
        }
      }
      // Consume an approved queued proposal (supervised) once the redeploy
      // outcome is final — same helper the in-slot tail uses. A definite failed
      // execution retains it for retry; a SUBMITTED-but-unresolved ENTER is
      // consumed (it may already exist on-chain; reconcile owns the outcome).
      yield* finalizeAppliedProposalOrBlock(
        rt.db,
        unconsumedBlockedProposalSet(rt),
        appliedProposalId,
        executed,
        decision.action,
        pendingVerification,
      );
      if (executed) {
        cycle.poolsExecuted++;
        rt.recordExecutionOutcome(true);
        rt.sessionEntriesExecuted++;
        idleRedeployLogger.info("Idle capital redeployed", {
          pool: candidate.poolAddress,
          sizeUsd: decision.positionSizeUsd,
          idleCapitalUsd: ctx.idleCapitalUsd,
          paperTrading: rt.config.paperTrading,
        });
      } else if (!(rt.solFundedEntryMode && isEntryFundingConditionError(executionError))) {
        // Issue #170: in SOL-funded mode a redeploy failing on a funding
        // condition is a wallet-capacity outcome — never arms the
        // execution_failures pause (plain live keeps its pause-breaker teeth).
        cycle.poolsFailed++;
        rt.recordExecutionOutcome(false);
      }
      // System One outcome linkage: the redeploy dispatch runs outside the
      // per-pool decision tail, so record the executed ENTER here (sizing
      // verdict null — the by-cycle-pool fallback links this cycle's verdict
      // or the captured cache-hit consult).
      if (executed) {
        yield* rt.recordEnteredPositionForSystemOne({
          cycleId: ctx.cycleId,
          poolAddress: candidate.poolAddress,
          positionIds: positionIds ?? [],
          ladderPairId: undefined,
          sizingVerdictId: null,
        });
      }
      for (const positionId of finalAuditPositionIds(decision, undefined, positionIds ?? [])) {
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: ctx.cycleId,
            poolAddress: candidate.poolAddress,
            action: "ENTER",
            confidence: decision.confidence,
            reasoning: decision.reasoning,
            metrics: candidate.metrics,
            riskResult,
            executed,
            error: executionError,
            paperTrading: rt.config.paperTrading,
            positionId,
          })
          .pipe(Effect.catch(() => Effect.void));
      }
      cycle.decisions.push(decision);
    });
  }
  rt.runIdleRedeployPass = (
    candidates: ReadonlyArray<IdleRedeployCandidate>,
    cycle: AgentCycle,
    executedExitPools: ReadonlySet<string>,
  ): Effect.Effect<void, never, EntryPrepService> =>
    Effect.gen(function* () {
      const cycleId = cycle.cycleId;

      // Idle capital: live = priced SPL wallet holdings (USDC at its
      // dynamic price) + free native SOL (gas-reserve-subtracted) at the
      // live SOL price.
      // SOL-funded mode uses the cycle SOL budget (remaining after in-cycle
      // entries; unknown budget -> SOL portion 0, fail closed); plain live
      // reads native SOL and subtracts the gas reserve. Unknown/failed token
      // or SOL prices contribute 0 (fail closed, never a fabricated idle
      // figure). Paper = the cash ledger after entry debits and exit credits.
      // A failed live holdings read degrades the SPL portion to 0 (fail-open
      // — the cycle never fails; a known SOL budget still counts).
      function readIdlePriceMap(
        mints: ReadonlyArray<string>,
      ): Effect.Effect<Map<string, number>, never> {
        if (mints.length === 0) return Effect.succeed(new Map<string, number>());
        return rt.adapter.getTokenPrices(mints, { useFallback: false }).pipe(
          Effect.map((prices) => {
            const priced = new Map<string, number>();
            for (const mint of mints) {
              const price = usablePrice(prices[mint]);
              if (price !== null) priced.set(mint, price);
            }
            return priced;
          }),
          Effect.catch((err) => {
            idleRedeployLogger.warn(
              "Wallet token price read failed — unpriced idle holdings excluded this cycle",
              { error: String(err) },
            );
            return Effect.succeed(new Map<string, number>());
          }),
        );
      }
      function readFreeNativeSolLamports(): Effect.Effect<bigint, never> {
        if (rt.solFundedEntryMode) {
          // Remaining cycle budget (already gas-reserve-subtracted at cycle
          // top and debited per entry); unknown budget fails closed to 0.
          // The USD price is always fetched live below — never the
          // entry-sizing price.
          return Effect.succeed(rt.entrySolBudgetKnown ? rt.entrySolBudgetLamports : 0n);
        }
        return rt.adapter.getNativeSolBalance().pipe(
          Effect.map((lamports) => freeEntrySolLamports(lamports, rt.solGasReserveLamports)),
          Effect.catch(() => Effect.succeed(0n)),
        );
      }
      function readIdleCapitalUsd(): Effect.Effect<number, never> {
        return Effect.gen(function* () {
          if (rt.config.paperTrading || !rt.adapter.hasWallet()) {
            return Math.max(rt.paperCashUsd, 0);
          }
          const holdings = yield* rt.adapter.getWalletHoldings().pipe(
            Effect.catch((err) => {
              idleRedeployLogger.warn(
                "Wallet SPL holdings read failed — USDC/SPL idle portion excluded this cycle",
                { error: String(err) },
              );
              return Effect.succeed(new Map<string, LiveIdleHolding>());
            }),
          );
          const freeNativeSolLamports = yield* readFreeNativeSolLamports();
          const mints = new Set<string>();
          for (const [mint, holding] of holdings) {
            if (holding.amountAtomic <= 0n) continue;
            mints.add(mint);
          }
          if (freeNativeSolLamports > 0n) mints.add(SOL_MINT);
          const prices = yield* readIdlePriceMap([...mints]);
          return computeLiveIdleCapitalUsd({
            holdings,
            prices,
            freeNativeSolLamports,
          });
        });
      }

      const idleCapitalUsd = yield* readIdleCapitalUsd();

      if (idleCapitalUsd <= rt.config.idleRedeployThresholdUsd) {
        idleRedeployLogger.debug("Idle capital below redeploy threshold", {
          idleCapitalUsd,
          thresholdUsd: rt.config.idleRedeployThresholdUsd,
          candidates: candidates.length,
        });
        return;
      }

      // Fresh portfolio context — positions moved during the pools loop, so
      // the gates measure current state, not the cycle-top capture. Paper
      // equity is liquid cash plus open marks; live equity is the reconciled
      // wallet plus open marks. The cash ledger prevents deployed paper
      // capital from being counted twice.
      const openPositions = Array.from(rt.trackedPositions.values()).map(toRiskPosition);
      const portfolioValueUsd = resolveRedeployPortfolioValueUsd(
        rt.config.paperTrading,
        rt.adapter.hasWallet(),
        rt.paperCashUsd + rt.paperRentLockedUsd,
        rt.lastWalletBalanceUsd,
        openPositions,
      );
      const recentPnlUsd = openPositions.reduce((sum, pos) => sum + pos.unrealizedPnlUsd, 0);

      // Follow-up 3655288395: walk candidates in score order and dispatch the
      // FIRST one that survives every fresh gate. A per-candidate rejection
      // (backoff, allocation headroom, widened-size, overlay, risk) `continue`s
      // to the next candidate with its own audit record; a cycle-global abort
      // (max open positions, size floor, live paper-validation) or a dispatched
      // execution `return`s. At most one redeploy ENTER per cycle.
      const sortedCandidates = [...candidates].sort((a, b) => b.entryScore - a.entryScore);
      function walkRedeployCandidates(): Effect.Effect<void, never, EntryPrepService> {
        return Effect.gen(function* () {
          for (const candidate of sortedCandidates) {
            const cctx: RedeployCandidateContext = {
              candidate,
              cycleId,
              executedExitPools,
              idleCapitalUsd,
              portfolioValueUsd,
              openPositions,
              recentPnlUsd,
              rollingRealizedPnlHalted: cycle.rollingRealizedPnlHalted,
            };
            const eligibility = yield* rt.checkRedeployEligibility(cctx);
            if (eligibility.verdict !== "go") {
              if (eligibility.verdict === "done") return;
              continue;
            }
            const overlay = yield* rt.applyRedeployOverlay(
              cctx,
              rt.buildRedeployDecision(cctx, eligibility.allocation),
            );
            if (overlay.overlaySkip) continue;
            const boosted = yield* rt.applyRedeployCopyBoost(cctx, overlay.decision);
            const gated = yield* rt.evaluateRedeployRisk(cctx, { ...overlay, decision: boosted });
            if (gated.verdict !== "go") continue;
            const sized = yield* rt.checkRedeploySizeAndSnapshot(cctx, gated.decision);
            if (sized.verdict !== "go") continue;
            const outcome = yield* rt.dispatchRedeployExecution(
              cctx,
              gated.decision,
              sized.signalTimestamp,
              sized.signalSnapshotId,
            );
            if (outcome.verdict !== "go") continue;
            yield* rt.finalizeRedeployOutcome(
              cctx,
              cycle,
              gated.decision,
              gated.riskResult,
              overlay.appliedProposalId,
              outcome.executed,
              outcome.executionError,
              outcome.positionIds,
              outcome.pendingVerification,
            );
            // This candidate survived every fresh gate and was dispatched (whether or
            // not the tx landed) — the walk stops here. At most one redeploy ENTER per
            // cycle; a failed execution retries next cycle, not against a sibling.
            return;
          }
        });
      }

      yield* walkRedeployCandidates();
    });
  rt.recordRedeploySkip = recordRedeploySkip;
  rt.checkRedeployEligibility = checkRedeployEligibility;
  rt.buildRedeployDecision = buildRedeployDecision;
  rt.fetchRedeployAgentProposal = fetchRedeployAgentProposal;
  rt.applyRedeployProposalValidation = applyRedeployProposalValidation;
  rt.finishRedeployOverlay = finishRedeployOverlay;
  rt.applyRedeployOverlay = applyRedeployOverlay;
  rt.applyRedeployCopyBoost = applyRedeployCopyBoost;
  rt.evaluateRedeployRisk = evaluateRedeployRisk;
  rt.checkRedeploySizeAndSnapshot = checkRedeploySizeAndSnapshot;
  rt.resolveRedeployStrategySpec = resolveRedeployStrategySpec;
  rt.resolveRedeployDip = resolveRedeployDip;
  rt.resolveRedeployExecutionPlan = resolveRedeployExecutionPlan;
  rt.resolveRedeployValuedBins = resolveRedeployValuedBins;
  rt.redeployPaperLadderSplit = redeployPaperLadderSplit;
  rt.skipRedeployQualityGate = skipRedeployQualityGate;
  rt.siblingRedeployBlock = siblingRedeployBlock;
  rt.dynamicFeeRedeployBlock = dynamicFeeRedeployBlock;
  rt.crowdingRedeployBlock = crowdingRedeployBlock;
  rt.checkRedeployQualityGates = checkRedeployQualityGates;
  rt.redeployRangeWidthRejectReason = redeployRangeWidthRejectReason;
  rt.dispatchRedeployExecution = dispatchRedeployExecution;
  rt.finalizeRedeployOutcome = finalizeRedeployOutcome;
}
