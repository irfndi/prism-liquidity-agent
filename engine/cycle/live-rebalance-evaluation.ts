/**
 * Per-position REBALANCE/HOLD evaluation helpers (volatility exits, runner
 * chase/relist, redistribution, bidask flip, bonus hold) extracted from
 * program.ts.
 */

import { evaluateBidaskFlip } from "../bidask-flip.js";
import { setBoundedMap } from "../bounded-collections.js";
import { SOL_MINT } from "../constants.js";
import { PositionRecord } from "../db-service.js";
import { classifyOorSide } from "../entry-range-guard.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import { shouldWithholdSingleSidedOorAboveChase } from "../single-sided-oor-exit.js";
import { shouldSkipGenericRebalanceForNormalBidAsk } from "../normal-bidask-lifecycle.js";
import { persistMetadataIfSupported } from "../execution-helpers.js";
import { taggedExitReason } from "../exit-reason.js";
import { underlyingErrorMessage } from "../errors.js";
import { rebalanceIntervalMsForPosition } from "./derived-money-audit.js";
import {
  effectiveMinRebalanceNetBenefitUsd,
  rangeActiveShare,
  resolveEnterDailyFeesUsd,
} from "../fee-capture.js";
import { isStableOrSol } from "../market-gate.js";
import {
  type MakerUnwindForceExitReason,
  type MakerUnwindInput,
  type MakerUnwindOorSide,
  type MakerUnwindVerdict,
} from "../maker-unwind.js";
import { isPositionLossCapBreached } from "../position-loss-cap.js";
import { evaluateMakerUnwindKernel, type ExitKernelDeps } from "./blood-exit-pipeline.js";
import { failOpenPromise } from "../promise-seam.js";
import { rebalanceDirectionOkKernel } from "../blood-policy-kernels.js";
import {
  adjustedRebalanceBenefitCentsKernel,
  rebalanceVerdictKernel,
  type RebalanceVerdict,
} from "../blood-rebalance-force-kernels.js";
import { redistributionDueKernel } from "../blood-policy-gates.js";
import { rangeWidthGateCheck } from "../range-stats.js";
import { DEFAULT_TREMOR_EXIT_MIN_DROPS, TREMOR_EXIT_WINDOW_MS } from "../tremor-exit.js";
import {
  crystallizedIlUsd,
  planRedistribution,
  redistributionAnchorBinId,
} from "../rebalance-policy.js";
import { isLaunchRunnerPosition } from "../launch-position.js";
import { evaluateGasGate } from "../risk-service.js";
import {
  RUNNER_CHASE_UP_EVERY_BINS,
  isProvablyUnfilledSingleSidedY,
  planRunnerChaseUp,
  planRunnerRelistForFacts,
} from "../runner-chase-relist.js";
import {
  solBidFillAnchorKey,
  solBidFillMarkerMatches,
  solBidFillMetadataKey,
} from "../sol-bid-research.js";
import { netBleedInRangeKernel, solBidFillKernel } from "../blood-entry-kernels.js";
import { staleReadHoldReasoning } from "../stale-position-read.js";
import {
  capExitBeforeVolatility,
  resolveEffectiveMaxPositionLossPct,
} from "../position-loss-cap.js";
import {
  estimateRecoveryProbability,
  laneConfidenceFromMetrics,
  recommendBinRangeForVolatility,
  shouldHoldForRecovery,
  type LaneId,
} from "../strategy-service.js";
import { AgentDecision, hasMeasuredFees } from "../types.js";
import { binVolatilityPriceBps, DEFAULT_VOLATILITY_EXIT_PRICE_BPS } from "../volatility-units.js";
import {
  booleanOrNull,
  logger,
  numberOrDefault,
  numberOrNull,
  stringOrNull,
} from "./cycle-support.js";
import { resolveRunnerBandGeometry } from "./entry-geometry.js";
import { resolveFrameValuedBins } from "./active-band-depth.js";
import { evaluateUpwardRebalanceOverextensionGate } from "./upward-rebalance-overextension.js";
import {
  DEFAULT_NET_BLEED_MIN_AGE_MS,
  isNetBleedCandidate,
  netBleedFires,
  resolveNetBleedMinAgeMs,
  resolveRunnerHalfWidth,
  resolveRunnerSizeUsd,
} from "./launch-helpers.js";
import { preservedEntryDistribution } from "./live-rebalance-dispatch.js";

/** Normalized volatility labels for the [vol-gate] audit/log rows. */
async function volatilityExitLabels(
  stddevBins: number,
  binStep: number,
  config: {
    readonly volatilityExitStddev?: number | undefined;
    readonly volatilityExitPriceBps?: number | undefined;
  },
) {
  const priceBps = await binVolatilityPriceBps(stddevBins, binStep);
  const normalizedLabel =
    priceBps === null ? "" : ` ≈ ${priceBps.toFixed(1)} bps @ binStep ${binStep}`;
  const thresholdLabel =
    config.volatilityExitStddev !== undefined
      ? `${config.volatilityExitStddev} bins (legacy override)`
      : `${config.volatilityExitPriceBps ?? DEFAULT_VOLATILITY_EXIT_PRICE_BPS} bps`;
  return { normalizedLabel, thresholdLabel };
}
import { estimatePaperRebalanceBenefit } from "./paper-economics.js";
import {
  bonusStageIsActive,
  computePositionSignedNetDailyPct,
  positionRangeChangedOrOpenedAt,
  rebalanceDailyFeesUsd,
  rebalanceFloorSatisfied,
  resolveFeeDensityPerDay,
  resolvePositionSharePct,
} from "./program-policy.js";
import * as Effect from "effect/Effect";
import type { BidaskFlipFacts } from "../bidask-flip.js";
import type { BonusStageVerdict } from "../bonus-stage.js";
import type { ChaseUpPlan } from "../runner-chase-relist.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { RunnerNetBleed } from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

function resolveRebalanceForwardDailyFeesUsd(frame: LivePoolFrame): number {
  const stable = resolveEnterDailyFeesUsd(
    frame.datapiStats,
    frame.pool.tvlUsd,
    frame.pool.statsSource,
    frame.pool.fees24hUsd,
  );
  if (stable !== null) return stable;
  return hasMeasuredFees(frame.metrics) ? frame.pool.fees24hUsd : 0;
}

function shouldWithholdForceRebalance(
  recoveryProb: number,
  adjustedNetBenefitUsd: number,
  forceThreshold: number,
): boolean {
  // Threshold <= 0 disables the force path entirely: no withhold telemetry
  // for a path that cannot fire.
  if (!Number.isFinite(forceThreshold) || forceThreshold <= 0) return false;
  return recoveryProb <= forceThreshold && adjustedNetBenefitUsd <= 0;
}

function resolveCrystallizationFactor(factor: number | undefined): number {
  return factor ?? 1;
}

function resolveRebalanceDirection(direction: "both" | "up" | "down" | undefined) {
  return direction ?? "both";
}

function resolveSimForwardFeesUsd(sim: {
  readonly netBenefitUsd: number;
  readonly forwardFeesUsd?: number | undefined;
}): number | undefined {
  return sim.forwardFeesUsd;
}

function formatForwardFeesUsd(value: number | undefined): string {
  return (value ?? 0).toFixed(2);
}

// ─── Normal-lane maker-unwind wiring (MAKER_UNWIND_ENABLED, default OFF) ────

/** Policy constants the wiring deliberately does not expose (the oracle owns
 *  them): the Ask band keeps one empty bin above the active bin (never
 *  Ask-at-active), and the net-edge floor / downtrend floor mirror the
 *  `engine/maker-unwind.ts` defaults. */
const MAKER_UNWIND_MIN_EXPECTED_SAVE_BPS = 30;
const MAKER_UNWIND_MAX_DOWNTREND_BPS = -300;
const MAKER_UNWIND_FALLBACK_TAKER_IMPACT_PCT = 0.005;
/** Bound on tracked windows (in-process, pruned on close/recovery). */
const MAKER_UNWIND_MAX_TRACKED_WINDOWS = 1024;

/**
 * Facts for one position's maker-unwind evaluation. Pure inputs only so the
 * wiring is testable without a full runtime/frame graph.
 */
export interface MakerUnwindWiringFacts {
  /** Validated opt-in switch; false = the lane is completely inert. */
  readonly enabled: boolean;
  readonly widthBins: number;
  readonly timeoutMs: number;
  readonly maxLossPct: number;
  readonly poolAddress: string;
  readonly positionId: string;
  /** Lane identity from the position's recorded mode; only "normal" runs. */
  readonly lane: LaneId;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly activeBinId: number;
  readonly binStep: number;
  readonly tokenXMint: string;
  readonly stablecoinMints: ReadonlySet<string>;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  /** Position loss cap (`MAX_POSITION_LOSS_PCT`) for the hard-exit flag. */
  readonly maxPositionLossPct: number;
  /** Net active-bin drift over the lookback edge; × binStep = drift bps. */
  readonly netDriftBins: number;
  /** Modeled taker-swap cost (bps) the maker fill avoids. */
  readonly takerImpactBps: number;
  /** Pool base fee rate in bps (datapi baseFeePct, else the binStep model). */
  readonly baseFeeRateBps: number;
  /** True when the position's repeated-tremor memory is armed (no placement). */
  readonly tremorArmed: boolean;
  /** Modeled relist gas in USD; `relistGasCostKnown=false` blocks placement. */
  readonly relistGasCostUsd: number;
  readonly relistGasCostKnown: boolean;
  readonly unwindStartedAtMs: number | null;
  readonly nowMs: number;
}

export type MakerUnwindWiringVerdict =
  | { readonly action: "disabled" }
  | {
      readonly action: "refused";
      readonly reason: MakerUnwindForceExitReason | "launch-lane" | "tremor-armed";
    }
  | { readonly action: "clear" }
  | {
      readonly action: "place";
      readonly decision: AgentDecision;
      readonly expectedEdgeBps: number;
    }
  | {
      readonly action: "hold";
      readonly decision: AgentDecision;
      readonly remainingMs: number;
    }
  | {
      readonly action: "force-exit";
      readonly reason: "timeout" | "loss-cap" | "downtrend-break";
      readonly decision: AgentDecision;
    };

function makerUnwindLossBps(facts: MakerUnwindWiringFacts): number {
  const pct = facts.maxLossPct;
  const safePct = Number.isFinite(pct) && pct > 0 ? Math.min(pct, 1) : 0.05;
  // Round UP to the next whole bp so a sub-bp loss floor can never widen.
  return -Math.max(1, Math.ceil(safePct * 10_000));
}

function makerUnwindPnlBps(facts: MakerUnwindWiringFacts): number {
  if (!(facts.depositedUsd > 0)) return Number.NaN;
  const pnlUsd =
    facts.currentValueUsd +
    facts.cumulativeFeesClaimedUsd +
    facts.cumulativeRewardsClaimedUsd -
    facts.depositedUsd;
  if (!Number.isFinite(pnlUsd)) return Number.NaN;
  // Floor keeps a marginal loss on the conservative side of the stop.
  return Math.floor((pnlUsd / facts.depositedUsd) * 10_000);
}

function makerUnwindDriftBps(facts: MakerUnwindWiringFacts): number {
  const drift = facts.netDriftBins * facts.binStep;
  return Number.isFinite(drift) ? Math.round(drift) : 0;
}

function makerUnwindTimeoutLabelMs(facts: MakerUnwindWiringFacts): number {
  return Number.isFinite(facts.timeoutMs) ? Math.max(1, Math.floor(facts.timeoutMs)) : 1_800_000;
}

function makerUnwindPlaceDecision(
  facts: MakerUnwindWiringFacts,
  lowerBinId: number,
  upperBinId: number,
  expectedEdgeBps: number,
): AgentDecision {
  const timeoutMin = Math.round(makerUnwindTimeoutLabelMs(facts) / 60_000);
  const lossPct = (-makerUnwindLossBps(facts) / 100).toFixed(2);
  return {
    action: "REBALANCE",
    poolAddress: facts.poolAddress,
    positionId: facts.positionId,
    confidence: 0.9,
    reasoning: `[maker-unwind] ${facts.tokenXMint} Ask BidAsk [${lowerBinId}, ${upperBinId}] above active bin ${facts.activeBinId} — relist acquired Token X as a maker instead of a taker swap (expected save ${expectedEdgeBps} bps; timeout ${timeoutMin}m; loss floor ${lossPct}%)`,
    rebalanceParams: {
      newLowerBinId: lowerBinId,
      newUpperBinId: upperBinId,
      slippageBps: 50,
      strategySpec: "bidask",
      // The Ask band sits wholly above the active bin by design.
      allowOutsideActiveBin: true,
    },
  };
}

function makerUnwindHoldDecision(
  facts: MakerUnwindWiringFacts,
  remainingMs: number,
): AgentDecision {
  return {
    action: "HOLD",
    poolAddress: facts.poolAddress,
    positionId: facts.positionId,
    confidence: 0.6,
    reasoning: `[maker-unwind] Ask window active — ${Math.max(0, Math.ceil(remainingMs / 1_000))}s remaining before the taker fallback; no re-place`,
  };
}

function makerUnwindStopDecision(
  facts: MakerUnwindWiringFacts,
  reason: "timeout" | "loss-cap" | "downtrend-break",
): AgentDecision {
  const base = {
    action: "EXIT" as const,
    poolAddress: facts.poolAddress,
    positionId: facts.positionId,
    confidence: 1,
  };
  if (reason === "timeout") {
    return {
      ...base,
      reasoning: taggedExitReason(
        "maker-unwind-timeout",
        `Ask window reached ${Math.round(makerUnwindTimeoutLabelMs(facts) / 60_000)}m without a fill — taker exit`,
      ),
    };
  }
  if (reason === "loss-cap") {
    return {
      ...base,
      reasoning: taggedExitReason(
        "maker-unwind-stop",
        `loss floor ${(-makerUnwindLossBps(facts) / 100).toFixed(2)}% breached (mark P&L ${(makerUnwindPnlBps(facts) / 100).toFixed(2)}%) — taker exit`,
      ),
    };
  }
  return {
    ...base,
    reasoning: taggedExitReason(
      "maker-unwind-stop",
      `downtrend break: drift ${makerUnwindDriftBps(facts)} bps <= ${MAKER_UNWIND_MAX_DOWNTREND_BPS} bps — taker exit`,
    ),
  };
}

function makerUnwindPositionSizeUsd(facts: MakerUnwindWiringFacts): number {
  const value = facts.currentValueUsd;
  return value > 0 && Number.isFinite(value) ? value : facts.depositedUsd;
}

function makerUnwindInputFor(
  facts: MakerUnwindWiringFacts,
  oorSide: MakerUnwindOorSide,
): MakerUnwindInput {
  return {
    oorSide,
    activeBinId: facts.activeBinId,
    binStep: facts.binStep,
    // An OOR-below position is mechanically all Token X (the band above
    // market sold its quote leg on the way down); in-range/above positions
    // still carry X but are refused by the geometry gate below.
    hasTokenX: true,
    isQuoteStableOrSolX: isStableOrSol(facts.tokenXMint, facts.stablecoinMints),
    positionSizeUsd: makerUnwindPositionSizeUsd(facts),
    unrealizedPnlBps: makerUnwindPnlBps(facts),
    recentDriftBps: makerUnwindDriftBps(facts),
    estimatedTakerImpactBps: facts.takerImpactBps,
    baseFeeRateBps: facts.baseFeeRateBps,
    relistGasCostUsd: facts.relistGasCostUsd,
    unwindStartedAtMs: facts.unwindStartedAtMs,
    nowMs: facts.nowMs,
    lossCapBreached: isPositionLossCapBreached({
      depositedUsd: facts.depositedUsd,
      currentValueUsd: facts.currentValueUsd,
      cumulativeFeesClaimedUsd: facts.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: facts.cumulativeRewardsClaimedUsd,
      maxLossPct: facts.maxPositionLossPct,
    }),
  };
}

function makerUnwindPolicyConfig(facts: MakerUnwindWiringFacts) {
  // The local return type is intentionally structural: the oracle's
  // MakerUnwindConfig export is the same shape.
  return {
    enabled: true,
    widthBins: Math.max(2, Math.floor(facts.widthBins)),
    maxTimeoutMs: makerUnwindTimeoutLabelMs(facts),
    maxLossBps: makerUnwindLossBps(facts),
    minExpectedSaveBps: MAKER_UNWIND_MIN_EXPECTED_SAVE_BPS,
    maxDowntrendBps: MAKER_UNWIND_MAX_DOWNTREND_BPS,
  };
}

function isMakerUnwindSovereignStop(
  reason: string,
): reason is "timeout" | "loss-cap" | "downtrend-break" {
  return reason === "timeout" || reason === "loss-cap" || reason === "downtrend-break";
}

function activeMakerUnwindVerdict(
  facts: MakerUnwindWiringFacts,
  verdict: MakerUnwindVerdict,
): MakerUnwindWiringVerdict {
  if (verdict.action === "hold-maker-unwind") {
    return {
      action: "hold",
      remainingMs: verdict.remainingMs,
      decision: makerUnwindHoldDecision(facts, verdict.remainingMs),
    };
  }
  if (verdict.action === "force-taker-exit" && isMakerUnwindSovereignStop(verdict.reason)) {
    return {
      action: "force-exit",
      reason: verdict.reason,
      decision: makerUnwindStopDecision(facts, verdict.reason),
    };
  }
  // Premise lost (quote X / empty X leg / invalid input): drop the window and
  // let normal lane logic resume instead of holding a dead state.
  return { action: "clear" };
}

function placementMakerUnwindVerdict(
  facts: MakerUnwindWiringFacts,
  verdict: MakerUnwindVerdict,
): MakerUnwindWiringVerdict {
  if (verdict.action === "place-maker-unwind") {
    return {
      action: "place",
      expectedEdgeBps: verdict.expectedEdgeBps,
      decision: makerUnwindPlaceDecision(
        facts,
        verdict.lowerBinId,
        verdict.upperBinId,
        verdict.expectedEdgeBps,
      ),
    };
  }
  return {
    action: "refused",
    reason: verdict.action === "force-taker-exit" ? verdict.reason : "invalid-input",
  };
}

async function makerUnwindPolicyVerdict(
  facts: MakerUnwindWiringFacts,
  oorSide: MakerUnwindOorSide,
  deps: ExitKernelDeps,
): Promise<MakerUnwindVerdict> {
  return evaluateMakerUnwindKernel(
    makerUnwindInputFor(facts, oorSide),
    makerUnwindPolicyConfig(facts),
    deps,
  );
}

/**
 * Evaluate the opt-in normal-lane maker-unwind for one position.
 *
 * EXIT supremacy is structural: the phase-1 deterministic exits (loss cap,
 * tremor, IL dominance, W15 depeg/drain, TVL, age) run BEFORE this wiring and
 * the phase-2 evaluation skips any position already decided this cycle. This
 * function only ever emits the policy's own taker-exit fallbacks while a
 * window is active.
 *
 * The Blood `maker-unwind` kernel is the primary and only computation (Phase 4
 * batch 8). An unavailable or malformed Blood result fails safe through the
 * kernel wrapper as `force-taker-exit invalid-input`, so no placement or active
 * hold is synthesized from a missing verdict.
 */
export async function evaluateMakerUnwindWiring(
  facts: MakerUnwindWiringFacts,
  deps: ExitKernelDeps = {},
): Promise<MakerUnwindWiringVerdict> {
  if (facts.enabled !== true) return { action: "disabled" };
  if (facts.lane !== "normal") return { action: "refused", reason: "launch-lane" };
  const active = facts.unwindStartedAtMs !== null;
  const oorSide = classifyOorSide(facts.lowerBinId, facts.upperBinId, facts.activeBinId) ?? "in";
  if (active) {
    // Recovery invalidates the window premise (the Ask filled or price left
    // the band): drop the tracker so normal lane logic resumes.
    if (oorSide !== "below") return { action: "clear" };
    return activeMakerUnwindVerdict(facts, await makerUnwindPolicyVerdict(facts, oorSide, deps));
  }
  if (oorSide !== "below") return { action: "refused", reason: "not-oor-below" };
  // A tremor-armed position is still in a flash-dump/bounce sequence: the
  // tremor exit owns it, so never relist it as a waiting Ask.
  if (facts.tremorArmed === true) return { action: "refused", reason: "tremor-armed" };
  // A price outage cannot price the relist gas; placement fails closed. An
  // ACTIVE window still evaluates (timeout/loss/downtrend need no SOL price).
  if (facts.relistGasCostKnown !== true) return { action: "refused", reason: "invalid-input" };
  return placementMakerUnwindVerdict(facts, await makerUnwindPolicyVerdict(facts, oorSide, deps));
}

function makerUnwindBaseFeeRateBps(frame: LivePoolFrame): number {
  const baseFeePct = frame.pool.baseFeePct;
  if (baseFeePct != null && Number.isFinite(baseFeePct) && baseFeePct > 0) {
    return Math.round(baseFeePct * 100);
  }
  return 25 + frame.pool.binStep;
}

function makerUnwindTakerImpactBps(config: LiveProgramRuntime["config"]): number {
  const pct = config.runnerSwapCostPct;
  const safePct = Number.isFinite(pct) && pct >= 0 ? pct : MAKER_UNWIND_FALLBACK_TAKER_IMPACT_PCT;
  return Math.max(0, Math.round(safePct * 10_000));
}

function makerUnwindRelistGasFacts(rt: LiveProgramRuntime, solPriceUsd: number) {
  const gasSol = rt.config.rebalanceGasCostSol;
  const gasCostSol = Number.isFinite(gasSol) && gasSol >= 0 ? gasSol : 0;
  return { relistGasCostUsd: gasCostSol * solPriceUsd, relistGasCostKnown: solPriceUsd > 0 };
}

/**
 * True when the position's repeated-tremor memory is ARMED (fresh dip count at
 * the configured floor, or a fresh severe dip). Placement is refused — the
 * `[tremor-exit]` gate owns a flashing-knife position.
 */
function tremorArmedForPosition(rt: LiveProgramRuntime, positionId: string): boolean {
  const minDrops = rt.config.tremorExitMinDrops ?? DEFAULT_TREMOR_EXIT_MIN_DROPS;
  if (!Number.isFinite(minDrops) || minDrops <= 0) return false;
  const state = rt.tremorTracker.get(positionId);
  if (state === undefined) return false;
  const now = Date.now();
  const severeFresh =
    state.severeHitAtMs !== null && now - state.severeHitAtMs <= TREMOR_EXIT_WINDOW_MS;
  if (severeFresh) return true;
  const freshDrops = state.tremorTimestampsMs.filter(
    (timestampMs) => now - timestampMs <= TREMOR_EXIT_WINDOW_MS,
  ).length;
  return freshDrops >= Math.min(Math.floor(minDrops), 10);
}

/**
 * Build a position's maker-unwind facts from the live cycle context. Every
 * field is a pure read of already-fetched cycle state (no extra RPC).
 */
export function makerUnwindFactsForPosition(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  pos: PositionRecord,
  nowMs: number,
): MakerUnwindWiringFacts {
  const solPriceUsd = resolveCycleSolPriceUsd({
    paperTrading: rt.config.paperTrading,
    entrySolPriceUsd: rt.entrySolPriceUsd,
    liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
    paperFallbackSolPriceUsd: rt.config.solPriceUsd,
  });
  const gasFacts = makerUnwindRelistGasFacts(rt, solPriceUsd);
  return {
    enabled: rt.config.makerUnwindEnabled === true,
    widthBins: rt.config.makerUnwindWidthBins ?? 6,
    timeoutMs: rt.config.makerUnwindTimeoutMs ?? 1_800_000,
    maxLossPct: rt.config.makerUnwindMaxLossPct ?? 0.05,
    poolAddress: frame.poolAddress,
    positionId: pos.positionId,
    lane: rt.laneIdOf(pos.positionMode),
    lowerBinId: pos.lowerBinId,
    upperBinId: pos.upperBinId,
    activeBinId: frame.pool.activeBinId,
    binStep: frame.pool.binStep,
    tokenXMint: frame.pool.tokenX,
    stablecoinMints: rt.config.stablecoinMints ?? new Set<string>(),
    depositedUsd: pos.depositedUsd,
    currentValueUsd: pos.currentValueUsd,
    cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
    cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
    maxPositionLossPct: resolveEffectiveMaxPositionLossPct(rt.config, pos),
    netDriftBins: frame.netDriftBins,
    takerImpactBps: makerUnwindTakerImpactBps(rt.config),
    baseFeeRateBps: makerUnwindBaseFeeRateBps(frame),
    tremorArmed: tremorArmedForPosition(rt, pos.positionId),
    relistGasCostUsd: gasFacts.relistGasCostUsd,
    relistGasCostKnown: gasFacts.relistGasCostKnown,
    unwindStartedAtMs: rt.makerUnwindStartedAtMs?.get(pos.positionId) ?? null,
    nowMs,
  };
}

/** In-process maker-unwind tracker, lazily created for fixtures. */
function makerUnwindTracker(rt: LiveProgramRuntime): Map<string, number> {
  const existing = rt.makerUnwindStartedAtMs;
  if (existing !== undefined) return existing;
  const created = new Map<string, number>();
  rt.makerUnwindStartedAtMs = created;
  return created;
}

export function installRebalanceEvaluationHelpers(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): void {
  function maybeRecordForceRebalanceWithheld(
    pos: PositionRecord,
    recoveryProb: number,
    adjustedNetBenefitUsd: number,
    decision: AgentDecision | null,
  ): Effect.Effect<void, never> {
    if (
      decision !== null ||
      !shouldWithholdForceRebalance(
        recoveryProb,
        adjustedNetBenefitUsd,
        rt.config.oorRecoveryForceRebalanceThreshold,
      )
    ) {
      return Effect.void;
    }
    const reason = `[recovery-gate] force-rebalance withheld — probability ${recoveryProb.toFixed(2)} <= ${rt.config.oorRecoveryForceRebalanceThreshold} but forward carry $${adjustedNetBenefitUsd.toFixed(2)} <= $0 (negative-EV recenter skipped)`;
    logger.info(reason, { pool: frame.poolAddress, position: pos.positionId });
    return rt.audit
      .recordDecision({
        timestamp: Date.now(),
        cycleId: frame.cycleId,
        poolAddress: frame.poolAddress,
        action: "HOLD",
        confidence: recoveryProb,
        reasoning: reason,
        metrics: frame.metrics,
        riskResult: { approved: false, reason },
        executed: false,
        paperTrading: rt.config.paperTrading,
        positionId: pos.positionId,
      })
      .pipe(Effect.catch(() => Effect.void));
  }
  function evaluateRunnerNetBleed(
    pos: PositionRecord,
    positionHalfWidth: number,
  ): Effect.Effect<RunnerNetBleed, never> {
    return Effect.gen(function* () {
      // Cost-aware runner guard ("no bleeds at all"): the launch lifecycle owns
      // a runner's timebox / volume-decay / drawdown exits, but NONE of those
      // name the churn cost of a volatile pool — a runner can sit in-range,
      // accrue fees, and still net-negative once OOR-exit swap cost + realized
      // IL are charged. Exit only genuine negative carry from a realized
      // in-range position; RUNNER_NET_FLOOR_PCT applies to ENTER/rotation only.
      // Age grace: cap at 15m so a fresh dip-entry runner is never churn-killed
      // at 2m, while honoring a shorter explicit maturity (0 in tests).
      const minObsMs = resolveNetBleedMinAgeMs(
        rt.config.minYieldExitAgeMs,
        DEFAULT_NET_BLEED_MIN_AGE_MS,
      );
      const positionAgeMs = Date.now() - pos.timestamp;
      const measured = hasMeasuredFees(frame.metrics);
      const candidate = isNetBleedCandidate(
        pos.launchRunner,
        pos.positionMode,
        rt.config.marketScanRunnerEnabled,
        measured,
        pos.currentValueUsd,
        pos.depositedUsd,
        positionAgeMs,
        minObsMs,
      );
      if (!candidate) return { bleed: false, reason: "" };
      // Above-range (active > upper: unfilled dip bid / round-tripped SOL) has
      // $0 IL and $0 fee bleed and is owned by chase-up/relist + launch exits;
      // below-range (active < lower: 100% X) is directional risk owned by the
      // launch drawdown / loss-cap / OOR exits. Neither can fee-velocity bleed.
      const inRange = yield* failOpenPromise(
        "cycle.net-bleed-range-blood",
        () => netBleedInRangeKernel(frame.pool.activeBinId, pos.lowerBinId, pos.upperBinId),
        () => false,
      );
      if (!inRange) return { bleed: false, reason: "" };
      // Genuine realized observation only — never fall back to empirical pool
      // time-in-range for [net-bleed]. An unfilled bid never observed in range
      // (null or <= 0) is not bleeding.
      const timeInRangePct = rt.resolvePositionRealizedTimeInRangePct(pos.positionId);
      if (timeInRangePct === null || !(timeInRangePct > 0)) {
        return { bleed: false, reason: "" };
      }
      const sizeUsd = resolveRunnerSizeUsd(pos.currentValueUsd, pos.depositedUsd);
      const posHalfWidth = resolveRunnerHalfWidth(positionHalfWidth, frame.rangeHalfWidth);
      const stableDailyFees =
        resolveEnterDailyFeesUsd(
          frame.datapiStats,
          frame.pool.tvlUsd,
          frame.pool.statsSource,
          frame.pool.fees24hUsd,
        ) ?? frame.pool.fees24hUsd;
      const valuedBins = yield* resolveFrameValuedBins(rt, frame);
      const activeBinShare = rangeActiveShare({
        positionSizeUsd: sizeUsd,
        poolTvlUsd: frame.pool.tvlUsd,
        binStep: frame.pool.binStep,
        activeBinId: frame.pool.activeBinId,
        lowerBinId: pos.lowerBinId,
        upperBinId: pos.upperBinId,
        valuedBins,
        entryDistribution: preservedEntryDistribution(pos),
      });
      const signedNetPct = computePositionSignedNetDailyPct(
        stableDailyFees,
        frame.pool.tvlUsd,
        sizeUsd,
        posHalfWidth,
        frame.pool.binStep,
        frame.volatilityStddev,
        rt.config.runnerSwapCostPct,
        rt.config.feeCaptureHarvestCostUsd,
        rt.config.feeCaptureConversionCostPct,
        rt.config.scanIntervalMs,
        timeInRangePct,
        activeBinShare,
      );
      if (
        !netBleedFires({
          candidate,
          measured,
          inRange,
          observed: timeInRangePct !== null,
          timeInRangePct,
          signedNetPct,
        })
      ) {
        return { bleed: false, reason: "" };
      }
      return {
        bleed: true,
        reason: `[net-bleed] runner net ${signedNetPct!.toFixed(2)}%/day < 0%/day (in-range ${(timeInRangePct * 100).toFixed(0)}%) after churn/IL/swap/conversion cost — exiting to stop the bleed`,
      };
    });
  }
  /** Net-bleed + volatility EXIT gates for Phase 2 (runners exempt from vol). */
  function volatilitySignalVerified(pos: PositionRecord): boolean {
    if (frame.isStaleRead(pos)) return false;
    const now = Date.now();
    const maxAgeMs = Math.max(5 * 60_000, (rt.config.scanIntervalMs ?? 600_000) * 2);
    if (Number.isFinite(frame.pool.timestamp) && Math.abs(now - frame.pool.timestamp) > maxAgeMs) {
      return false;
    }
    if (frame.cycleBinArray.reservesKnown === false || frame.cycleBinArray.bins.length === 0)
      return false;
    const lastPushAt = rt.binHistoryLastPushAt.get(frame.poolAddress);
    if (lastPushAt === undefined || Math.abs(now - lastPushAt) > maxAgeMs) return false;
    return true;
  }
  function volatilityExitEligible(
    isRunnerPosition: boolean,
    highVol: boolean,
    driftPct: number,
    timeSinceRebal: number,
    oorGraceExpired: boolean,
  ): boolean {
    if (isRunnerPosition || !highVol || !(driftPct > 0.6)) return false;
    // Deliberately the STATIC dwell, not the derived one: this is a
    // capital-protection EXIT, and a measured break-even hold (which grows
    // without bound on a cold pool) must never be able to postpone it.
    return timeSinceRebal >= rt.config.minRebalanceIntervalMs || oorGraceExpired;
  }
  function volatilityExitDecision(
    pos: PositionRecord,
    isRunnerPosition: boolean,
    highVol: boolean,
    driftPct: number,
    timeSinceRebal: number,
    oorGraceExpired: boolean,
  ): Effect.Effect<AgentDecision | null, never> {
    if (
      !frame.volatilityExitEligible(
        isRunnerPosition,
        highVol,
        driftPct,
        timeSinceRebal,
        oorGraceExpired,
      )
    ) {
      return Effect.succeed(null);
    }
    return Effect.gen(function* () {
      if (rt.config.exitLossCapOrderGuardEnabled === true) {
        const capOrder = capExitBeforeVolatility({
          depositedUsd: pos.depositedUsd,
          currentValueUsd: pos.currentValueUsd,
          cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
          cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
          maxLossPct: resolveEffectiveMaxPositionLossPct(rt.config, pos),
          markUsable:
            !frame.isStaleRead(pos) && (frame.poolStateFresh || pos.valueMarkKnown === true),
        });
        if (capOrder.kind === "loss-cap") {
          logger.info(
            `[loss-cap-order] ${frame.poolAddress} (${pos.positionId}) — loss cap preempts drift-volatility exit (σ=${frame.volatilityStddev.toFixed(2)}, drift=${(driftPct * 100).toFixed(0)}%)`,
          );
          return frame.conf1PositionExit(pos, capOrder.reasoning);
        }
      }
      if (!frame.volatilitySignalVerified(pos)) {
        logger.warn(
          "Volatility exit suppressed — pool-state/bin reads unverified (stale or blind); other EXIT gates remain active",
          {
            pool: frame.poolAddress,
            position: pos.positionId,
            stalePositionRead: frame.isStaleRead(pos),
            binReservesKnown: frame.cycleBinArray.reservesKnown !== false,
            binCount: frame.cycleBinArray.bins.length,
            poolStateAgeMs: Number.isFinite(frame.pool.timestamp)
              ? Date.now() - frame.pool.timestamp
              : null,
          },
        );
        return null;
      }
      const { normalizedLabel, thresholdLabel } = yield* failOpenPromise(
        "cycle.volatility-exit-labels-blood",
        () => volatilityExitLabels(frame.volatilityStddev, frame.pool.binStep, rt.config),
        () => ({
          normalizedLabel: "",
          thresholdLabel:
            rt.config.volatilityExitStddev !== undefined
              ? `${rt.config.volatilityExitStddev} bins (legacy override)`
              : `${rt.config.volatilityExitPriceBps ?? DEFAULT_VOLATILITY_EXIT_PRICE_BPS} bps`,
        }),
      );
      logger.info(
        `[vol-gate] EXITING ${frame.poolAddress} (${pos.positionId}) — high volatility (stddev=${frame.volatilityStddev.toFixed(2)} bins${normalizedLabel}, threshold=${thresholdLabel}). Drift=${(driftPct * 100).toFixed(0)}%`,
      );
      if (!frame.poolExitFired) {
        yield* rt.memory
          .upsert({
            category: "warning",
            content: `Volatility-gate EXIT for ${frame.poolAddress}: stddev=${frame.volatilityStddev.toFixed(2)} bins${normalizedLabel} over ${frame.volatilityBins.length} snapshots (threshold ${thresholdLabel})`,
            poolAddress: frame.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));
      }
      return {
        action: "EXIT",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: 0.8,
        reasoning: taggedExitReason(
          "volatility",
          `High volatility (σ=${frame.volatilityStddev.toFixed(2)} bins${normalizedLabel}, threshold ${thresholdLabel}) + ${(driftPct * 100).toFixed(0)}% drift — exit to wallet rather than rebalancing into new range`,
        ),
      } as const;
    });
  }
  function decidePhase2Exit(
    pos: PositionRecord,
    isRunnerPosition: boolean,
    highVol: boolean,
    driftPct: number,
    timeSinceRebal: number,
    oorGraceExpired: boolean,
    runnerNetBleed: boolean,
    runnerNetBleedReason: string,
  ): Effect.Effect<AgentDecision | null, Error> {
    return Effect.gen(function* () {
      if (runnerNetBleed) {
        logger.info(
          `[net-bleed] EXITING ${frame.poolAddress} (${pos.positionId}) — ${runnerNetBleedReason}`,
        );
        if (!frame.poolExitFired) {
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Cost-aware runner exit for ${frame.poolAddress}: ${runnerNetBleedReason}`,
              poolAddress: frame.poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
        }
        return {
          action: "EXIT",
          poolAddress: frame.poolAddress,
          positionId: pos.positionId,
          confidence: 1,
          reasoning: runnerNetBleedReason,
        } as const;
      }
      return yield* frame.volatilityExitDecision(
        pos,
        isRunnerPosition,
        highVol,
        driftPct,
        timeSinceRebal,
        oorGraceExpired,
      );
    });
  }
  /** REBALANCE evaluation for Phase 2 (simulation-first, gas + recovery gates). */
  function runPhase2Rebalance(
    pos: PositionRecord,
    driftPct: number,
    positionCenter: number,
  ): Effect.Effect<AgentDecision | null, never> {
    // oxlint-disable-next-line complexity -- phase-2 rebalance gate matrix (width/direction/overextension/single-sided/gas/recovery/benefit).
    return Effect.gen(function* () {
      // Wave 9: adaptive mode replaces the binary high-vol widening with
      // the continuous σ-scaled width; disabled keeps the legacy behavior.
      function recommendRebalanceRange() {
        if (rt.config.volatilityAdaptiveRanges) {
          return rt.strategy.recommendBinRange(
            frame.pool.activeBinId,
            frame.pool.binStep,
            frame.rangeHalfWidth,
          );
        }
        if (!frame.highVol) {
          return rt.strategy.recommendBinRange(
            frame.pool.activeBinId,
            frame.pool.binStep,
            frame.rangeHalfWidth,
          );
        }
        return recommendBinRangeForVolatility(
          frame.pool.activeBinId,
          frame.pool.binStep,
          true,
          rt.config.volatilityWideHalfWidthBins,
          rt.config.entryRangeHalfWidthBins > 0 ? rt.config.entryRangeHalfWidthBins : undefined,
        );
      }

      const recommended = recommendRebalanceRange();
      // Geometric total-width gate (MIN_RANGE_HALF_WIDTH_PCT): refuse a
      // rebalance whose resolved range is truncated below the requested
      // coverage (Meteora 70-bin cap on fine-binStep pools).
      const recommendedHalfWidth = Math.max(
        0,
        (recommended.upperBinId - recommended.lowerBinId) / 2,
      );
      const widthGate = rangeWidthGateCheck({
        binStep: frame.pool.binStep,
        halfWidthBins: recommendedHalfWidth,
        minRangeHalfWidthPct: rt.config.minRangeHalfWidthPct,
      });
      if (!widthGate.ok) {
        const reason =
          widthGate.reason ??
          `[range-width] resolved half-width ${recommendedHalfWidth} bins below MIN_RANGE_HALF_WIDTH_PCT ${rt.config.minRangeHalfWidthPct}% — REBALANCE skipped`;
        logger.info(`[range-width] Holding ${frame.poolAddress} — ${reason}`);
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: reason,
            metrics: frame.metrics,
            riskResult: { approved: false, reason },
            executed: false,
            paperTrading: rt.config.paperTrading,
            positionId: pos.positionId,
          })
          .pipe(Effect.catch(() => Effect.void));
        return null;
      }
      // Directional policy: an up-only lane never chases a falling price
      // into a fresh range (that crystallizes IL into the bleed); the
      // recovery/EXIT gates own the downside path instead.
      const recommendedCenter = (recommended.lowerBinId + recommended.upperBinId) / 2;
      const rebalanceDirection = resolveRebalanceDirection(rt.config.rebalanceDirection);
      const directionDeltaBins = recommendedCenter - positionCenter;
      const directionOk = yield* failOpenPromise(
        "live-rebalance.direction-blood",
        () =>
          rebalanceDirectionOkKernel(rebalanceDirection, directionDeltaBins, {
            pool: frame.poolAddress,
          }),
        () => true,
      );
      if (!directionOk) {
        logger.info(
          `[rebalance-direction] Holding ${frame.poolAddress} — direction ${rebalanceDirection} refuses move to center ${recommendedCenter} from ${positionCenter}`,
        );
        return null;
      }
      // Upward range moves must not chase an overextended top: the opt-in
      // [overextension-gate] ceiling applies here exactly as it does to ENTER,
      // and a single-sided Y bid past its upper bin is a 100%-quote win the
      // profit lock owns — never a rebalance-up target.
      const upwardRebalance = directionDeltaBins > 0 || frame.pool.activeBinId > pos.upperBinId;
      if (
        upwardRebalance &&
        ((yield* evaluateUpwardRebalanceOverextensionGate(rt, frame, pos)) ||
          shouldWithholdSingleSidedOorAboveChase(rt.config, pos, frame.pool.activeBinId))
      ) {
        return null;
      }
      // Forward economics inputs (zero extra RPC): valued bins come from the
      // cycle's already-fetched bin array, daily fees from the same
      // conservative measured base the ENTER gates use, and the dwell horizon
      // is the gas-aware holding window. Past pending fees are NEVER a
      // rebalance benefit — they are harvested whether or not the range moves.
      const rebalanceSolPriceUsd = resolveCycleSolPriceUsd({
        paperTrading: rt.config.paperTrading,
        entrySolPriceUsd: rt.entrySolPriceUsd,
        liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
        paperFallbackSolPriceUsd: rt.config.solPriceUsd,
      });
      const rebalanceGasCostUsd = rt.config.rebalanceGasCostSol * rebalanceSolPriceUsd;
      const valuedBins = yield* resolveFrameValuedBins(rt, frame);
      const forwardDailyFeesUsd = resolveRebalanceForwardDailyFeesUsd(frame);
      const forwardHoldingDays = Math.max(rt.config.gasAwareMinDaysOfFeesPaidAhead, 1);
      // Crystallization debit: the move locks in the reversible IL (HODL −
      // mark). Computed before simulation so the live adapter's forward net
      // benefit includes it in one place (never double-debited below).
      const crystallizedUsd = crystallizedIlUsd(
        frame.computePositionHodlUsd(pos),
        pos.currentValueUsd,
      );
      const crystallizationFactor = resolveCrystallizationFactor(
        rt.config.rebalanceCrystallizationFactor,
      );
      // Simulation-first: live mode runs the SDK's atomic-rebalance
      // simulation against the real position; on any simulation/transport
      // failure the gate fails closed (no rebalance this cycle).
      function simulateRebalanceOutcome(recommended: {
        readonly lowerBinId: number;
        readonly upperBinId: number;
      }) {
        if (rt.config.paperTrading) {
          return Effect.succeed(
            estimatePaperRebalanceBenefit({
              // Modeled/fabricated fees must never manufacture a paper
              // rebalance benefit — unmeasured → 0 fees → benefit < 0.
              fees24hUsd: forwardDailyFeesUsd,
              poolTvlUsd: frame.pool.tvlUsd,
              positionSizeUsd: pos.currentValueUsd,
              activeBinId: frame.pool.activeBinId,
              currentLowerBinId: pos.lowerBinId,
              currentUpperBinId: pos.upperBinId,
              newLowerBinId: recommended.lowerBinId,
              newUpperBinId: recommended.upperBinId,
              binStep: frame.pool.binStep,
              holdingDays: forwardHoldingDays,
              rebalanceCostUsd: rebalanceGasCostUsd,
              valuedBins,
              entryDistribution: preservedEntryDistribution(pos),
            }),
          );
        }
        if (!pos.positionPubKey) return Effect.succeed(null);
        return rt.adapter
          .simulateRebalance(
            frame.poolAddress,
            pos.positionPubKey,
            recommended.lowerBinId,
            recommended.upperBinId,
            preservedEntryDistribution(pos),
            {
              dailyFeesUsd: forwardDailyFeesUsd,
              poolTvlUsd: frame.pool.tvlUsd,
              holdingDays: forwardHoldingDays,
              valuedBins,
              entryDistribution: preservedEntryDistribution(pos),
              positionSizeUsd: pos.currentValueUsd,
              gasCostUsd: rebalanceGasCostUsd,
              crystallizedIlUsd: crystallizedUsd,
              crystallizationFactor,
            },
          )
          .pipe(
            Effect.catch((err) =>
              Effect.sync(() => {
                logger.warn("Rebalance simulation failed — holding position (fail-closed)", {
                  pool: frame.poolAddress,
                  error: underlyingErrorMessage(err),
                });
                return null;
              }),
            ),
          );
      }

      const sim = yield* simulateRebalanceOutcome(recommended);
      if (sim === null) {
        yield* rt.memory
          .upsert({
            category: "warning",
            content: `Rebalance simulation unavailable for ${frame.poolAddress} — rebalance skipped this cycle`,
            poolAddress: frame.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));
        return null;
      }
      // A live forward-priced simulation already debited the crystallization
      // cost inside netBenefitUsd; legacy/mock/paper shapes still carry the
      // pre-crystallization net and get the debit applied here.
      const forwardFeesUsd = resolveSimForwardFeesUsd(sim);
      const adjustedBenefitCents = yield* failOpenPromise(
        "live-rebalance.adjusted-benefit-blood",
        () =>
          adjustedRebalanceBenefitCentsKernel({
            netBenefitUsd: sim.netBenefitUsd,
            crystallizedUsd,
            crystallizationFactor,
            applyDebit: forwardFeesUsd === undefined,
          }),
        () => null,
      );
      const adjustedNetBenefitUsd = adjustedBenefitCents === null ? 0 : adjustedBenefitCents / 100;
      logger.info(
        `[rebalance-sim] ${frame.poolAddress} source=${sim.source} pendingFees=$${sim.estimatedFeesUsd.toFixed(2)} forwardFees=$${formatForwardFeesUsd(forwardFeesUsd)} cost=$${sim.estimatedCostUsd.toFixed(2)} net=$${sim.netBenefitUsd.toFixed(2)} crystallized=$${crystallizedUsd.toFixed(2)} adjusted=$${adjustedNetBenefitUsd.toFixed(2)}`,
      );
      // F1: gas-aware gate — skip rebalance when gas cost > N days of position fees
      // Use currentValueUsd (not depositedUsd) so the share reflects the
      // position's present value. Unknown value falls back to 0 which
      // makes the gas gate reject — a conservative default.
      const positionSharePct = resolvePositionSharePct(frame.pool.tvlUsd, pos.currentValueUsd);
      const positionDailyFeesUsd = rebalanceDailyFeesUsd({
        paperTrading: rt.config.paperTrading,
        feesMeasured: hasMeasuredFees(frame.metrics),
        fees24hUsd: frame.pool.fees24hUsd,
        positionSharePct,
      });
      const gasGate = evaluateGasGate({
        rebalanceGasCostSol: rt.config.rebalanceGasCostSol,
        solPriceUsd: rebalanceSolPriceUsd,
        positionDailyFeesUsd,
        minDaysOfFeesPaidAhead: rt.config.gasAwareMinDaysOfFeesPaidAhead,
      });
      if (!gasGate.approved) {
        logger.info(
          `[gas-gate] Holding ${frame.poolAddress} — ${gasGate.reason} (gas=$${gasGate.gasCostUsd.toFixed(2)}, threshold=$${gasGate.feesThresholdUsd.toFixed(2)})`,
        );
        yield* rt.memory
          .upsert({
            category: "warning",
            content: `Gas-aware rebalance gate held ${frame.poolAddress}: ${gasGate.reason}`,
            poolAddress: frame.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: `[gas-gate] ${gasGate.reason}`,
            metrics: frame.metrics,
            riskResult: { approved: false, reason: `[gas-gate] ${gasGate.reason}` },
            executed: false,
            paperTrading: rt.config.paperTrading,
            positionId: pos.positionId,
          })
          .pipe(Effect.catch(() => Effect.void));
        return null;
      }
      // F4: OOR recovery probability — if the recent bin path is
      // mean-reverting enough to plausibly recover, hold rather than
      // rebalance. Otherwise rebalance as usual.
      const recoveryProb = estimateRecoveryProbability(
        frame.recoveryBins,
        Math.abs(frame.pool.activeBinId - positionCenter),
      );
      const holdForRecovery = shouldHoldForRecovery(
        recoveryProb,
        rt.config.oorRecoveryHoldThreshold,
      );
      if (holdForRecovery) {
        logger.info(
          `[recovery-gate] Holding ${frame.poolAddress} — recovery prob ${recoveryProb.toFixed(2)} >= ${rt.config.oorRecoveryHoldThreshold}`,
        );
        yield* rt.memory
          .upsert({
            category: "pattern",
            content: `OOR recovery prediction held ${frame.poolAddress}: probability ${recoveryProb.toFixed(2)}`,
            poolAddress: frame.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "HOLD",
            confidence: recoveryProb,
            reasoning: `[recovery-gate] probability ${recoveryProb.toFixed(2)} >= ${rt.config.oorRecoveryHoldThreshold} — expecting mean-reversion`,
            metrics: frame.metrics,
            riskResult: {
              approved: false,
              reason: `[recovery-gate] probability ${recoveryProb.toFixed(2)} above hold threshold`,
            },
            executed: false,
            paperTrading: rt.config.paperTrading,
            positionId: pos.positionId,
          })
          .pipe(Effect.catch(() => Effect.void));
        return null;
      }
      function buildPhase2RebalanceDecision(
        recoveryProb: number,
        netBenefitUsd: number,
        verdict: RebalanceVerdict,
      ): AgentDecision | null {
        if (verdict === "none") return null;
        const forceRebalance = verdict === "force";
        return {
          action: "REBALANCE",
          poolAddress: frame.poolAddress,
          positionId: pos.positionId,
          confidence: laneConfidenceFromMetrics(frame.metrics, 0.7, 0.1, 0.9),
          reasoning: forceRebalance
            ? `[recovery-gate] force-rebalance — probability ${recoveryProb.toFixed(2)} <= ${rt.config.oorRecoveryForceRebalanceThreshold}. Forward carry $${netBenefitUsd.toFixed(2)}. Drift ${(driftPct * 100).toFixed(0)}%`
            : `Drift ${(driftPct * 100).toFixed(0)}%. Net benefit: $${netBenefitUsd.toFixed(2)}`,
          rebalanceParams: {
            newLowerBinId: recommended.lowerBinId,
            newUpperBinId: recommended.upperBinId,
            slippageBps: 50,
          },
        } as const;
      }

      const effectiveMinNetBenefitUsd = effectiveMinRebalanceNetBenefitUsd({
        configuredUsd: rt.config.minRebalanceNetBenefitUsd,
        pct: rt.config.minRebalanceNetBenefitPct,
        ticketUsd: pos.currentValueUsd,
      });
      let verdict: RebalanceVerdict = "none";
      if (adjustedBenefitCents !== null) {
        verdict = yield* failOpenPromise(
          "live-rebalance.verdict-blood",
          () =>
            rebalanceVerdictKernel({
              adjustedNetBenefitUsd,
              effectiveMinNetBenefitUsd,
              recoveryProb,
              forceThreshold: rt.config.oorRecoveryForceRebalanceThreshold,
            }),
          () => "none" as const,
        );
      }
      const decision = buildPhase2RebalanceDecision(recoveryProb, adjustedNetBenefitUsd, verdict);
      if (adjustedBenefitCents !== null) {
        yield* maybeRecordForceRebalanceWithheld(
          pos,
          recoveryProb,
          adjustedNetBenefitUsd,
          decision,
        );
      }
      return decision;
    });
  }
  /** HOLD — a healthy fee/IL position with no recent warnings stays put. */
  function decidePhase2Hold(
    pos: PositionRecord,
    decision: AgentDecision | null,
  ): AgentDecision | null {
    // Stale-read HOLD: the mark is blind, so the only honest decision is
    // a tagged HOLD (mark gates suppressed upstream, adds blocked).
    if (decision === null && frame.isStaleRead(pos)) {
      return {
        action: "HOLD",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: laneConfidenceFromMetrics(frame.metrics, 0.5, 0.05, 0.9),
        reasoning: staleReadHoldReasoning(frame.staleSinceMsByPosition.get(pos.positionId) ?? 0),
      };
    }
    // HOLD — a held position with a healthy fee/IL and no recent warnings
    // stays put; anything else falls through to the pool's default HOLD.
    if (
      !decision &&
      frame.feeIlRatio > rt.thresholdsFor(pos).minFeeIlRatio &&
      !frame.hasRecentWarning
    ) {
      return {
        action: "HOLD",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: laneConfidenceFromMetrics(frame.metrics, 0.6, 0.05, 0.9),
        reasoning: `Fee/IL ${frame.feeIlRatio.toFixed(2)} above threshold. Holding.`,
      };
    }
    return decision;
  }
  /**
   * Runner chase-up (flag-gated, default OFF): re-anchor a PROVABLY
   * UNFILLED single-sided dip band below market once price has risen
   * `runnerChaseUpEveryBins` from the anchor bin. Interval-exempt by
   * placement (runner branch runs before the generic interval gate and
   * the generic block excludes runners anyway). Fill proof is
   * fail-closed: paper requires zero booked fees/rewards; live requires
   * zero claimable fees in the SDK simulation AND Y-only (quote) holdings
   * on-chain — any unknown fails closed. The fee-accrual gates (gas /
   * recovery / net-benefit) are deliberately NOT applied: an unfilled
   * position earns no fees by definition, so those gates could never
   * pass; the simulation gate above and the downstream risk.evaluate
   * (range validation, safety pause) still run unchanged.
   */
  /**
   * Paper in-range evidence, durable across cycles: a dip band starts
   * out-of-range (above its upper bin), so the FIRST OOR stint begins at
   * entry; `trackPositionRange` resets the stint on any in-range scan.
   * A current stint that began within ~2 scan intervals of entry proves
   * the position was never observed in-range (never filled in paper's
   * cycle-sampled model) — unlike zero booked fees, which an unmeasured
   * (non-datapi) source also produces for a filled position. The
   * converse is NOT proof of a fill: a delayed first scan (>2 intervals
   * after entry, e.g. engine downtime) also returns false here, which
   * merely fails chase closed. Relist fill evidence is positive-only
   * (see `paperInRangeObservedFromSnapshots`).
   */
  function paperNeverInRangeSinceEntry(pos: PositionRecord): boolean {
    if (pos.outOfRangeSince === null) return false;
    const sinceEntryMs = pos.outOfRangeSince - pos.timestamp;
    const windowMs = 2 * Math.max(1, rt.config.scanIntervalMs);
    return sinceEntryMs >= 0 && sinceEntryMs <= windowMs;
  }
  /**
   * POSITIVE paper in-range evidence for the relist fork: a pool snapshot
   * since entry with the active bin inside the position's range. The
   * negation of `paperNeverInRangeSinceEntry` is NOT proof of a fill —
   * a delayed first scan (engine down / pool unscanned for >2 intervals
   * after entry) also yields false there. Snapshots are only captured
   * when the pool is scanned, so no in-range snapshot ⇒ no positive
   * evidence ⇒ relist stays unproven (fees>0 remains the other proof).
   * Range changed since entry (`lastRebalanceAt > 0`) makes current
   * bounds vs old snapshots unsound → no evidence.
   */
  function paperInRangeObservedFromSnapshots(pos: PositionRecord): Effect.Effect<boolean, never> {
    return Effect.gen(function* () {
      if (pos.lastRebalanceAt > 0) return false;
      // AX-PERF: SQL EXISTS over the position's lifetime instead of
      // loading every snapshot since entry to run `.some` over them.
      return yield* rt.db
        .existsSnapshotInBinRange(
          frame.poolAddress,
          pos.timestamp,
          Date.now(),
          pos.lowerBinId,
          pos.upperBinId,
        )
        .pipe(Effect.catch(() => Effect.succeed(false)));
    });
  }
  /**
   * Paper fill evidence for the SOL deep-bid research lane. The band is
   * opened wholly below market, so any later active bin at/below the upper
   * edge (including a gap-down below the lower edge), positive accrued
   * fees, or an in-range snapshot since the current anchor proves a fill.
   * A fill observed at any scan is persisted as an anchor-scoped metadata
   * marker so a gap-down that recovers above the band before the next
   * in-range snapshot stays filled; authorized paper re-anchors clear the
   * marker (and the stored anchor identity also rejects stale values).
   * Snapshot queries start after the latest re-anchor so old-range prints
   * can never be mistaken for a fill of the moved band.
   */
  function paperSolBidFilled(pos: PositionRecord): Effect.Effect<boolean, never> {
    return Effect.gen(function* () {
      const markerKey = solBidFillMetadataKey(pos.positionId);
      const storedMarker = yield* rt.db
        .getMetadata(markerKey)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (solBidFillMarkerMatches(storedMarker, pos)) return true;
      const anchorStart = Math.max(
        pos.timestamp,
        pos.lastRebalanceAt > 0 ? pos.lastRebalanceAt + 1 : 0,
      );
      const inRangeObserved =
        anchorStart > Date.now()
          ? false
          : yield* rt.db
              .existsSnapshotInBinRange(
                frame.poolAddress,
                anchorStart,
                Date.now(),
                pos.lowerBinId,
                pos.upperBinId,
              )
              .pipe(Effect.catch(() => Effect.succeed(false)));
      const observed = yield* failOpenPromise(
        "cycle.sol-bid-fill-blood",
        () =>
          solBidFillKernel({
            activeBinId: frame.pool.activeBinId,
            upperBinId: pos.upperBinId,
            cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
            inRangeObservedSinceAnchor: inRangeObserved,
          }),
        () => false,
      );
      if (observed) {
        yield* persistMetadataIfSupported(rt.db, markerKey, solBidFillAnchorKey(pos));
      }
      return observed;
    });
  }
  /**
   * Live fill proof for chase-up: the SDK simulation FIRST (it refetches
   * states and reads the position fresh; raw claimable-fee atomics come
   * from that same snapshot — the USD estimate is 0 for unpriceable
   * legs), THEN a fresh uncached holdings read. Any missing
   * method/read/simulation, timeout, or positive claimable fee fails
   * closed. Paper needs no on-chain proof beyond the record predicate
   * (no on-chain account exists).
   */
  function proveLiveUnfilledForChase(
    pos: PositionRecord,
    planned: ChaseUpPlan,
  ): Effect.Effect<
    {
      readonly ok: boolean;
      readonly amountXAtomic: bigint | null;
      readonly amountYAtomic: bigint | null;
    },
    never
  > {
    if (rt.config.paperTrading) {
      return Effect.succeed({ ok: true, amountXAtomic: null, amountYAtomic: null });
    }
    return Effect.gen(function* () {
      if (!pos.positionPubKey || rt.adapter.getPositionTokenAmounts === undefined) {
        return { ok: false, amountXAtomic: null, amountYAtomic: null };
      }
      const sim = yield* rt.adapter
        .simulateRebalance(
          frame.poolAddress,
          pos.positionPubKey,
          planned.newLowerBinId,
          planned.newUpperBinId,
        )
        .pipe(
          Effect.catch(() => Effect.succeed(null)),
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () => Effect.succeed(null),
          }),
        );
      if (sim === null) return { ok: false, amountXAtomic: null, amountYAtomic: null };
      const feesZero =
        sim.claimableFeeXAtomic !== undefined && sim.claimableFeeYAtomic !== undefined
          ? sim.claimableFeeXAtomic === 0n && sim.claimableFeeYAtomic === 0n
          : sim.estimatedFeesUsd === 0;
      if (!feesZero) return { ok: false, amountXAtomic: null, amountYAtomic: null };
      const amounts = yield* rt.adapter
        .getPositionTokenAmounts(frame.poolAddress, pos.positionPubKey)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (amounts === null) return { ok: false, amountXAtomic: null, amountYAtomic: null };
      return {
        ok: true,
        amountXAtomic: amounts.amountXAtomic,
        amountYAtomic: amounts.amountYAtomic,
      };
    });
  }
  /** Chase eligibility: flag on, launch runner, and (paper) never a
   *  live-tracked row — paper repositioning must not reshape one. */
  function chaseRunnerEligible(pos: PositionRecord): boolean {
    return (
      rt.config.runnerChaseUpEnabled === true &&
      isLaunchRunnerPosition(pos) &&
      !(rt.config.paperTrading && pos.positionPubKey !== null)
    );
  }
  function researchChaseBlockedByFill(pos: PositionRecord): Effect.Effect<boolean, never> {
    // A gap-down fill that recovered above the band proves filled via the
    // persisted marker; never re-anchor/chase a filled research bid.
    return frame.solBidResearch ? frame.paperSolBidFilled(pos) : Effect.succeed(false);
  }
  function maybeChaseUpRunner(pos: PositionRecord): Effect.Effect<AgentDecision | null, never> {
    return Effect.gen(function* () {
      if (!frame.chaseRunnerEligible(pos)) return null;
      if (yield* frame.researchChaseBlockedByFill(pos)) return null;
      const band = resolveRunnerBandGeometry(
        rt.config,
        frame.pool.binStep,
        frame.bloodEntryKernels,
      );
      if (!band.ok) return null;
      const planned = planRunnerChaseUp({
        anchorBinId: pos.valuationAnchorBinId ?? pos.activeBinId,
        activeBinId: frame.pool.activeBinId,
        everyBins: rt.config.runnerChaseUpEveryBins ?? RUNNER_CHASE_UP_EVERY_BINS,
        dipOffsetBins: band.dipOffsetBins,
        halfWidthBins: band.halfWidthBins,
      });
      if (planned === null) return null;
      const proof = yield* frame.proveLiveUnfilledForChase(pos, planned);
      const unfilled = isProvablyUnfilledSingleSidedY({
        entryAmountXUsd: pos.entryAmountXUsd,
        entryAmountYUsd: pos.entryAmountYUsd,
        cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
        cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
        activeBinId: frame.pool.activeBinId,
        upperBinId: pos.upperBinId,
        paperTrading: rt.config.paperTrading,
        paperNeverInRange: frame.paperNeverInRangeSinceEntry(pos),
        liveAmountXAtomic: proof.amountXAtomic,
        liveAmountYAtomic: proof.amountYAtomic,
      });
      if (!proof.ok || !unfilled) return null;
      return {
        action: "REBALANCE",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: 0.9,
        reasoning: `[runner-chase-up] unfilled single-sided dip band re-anchored below market after +${planned.driftBins}-bin up-drift (interval-exempt)`,
        rebalanceParams: {
          newLowerBinId: planned.newLowerBinId,
          newUpperBinId: planned.newUpperBinId,
          slippageBps: rt.config.maxSwapSlippageBps ?? 50,
          allowOutsideActiveBin: true,
        },
      } as const;
    });
  }
  /**
   * Runner relist-above (flag-gated, default OFF). A FILLED below-market
   * dip position (funded single-sided in quote Y) whose price bounced back
   * above the range holds the acquired base token X; it relists that
   * token above market as a REBALANCE of the tracked row. Dump verdicts
   * fall through: the launch/generic exits own the dump.
   */
  function runnerRelistEligible(pos: PositionRecord): boolean {
    return (
      rt.config.runnerRelistAboveEnabled === true &&
      isLaunchRunnerPosition(pos) &&
      // Paper repositioning must never reshape a live-tracked row.
      !(rt.config.paperTrading && pos.positionPubKey !== null)
    );
  }
  function maybeRelistRunner(pos: PositionRecord): Effect.Effect<AgentDecision | null, never> {
    return Effect.gen(function* () {
      if (!frame.runnerRelistEligible(pos)) return null;
      const relistBand = resolveRunnerBandGeometry(
        rt.config,
        frame.pool.binStep,
        frame.bloodEntryKernels,
      );
      if (!relistBand.ok) return null;
      const paperInRangeObserved = yield* frame.paperInRangeObservedFromSnapshots(pos);
      const plan = planRunnerRelistForFacts({
        entryAmountXUsd: pos.entryAmountXUsd,
        entryAmountYUsd: pos.entryAmountYUsd,
        cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
        activeBinId: frame.pool.activeBinId,
        lowerBinId: pos.lowerBinId,
        upperBinId: pos.upperBinId,
        paperTrading: rt.config.paperTrading,
        tokenXMint: frame.pool.tokenX,
        tokenYMint: frame.pool.tokenY,
        solMint: SOL_MINT,
        stableMints: rt.config.stablecoinMints ?? new Set<string>(),
        halfWidthBins: relistBand.halfWidthBins,
        paperInRangeObserved,
      });
      if (plan.kind === "blocked-live") {
        logger.info(
          "[runner-relist] live relist blocked — acquired leg cannot be force-deposited",
          { pool: frame.poolAddress, position: pos.positionId, leg: plan.acquiredLeg },
        );
        return null;
      }
      if (plan.kind !== "relist") return null;
      return {
        action: "REBALANCE",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: 0.9,
        reasoning: `[runner-relist] filled dip position relisted above market`,
        rebalanceParams: {
          newLowerBinId: plan.range.newLowerBinId,
          newUpperBinId: plan.range.newUpperBinId,
          slippageBps: rt.config.maxSwapSlippageBps ?? 50,
          allowOutsideActiveBin: true,
        },
      } as const;
    });
  }
  /**
   * Redistribution (HawkFi Reshape-Liquidity kernel): redistribute inside the SAME
   * bounds when the active bin has drifted `redistributionTriggerBins` from the
   * anchor recorded at the last range-establishing event. The range never
   * moves — unlike a Phase-2 rebalance this does not chase price with the
   * bounds, so it cannot crystallize IL the way HFL-style range-chasing
   * does. Near an edge (within the flip buffer) the distribution flips to
   * bidask (swing shape); otherwise the preserved entry shape is kept.
   * Deliberately bypasses the fee/benefit gates like runner chase-up:
   * an in-range reshape's value is distribution, not fee harvest — the
   * downstream risk.evaluate chain still runs unchanged. OFF unless
   * REDISTRIBUTION_TRIGGER_BINS > 0. Runner positions excluded (their lanes own
   * repositioning).
   */
  function maybeRedistributePosition(
    pos: PositionRecord,
    isRunnerPosition: boolean,
    timeSinceRebal: number,
  ): Effect.Effect<AgentDecision | null, never> {
    if (isRunnerPosition) return Effect.succeed(null);
    const triggerBins = rt.config.redistributionTriggerBins ?? 0;
    const anchorBinId = redistributionAnchorBinId(pos);
    return failOpenPromise(
      "cycle.reshape-due-blood",
      async () => {
        const due = await redistributionDueKernel({
          activeBinId: frame.pool.activeBinId,
          anchorBinId,
          lowerBinId: pos.lowerBinId,
          upperBinId: pos.upperBinId,
          triggerBins,
        });
        const plan = planRedistribution({
          activeBinId: frame.pool.activeBinId,
          anchorBinId,
          lowerBinId: pos.lowerBinId,
          upperBinId: pos.upperBinId,
          triggerBins,
          due,
          intervalSatisfied: timeSinceRebal >= (rt.config.redistributionMinIntervalMs ?? 3_600_000),
          flipBufferBins: rt.config.redistributionFlipBufferBins ?? 0,
        });
        if (plan === null) return null;
        return {
          action: "REBALANCE",
          poolAddress: frame.poolAddress,
          positionId: pos.positionId,
          confidence: 0.9,
          reasoning: `[redistribution] active bin drifted ${plan.driftBins} bins from anchor (trigger ${triggerBins}) — redistributing inside existing range${plan.flipped ? " (edge flip to bidask)" : ""}`,
          rebalanceParams: {
            newLowerBinId: pos.lowerBinId,
            newUpperBinId: pos.upperBinId,
            slippageBps: rt.config.maxSwapSlippageBps ?? 50,
            strategySpec: plan.distribution ?? preservedEntryDistribution(pos),
          },
        } as const;
      },
      () => null,
    );
  }
  /** Generic Phase-2 rebalance gate (runner positions excluded — their
   *  chase/relist/scale-in lanes own them). */
  function phase2RebalanceDue(args: {
    readonly isRunnerPosition: boolean;
    readonly driftPct: number;
    readonly oorGraceExpired: boolean;
    readonly intervalSatisfied: boolean;
    readonly floorSatisfied: boolean;
  }): boolean {
    return (
      !args.isRunnerPosition &&
      (args.driftPct > 0.6 || args.oorGraceExpired) &&
      args.intervalSatisfied &&
      args.floorSatisfied
    );
  }
  /** Chase (unfilled) then relist (filled) — mutually exclusive by proof. */
  function maybeRunnerReposition(
    pos: PositionRecord,
    isRunnerPosition: boolean,
  ): Effect.Effect<AgentDecision | null, never> {
    return Effect.gen(function* () {
      if (!isRunnerPosition) return null;
      const chased = yield* frame.maybeChaseUpRunner(pos);
      if (chased) return chased;
      return yield* frame.maybeRelistRunner(pos);
    });
  }
  /** Reposition is an add on a blind-marked position: blocked while stale. */
  function maybeRunnerRepositionUnlessStale(
    pos: PositionRecord,
    isRunnerPosition: boolean,
  ): Effect.Effect<AgentDecision | null, never> {
    return frame.isStaleRead(pos)
      ? Effect.succeed(null)
      : frame.maybeRunnerReposition(pos, isRunnerPosition);
  }
  function bidaskFlipHalfWidth(): number {
    const maxHalf = Math.max(
      1,
      Math.floor(numberOrDefault(rt.config.maxRebalanceRangeBins, 200) / 2),
    );
    const configuredHalf = numberOrDefault(rt.config.bidaskFlipHalfWidthBins, 0);
    if (configuredHalf > 0) return Math.min(Math.floor(configuredHalf), maxHalf);
    return Math.min(Math.floor(frame.rangeHalfWidth), maxHalf);
  }
  function buildBidaskFlipFacts(
    pos: PositionRecord,
    bonusStage: BonusStageVerdict | null,
  ): BidaskFlipFacts {
    return {
      enabled: true,
      entryDistribution: stringOrNull(pos.entryDistribution),
      positionMode: stringOrNull(pos.positionMode),
      launchRunner: booleanOrNull(pos.launchRunner),
      paperTrading: rt.config.paperTrading,
      positionPubKey: pos.positionPubKey,
      staleRead: frame.isStaleRead(pos),
      activeBinId: frame.pool.activeBinId,
      lowerBinId: pos.lowerBinId,
      upperBinId: pos.upperBinId,
      timeSinceRebalanceMs: Date.now() - positionRangeChangedOrOpenedAt(pos),
      cooldownMs: numberOrDefault(rt.config.bidaskFlipCooldownMs, 1_800_000),
      feeDensityPerDay: resolveFeeDensityPerDay(
        frame.pool.statsSource,
        frame.pool.tvlUsd,
        frame.pool.fees24hUsd,
      ),
      minFeeDensityPerDay: numberOrDefault(rt.config.bidaskFlipMinFeeDensity, 0),
      known24hPriceChangePct: numberOrNull(frame.known24hPriceChangePct),
      maxDrawdown24hPct: numberOrDefault(rt.config.bidaskFlipMaxDrawdown24hPct, 0.25),
      bonusStageActive: bonusStageIsActive(bonusStage),
      halfWidthBins: frame.bidaskFlipHalfWidth(),
      gapBins: numberOrDefault(rt.config.bidaskFlipGapBins, 1),
    };
  }
  function bidaskFlipDecision(
    pos: PositionRecord,
    bonusStage: BonusStageVerdict | null,
  ): AgentDecision | null {
    const decision = evaluateBidaskFlip(frame.buildBidaskFlipFacts(pos, bonusStage));
    if (!decision.flip || decision.range === null) return null;
    return {
      action: "REBALANCE",
      poolAddress: frame.poolAddress,
      positionId: pos.positionId,
      confidence: 0.9,
      reasoning: decision.reason,
      rebalanceParams: {
        newLowerBinId: decision.range.newLowerBinId,
        newUpperBinId: decision.range.newUpperBinId,
        slippageBps: numberOrDefault(rt.config.maxSwapSlippageBps, 50),
        allowOutsideActiveBin: true,
        strategySpec: "bidask",
      },
    } as const;
  }
  /**
   * Bid-ask flip-up: an OOR-below bid-ask position holding the base token
   * is re-listed as a bid-ask ask ladder ABOVE market (a REBALANCE with
   * allowOutsideActiveBin). Runs after every EXIT gate and is suppressed
   * while the bonus stage owns the token-side hold.
   */
  function maybeBidaskFlip(
    pos: PositionRecord,
    bonusStage: BonusStageVerdict | null,
  ): Effect.Effect<AgentDecision | null, never> {
    if (rt.config.bidaskFlipEnabled !== true) return Effect.succeed(null);
    return Effect.succeed(frame.bidaskFlipDecision(pos, bonusStage));
  }
  function maybeRunnerRepositionOrFlip(
    pos: PositionRecord,
    isRunnerPosition: boolean,
    bonusStage: BonusStageVerdict | null,
  ): Effect.Effect<AgentDecision | null, never> {
    return Effect.gen(function* () {
      const runnerReposition = yield* frame.maybeRunnerRepositionUnlessStale(pos, isRunnerPosition);
      if (runnerReposition) return runnerReposition;
      return yield* frame.maybeBidaskFlip(pos, bonusStage);
    });
  }
  function bonusStageForPosition(positionId: string): BonusStageVerdict | null {
    const stage = frame.bonusStageByPosition.get(positionId);
    return stage === undefined ? null : stage;
  }
  function bonusStageHoldDecision(
    pos: PositionRecord,
    bonusStage: BonusStageVerdict | null,
  ): AgentDecision | null {
    if (!bonusStageIsActive(bonusStage) || bonusStage === null) return null;
    return {
      action: "HOLD",
      poolAddress: frame.poolAddress,
      positionId: pos.positionId,
      confidence: 0.5,
      reasoning: bonusStage.reason,
    };
  }
  function maybePhase2GenericRebalance(
    pos: PositionRecord,
    isRunnerPosition: boolean,
    timeSinceRebal: number,
    oorGraceExpired: boolean,
    driftPct: number,
    positionCenter: number,
  ): Effect.Effect<AgentDecision | null, Error> {
    return Effect.gen(function* () {
      // An unfilled below-spot bid above its band is never recentered onto spot
      // (that is top-chasing, and how a resting bid stops resting).
      if (shouldSkipGenericRebalanceForNormalBidAsk(pos, frame.pool.activeBinId)) return null;
      // AX-DERIVE: the dwell is this position's break-even hold (the same
      // identity the economic-exit maturity uses), floored by the configured
      // MIN_REBALANCE_INTERVAL_MS — rebalancing before the position has earned
      // back one round trip pays a certain cost for an uncertain range move.
      const inRange =
        pos.lowerBinId <= frame.pool.activeBinId && frame.pool.activeBinId <= pos.upperBinId;
      const intervalSatisfied =
        timeSinceRebal >= rebalanceIntervalMsForPosition(rt, pos, Date.now(), inRange).value ||
        oorGraceExpired;
      const floorSatisfied = rebalanceFloorSatisfied(
        oorGraceExpired,
        timeSinceRebal,
        numberOrDefault(rt.config.rebalanceGraceFloorMs, 3_600_000),
      );
      if (
        !frame.isStaleRead(pos) &&
        frame.phase2RebalanceDue({
          isRunnerPosition,
          driftPct,
          oorGraceExpired,
          intervalSatisfied,
          floorSatisfied,
        })
      ) {
        return yield* frame.runPhase2Rebalance(pos, driftPct, positionCenter);
      }
      return null;
    });
  }
  /**
   * Opt-in normal-lane maker-unwind (phase 2): place the single-sided Ask
   * BidAsk relist, hold an active window without thrashing, or clear a stale
   * window on recovery. Placement runs BEFORE the generic recenter so a
   * filled-out-below position relists as a maker instead of being closed
   * through a taker swap.
   */
  function maybeMakerUnwindPosition(
    pos: PositionRecord,
  ): Effect.Effect<AgentDecision | null, never> {
    if (rt.config.makerUnwindEnabled !== true) return Effect.succeed(null);
    if (frame.isStaleRead(pos) || !frame.poolStateFresh) return Effect.succeed(null);
    return Effect.gen(function* () {
      const nowMs = Date.now();
      const facts = makerUnwindFactsForPosition(rt, frame, pos, nowMs);
      const verdict = yield* failOpenPromise(
        "live-rebalance.makerUnwind",
        () => evaluateMakerUnwindWiring(facts, { pool: frame.poolAddress }),
        () => ({ action: "clear" as const }),
      );
      if (verdict.action === "place") {
        setBoundedMap(
          makerUnwindTracker(rt),
          pos.positionId,
          nowMs,
          MAKER_UNWIND_MAX_TRACKED_WINDOWS,
        );
        return verdict.decision;
      }
      if (verdict.action === "hold") return verdict.decision;
      if (verdict.action === "force-exit") {
        // Phase 1 normally owns the taker fallback; keep the phase-2 safety net
        // so a degraded/skipped phase 1 can never strand an expired window.
        makerUnwindTracker(rt).delete(pos.positionId);
        return verdict.decision;
      }
      if (verdict.action === "clear") makerUnwindTracker(rt).delete(pos.positionId);
      return null;
    });
  }
  /** Phase 2 decision for one position: net-bleed/vol EXITs, rebalance, HOLD. */
  function decidePhase2Position(pos: PositionRecord): Effect.Effect<AgentDecision | null, Error> {
    const positionCenter = (pos.lowerBinId + pos.upperBinId) / 2;
    const positionHalfWidth = (pos.upperBinId - pos.lowerBinId) / 2;
    const driftPct = Math.abs(frame.pool.activeBinId - positionCenter) / (positionHalfWidth || 1);
    const timeSinceRebal = Date.now() - positionRangeChangedOrOpenedAt(pos);
    const oorGraceExpired = pos.oorCycleCount >= rt.config.oorGracePeriodCycles;
    // Runner (Heart Attack): the dip band is deliberately below market —
    // the generic OOR/vol/rebalance machinery would see the position as
    // out-of-range and rebalance it back around the active bin, defeating
    // the ladder before it fills. The launch lifecycle owns pre-fill
    // runner exits; the trailing stop stays as a generic safety net.
    const isRunnerPosition = isLaunchRunnerPosition(pos);
    // An ACTIVE maker-unwind window is a waiting Ask band (no fees until it
    // fills): the phase-2 net-bleed/volatility gates would kill it on
    // construction, so they are suppressed while the window is tracked.
    // Every phase-1 capital-protection EXIT above stayed armed.
    const makerUnwindActive =
      rt.config.makerUnwindEnabled === true &&
      (rt.makerUnwindStartedAtMs?.has(pos.positionId) ?? false);
    /** Net-bleed verdict, suppressed on a blind mark (vol exit still fires). */
    function runnerBleedUnlessStale(): Effect.Effect<RunnerNetBleed, never> {
      return frame.isStaleRead(pos)
        ? Effect.succeed({ bleed: false, reason: "" })
        : frame.evaluateRunnerNetBleed(pos, positionHalfWidth);
    }

    const bonusStage = frame.bonusStageForPosition(pos.positionId);
    return Effect.gen(function* () {
      const bonusHold = frame.bonusStageHoldDecision(pos, bonusStage);
      if (bonusHold !== null) return bonusHold;
      // Net-bleed sizes off the mark — suppressed on a blind mark; the
      // volatility exit below prices pool drift only and still fires.
      const bleed = yield* runnerBleedUnlessStale();
      const exitDecision = makerUnwindActive
        ? null
        : yield* frame.decidePhase2Exit(
            pos,
            isRunnerPosition,
            frame.highVol,
            driftPct,
            timeSinceRebal,
            oorGraceExpired,
            bleed.bleed,
            bleed.reason,
          );
      if (exitDecision) return exitDecision;
      // Runner chase-up / relist-above then bid-ask flip-up (flag-gated):
      // reposition lanes run AFTER every exit gate above and are blocked
      // while the mark is stale (capacity-style re-qualifies on recovery).
      const reposition = yield* frame.maybeRunnerRepositionOrFlip(
        pos,
        isRunnerPosition,
        bonusStage,
      );
      if (reposition) return reposition;
      // Redistribution (in-range) before range-moving rebalance:
      // while price is still inside the range, fixing the distribution
      // is strictly less invasive than moving the bounds.
      const redistributionDecision = yield* frame.maybeRedistributePosition(
        pos,
        isRunnerPosition,
        timeSinceRebal,
      );
      if (redistributionDecision) return redistributionDecision;
      // Maker-unwind (opt-in, normal lane): relist the filled-out-below X leg
      // as a maker Ask above the active bin; hold an active window as-is.
      const makerUnwind = yield* maybeMakerUnwindPosition(pos);
      if (makerUnwind) return makerUnwind;
      const rebalanced = yield* frame.maybePhase2GenericRebalance(
        pos,
        isRunnerPosition,
        timeSinceRebal,
        oorGraceExpired,
        driftPct,
        positionCenter,
      );
      if (rebalanced) return rebalanced;
      return frame.decidePhase2Hold(pos, null);
    });
  }
  // Phase 2: runner net-bleed/vol evaluation per undecided position.
  function runPhase2Evaluation(): Effect.Effect<void, Error> {
    return Effect.gen(function* () {
      for (const pos of frame.poolPositions) {
        if (frame.hotLane !== null && pos.positionMode === "hot-window") continue;
        if (frame.decidedPositionIds.has(pos.positionId)) continue;
        const decision = yield* frame.decidePhase2Position(pos);
        if (decision) {
          frame.rawDecisions.push(decision);
          if (decision.action === "EXIT") frame.poolExitFired = true;
        }
      }
    });
  }
  // Default HOLD: no decision produced anything — hold (or stop when gated).
  function pushDefaultHold(enterGateRejected: boolean): Effect.Effect<{ empty: boolean }, never> {
    return Effect.gen(function* () {
      if (frame.rawDecisions.length === 0 && !enterGateRejected) {
        const stalePos = frame.poolPositions.find((p) => frame.stalePositionIds.has(p.positionId));
        frame.rawDecisions.push({
          action: "HOLD",
          poolAddress: frame.poolAddress,
          confidence: 0.5,
          reasoning:
            stalePos !== undefined
              ? staleReadHoldReasoning(frame.staleSinceMsByPosition.get(stalePos.positionId) ?? 0)
              : `No strong signal. Fee/IL: ${frame.feeIlRatio.toFixed(2)}`,
        });
      }
      if (frame.rawDecisions.length === 0) {
        // An ENTER gate rejected with nothing else to do — mirror the legacy
        // early-return (the rejection was already audited by the gate).
        return { empty: true };
      }
      return { empty: false };
    });
  }
  frame.evaluateRunnerNetBleed = evaluateRunnerNetBleed;
  frame.volatilitySignalVerified = volatilitySignalVerified;
  frame.volatilityExitEligible = volatilityExitEligible;
  frame.volatilityExitDecision = volatilityExitDecision;
  frame.decidePhase2Exit = decidePhase2Exit;
  frame.runPhase2Rebalance = runPhase2Rebalance;
  frame.decidePhase2Hold = decidePhase2Hold;
  frame.paperNeverInRangeSinceEntry = paperNeverInRangeSinceEntry;
  frame.paperInRangeObservedFromSnapshots = paperInRangeObservedFromSnapshots;
  frame.paperSolBidFilled = paperSolBidFilled;
  frame.proveLiveUnfilledForChase = proveLiveUnfilledForChase;
  frame.chaseRunnerEligible = chaseRunnerEligible;
  frame.researchChaseBlockedByFill = researchChaseBlockedByFill;
  frame.maybeChaseUpRunner = maybeChaseUpRunner;
  frame.runnerRelistEligible = runnerRelistEligible;
  frame.maybeRelistRunner = maybeRelistRunner;
  frame.maybeRedistributePosition = maybeRedistributePosition;
  frame.phase2RebalanceDue = phase2RebalanceDue;
  frame.maybeRunnerReposition = maybeRunnerReposition;
  frame.maybeRunnerRepositionUnlessStale = maybeRunnerRepositionUnlessStale;
  frame.bidaskFlipHalfWidth = bidaskFlipHalfWidth;
  frame.buildBidaskFlipFacts = buildBidaskFlipFacts;
  frame.bidaskFlipDecision = bidaskFlipDecision;
  frame.maybeBidaskFlip = maybeBidaskFlip;
  frame.maybeRunnerRepositionOrFlip = maybeRunnerRepositionOrFlip;
  frame.bonusStageForPosition = bonusStageForPosition;
  frame.bonusStageHoldDecision = bonusStageHoldDecision;
  frame.maybePhase2GenericRebalance = maybePhase2GenericRebalance;
  frame.decidePhase2Position = decidePhase2Position;
  frame.runPhase2Evaluation = runPhase2Evaluation;
  frame.pushDefaultHold = pushDefaultHold;
}
