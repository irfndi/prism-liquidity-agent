/**
 * v0.8 opt-in ENTER quality gates (bid band, sibling route, dynamic-fee
 * regime, bin crowding) split out of live-decision-risk.ts.
 */

import * as Effect from "effect/Effect";

import { positionsForPool } from "../execution-helpers.js";
import { evaluatePaperEntryFeeIlMemoryGate } from "./paper-entry-fee-il-memory-gate.js";
import type { CohortFeeIlRow } from "../cohort-fee-il.js";
import { evaluatePaperEntryQualityGate } from "./paper-entry-quality-gate.js";
import { createLogger } from "../logger.js";
import {
  emptyEnterSkipGates,
  evaluateEnterSkipOracle,
  type EnterSkipGate,
} from "../blood-enter-skip.js";
import { resolveBloodOrchestratorEnterSkip } from "./blood-orchestrator-shadow.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  entryDepositModeForSingleSidedSide,
  resolveFundedBinBounds,
} from "../entry-range-guard.js";
import { evaluateNewBinArrayRentKernel } from "../blood-bin-array-rent-kernels.js";
import {
  newBinArrayRentDecision,
  newBinArrayRentGateApplies,
  newBinArrayRentSkipReason,
} from "../entry-bin-array-rent.js";
import { valueBinsUsd } from "../fee-capture.js";
import { effectiveMaxPositionsPerPool } from "../config/derived-policy.js";
import { resolvePaperLadderSplit } from "../paper-ledger.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import { AgentDecision, poolQuotePriceUsd, positivePriceOrNull } from "../types.js";
import {
  binCrowdingMetricsSummary,
  crowdingLegsForExecutionPlan,
  firstCrowdingBlocker,
  isRunnerLaunchEntry,
  resolveEntryGatePlan,
  type GateEntryPlanResult,
} from "./entry-geometry.js";
import {
  finalizeAppliedProposalOrBlock,
  unconsumedBlockedProposalSet,
} from "./proposal-dispatch.js";
import { capitalPolicyFor, effectiveMaxOpenPositions } from "./runtime-capital.js";
import type { ValuedBinUsd } from "../fee-capture.js";
import type { PaperLadderSplit } from "../paper-ledger.js";
import type { CrowdingLeg, GateEntryPlan } from "./entry-geometry.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

const logger = createLogger("EnterQualityGates");

export interface EnterQualityGateContext {
  rt: EnterQualityGateRuntime;
  frame: EnterQualityGateFrame;
  decision: AgentDecision;
  appliedQueuedProposalId: string | undefined;
}

type EnterQualityGateRuntime = Pick<
  LiveProgramRuntime,
  | "config"
  | "strategy"
  | "audit"
  | "memory"
  | "db"
  | "adapter"
  | "trackedPositions"
  | "launchScanPools"
  | "cycleAppliedProposalIds"
  | "unconsumedAppliedProposalIds"
  | "paperCashUsd"
  | "paperRentLockedUsd"
  | "lastWalletBalanceUsd"
  | "entrySolPriceUsd"
  | "liveCycleSolPriceUsd"
  | "solFundedEntryMode"
>;

type EnterQualityGateFrame = Pick<
  LivePoolFrame,
  | "poolAddress"
  | "pool"
  | "cycleId"
  | "metrics"
  | "finalDecisions"
  | "rangeHalfWidth"
  | "bloodEntryKernels"
  | "isMarketRunner"
  | "siblingGuard"
  | "dynamicFeeRegime"
  | "cycleBinArray"
  | "portfolioValueUsd"
>;

/** Geometry the dispatch will use (same resolvers; no drift). */
export function resolveEnterGatePlan(
  ctx: Pick<EnterQualityGateContext, "rt" | "frame" | "decision">,
): GateEntryPlanResult {
  const { rt, frame, decision } = ctx;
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

export function runEnterQualityGates(
  ctx: EnterQualityGateContext,
): Effect.Effect<{ done: boolean } | null, never> {
  const { rt, frame, decision, appliedQueuedProposalId } = ctx;
  return Effect.gen(function* () {
    // ─── v0.8 opt-in ENTER quality gates ─────────────────────────────
    // All three are capacity-style skips (audited + warning memory, no
    // entry-failure backoff, applied proposals retained for retry), and
    // all are ENTER-only by contract: EXIT never consults them.
    // The per-gate firing verdicts are handed to the Blood enter-skip
    // assembly: primary mode applies the Blood verdict
    // (PRISM_BLOOD_ORCHESTRATOR=primary, canary paper only), shadow mode
    // compares it, off leaves the TS verdict. A Blood error or mismatch
    // falls back to the TS verdict with a warning and a counter.
    const firedSkipGates = emptyEnterSkipGates();
    function skipForQualityGate(
      gate: EnterSkipGate,
      reason: string,
      memoryContent: string,
    ): Effect.Effect<{ done: boolean } | null, never> {
      return Effect.gen(function* () {
        firedSkipGates[gate] = true;
        const tsVerdict = evaluateEnterSkipOracle(firedSkipGates);
        const applied = yield* failOpenPromise(
          "cycle.enter-skip-blood-primary",
          () => resolveBloodOrchestratorEnterSkip({ input: firedSkipGates, tsVerdict }),
          () => tsVerdict,
        );
        if (applied.action !== "SKIP") return null;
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
        const planResult = resolveEnterGatePlan({ rt, frame, decision });
        if (planResult.ok) return null;
        const reason = `${planResult.reason} — ENTER skipped (requested below-market bid band is infeasible; refusing to fund the normal entry range)`;
        return yield* skipForQualityGate(
          "sol-bid-band",
          reason,
          `Entry skipped for ${frame.poolAddress}: ${reason} — the approved bid band cannot be funded as specified.`,
        );
      });
    }

    /**
     * Deposit mode for the rent pre-check, or null when the actual mode is
     * unknown (balance-driven manual live entry): the adapter's authoritative
     * pre-signing check still covers that case.
     */
    function knownEntryDepositMode(): {
      readonly forcedSide: "x" | "y" | undefined;
      readonly depositMode: "two-sided" | "single-sided-x" | "single-sided-y";
    } | null {
      const forcedSide =
        decision.entryBelowSpotBidAsk?.forceSingleSided ?? decision.entrySingleSidedSide;
      const modeKnown =
        forcedSide !== undefined || rt.solFundedEntryMode || rt.config.autoSwapEntry === true;
      if (!modeKnown) return null;
      return { forcedSide, depositMode: entryDepositModeForSingleSidedSide(forcedSide) };
    }

    /** Confirmed missing bin arrays for the funded band, or null (unknown/all exist). */
    function readConfirmedNewBinArrays(): Effect.Effect<
      { readonly missingCount: number; readonly indices: readonly number[] } | null,
      never
    > {
      const countMissing = rt.adapter.countMissingBinArrays;
      if (countMissing === undefined) return Effect.succeed(null);
      const deposit = knownEntryDepositMode();
      if (deposit === null) return Effect.succeed(null);
      const planResult = resolveEnterGatePlan({ rt, frame, decision });
      if (!planResult.ok) return Effect.succeed(null);
      return Effect.gen(function* () {
        const funded = yield* failOpenPromise(
          "cycle.entry-bin-array-funded-bounds",
          () =>
            resolveFundedBinBounds(
              planResult.plan.lowerBinId,
              planResult.plan.upperBinId,
              frame.pool.activeBinId,
              deposit.depositMode,
              deposit.forcedSide,
            ),
          () => null,
        );
        if (funded === null || !funded.ok) return null;
        const read = yield* countMissing(
          frame.poolAddress,
          funded.lowerBinId,
          funded.upperBinId,
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (read === null || !read.known || read.missingCount <= 0) return null;
        return { missingCount: read.missingCount, indices: read.indices };
      });
    }

    /** Capacity-style skip row for a confirmed new-array rent abort. */
    function auditNewBinArrayRentSkip(reason: string): Effect.Effect<{ done: boolean }, never> {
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
          .upsert({
            category: "warning",
            content: `Entry skipped for ${frame.poolAddress}: ${reason} (the pool's bin arrays are created by a future LP; this entry pays nothing)`,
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

    /**
     * Hard pre-entry new-bin-array rent abort (live only, default ON).
     *
     * A DLMM bin-array account is shared by the pool; the entry that first
     * covers a 70-bin chunk pays its rent-exempt reserve (~0.0714 SOL) and
     * closing the position never refunds it. The check runs BEFORE entry-prep
     * funding so a confirmed new array costs nothing at all. It only screens
     * entries whose deposit mode is already known (forced single-sided, or
     * autonomous/auto-swap two-sided funding); an unknown balance-driven mode
     * falls through to the adapter's authoritative pre-signing check.
     *
     * Capacity-style skip: audited + warning memory + applied proposal
     * retained for retry, never an execution failure. A read that cannot
     * confirm the accounts fails open. EXIT never reaches this path.
     */
    function checkNewBinArrayRentEnter(): Effect.Effect<{ done: boolean } | null, never> {
      if (!newBinArrayRentGateApplies(decision.action)) return Effect.succeed(null);
      if (rt.config.paperTrading === true) return Effect.succeed(null);
      if (rt.config.entryAbortNewBinArrayRent === false) return Effect.succeed(null);
      return Effect.gen(function* () {
        const read = yield* readConfirmedNewBinArrays();
        if (read === null) return null;
        const solPriceUsd = positivePriceOrNull(rt.liveCycleSolPriceUsd);
        const decisionView = newBinArrayRentDecision({
          enabled: true,
          newBinArrayCount: read.missingCount,
          solPriceUsd,
        });
        const verdict = yield* failOpenPromise(
          "cycle.new-bin-array-rent-blood",
          () =>
            evaluateNewBinArrayRentKernel(
              { enabled: true, newBinArrayCount: decisionView.newBinArrayCount },
              { pool: frame.poolAddress },
            ),
          () => ({ abort: decisionView.abort, rentLamports: decisionView.rentLamports }),
        );
        if (!verdict.abort) return null;
        const reason = newBinArrayRentSkipReason({
          ...decisionView,
          rentLamports: verdict.rentLamports,
          rentSol: verdict.rentLamports / 1_000_000_000,
        });
        logger.warn("Enter skipped — confirmed new non-refundable bin-array rent", {
          pool: frame.poolAddress,
          binArrayIndices: read.indices,
          rentSol: decisionView.rentSol,
          rentUsd: decisionView.rentUsd,
        });
        return yield* auditNewBinArrayRentSkip(reason);
      });
    }

    function checkBinCrowdingEnter(): Effect.Effect<{ done: boolean } | null, never> {
      return Effect.gen(function* () {
        if (decision.action !== "ENTER") return null;
        if (rt.config.binCrowdingEnabled !== true) return null;
        const sizeUsd = decision.positionSizeUsd;
        if (sizeUsd === undefined || !(sizeUsd > 0)) return null;
        const planResult = resolveEnterGatePlan({ rt, frame, decision });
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
          "bin-crowding",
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
          "sibling-route",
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
          "dynamic-fee",
          reason,
          `Entry skipped for ${frame.poolAddress}: ${reason} — entry economics would ride a transient fee spike or a dead fee regime.`,
        );
      });
    }

    function checkPaperEntryQualityGate(): Effect.Effect<{ done: boolean } | null, never> {
      return Effect.gen(function* () {
        if (decision.action !== "ENTER") return null;
        if (rt.config.paperTrading !== true) return null;
        const verdict = evaluatePaperEntryQualityGate({
          paperTrading: rt.config.paperTrading,
          confidence: decision.confidence,
          metrics: frame.metrics,
        });
        if (!verdict.blocked) return null;
        return yield* skipForQualityGate(
          "paper-quality",
          verdict.reason,
          `Entry skipped for ${frame.poolAddress}: ${verdict.reason} — default-off paper-only entry quality gate.`,
        );
      });
    }

    function checkPaperEntryFeeIlMemoryGate(): Effect.Effect<{ done: boolean } | null, never> {
      return Effect.gen(function* () {
        if (decision.action !== "ENTER") return null;
        if (rt.config.paperTrading !== true) return null;
        const memoryEnabled = rt.config.paperEntryFeeIlMemoryEnabled === true;
        const coverageEnabled = rt.config.paperEntryFeeIlCoverageEnabled === true;
        if (!memoryEnabled && !coverageEnabled) return null;
        const entryOpenedAt = Date.now();
        const readHistory = (): Effect.Effect<ReadonlyArray<CohortFeeIlRow>, Error> => {
          const projectedRead = rt.db.getPoolClosedFeeIlHistory;
          if (projectedRead !== undefined) {
            return projectedRead(frame.poolAddress, {
              beforeClosedAtMs: entryOpenedAt,
              limit: 200,
            });
          }
          return rt.db.getClosedPositions().pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                positionId: row.positionId,
                poolAddress: row.poolAddress,
                openedAt: row.timestamp,
                closedAt: row.closedAt ?? row.paperExitedAt,
                realizedPnlUsd: row.realizedPnlUsd,
                cumulativeFeesClaimedUsd: row.cumulativeFeesClaimedUsd,
              })),
            ),
          );
        };
        const history = yield* readHistory().pipe(
          Effect.catch((error) => {
            logger.warn(
              "[paper-fee-il-memory] closed-history read failed — ENTER allowed fail-open",
              {
                pool: frame.poolAddress,
                error: error instanceof Error ? error.message : String(error),
              },
            );
            return Effect.succeed(null);
          }),
        );
        if (history === null) return null;
        const verdict = evaluatePaperEntryFeeIlMemoryGate({
          paperTrading: rt.config.paperTrading,
          poolAddress: frame.poolAddress,
          entryOpenedAt,
          history,
          memoryEnabled,
          coverageEnabled,
        });
        if (!verdict.blocked) return null;
        return yield* skipForQualityGate(
          "paper-fee-il-memory",
          verdict.reason,
          `Entry skipped for ${frame.poolAddress}: ${verdict.reason} — default-off paper-only pool fee-vs-IL memory gate.`,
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
    const binArrayRentGate = yield* checkNewBinArrayRentEnter();
    if (binArrayRentGate) return binArrayRentGate;
    const siblingGate = yield* checkSiblingRouteEnter();
    if (siblingGate) return siblingGate;
    const dynamicFeeGate = yield* checkDynamicFeeRegimeEnter();
    if (dynamicFeeGate) return dynamicFeeGate;
    const paperQualityGate = yield* checkPaperEntryQualityGate();
    if (paperQualityGate) return paperQualityGate;
    const paperFeeIlMemoryGate = yield* checkPaperEntryFeeIlMemoryGate();
    if (paperFeeIlMemoryGate) return paperFeeIlMemoryGate;
    const crowdingGate = yield* checkBinCrowdingEnter();
    if (crowdingGate) return crowdingGate;
    const tsSkipVerdict = evaluateEnterSkipOracle(firedSkipGates);
    yield* failOpenPromise(
      "cycle.enter-skip-blood-primary",
      () => resolveBloodOrchestratorEnterSkip({ input: firedSkipGates, tsVerdict: tsSkipVerdict }),
      () => tsSkipVerdict,
    );
    return { done: false };
  });
}
