/**
 * Normal-lane maker-unwind wiring (MAKER_UNWIND_ENABLED, default OFF) and its
 * pure facts builder, split out of live-rebalance-evaluation.ts.
 */

import { classifyOorSideKernel } from "../blood-entry-subkernels.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import { taggedExitReason } from "../exit-reason.js";
import { evaluateLossMagnitudeKernel } from "../blood-exit-ta-guard-kernels.js";
import { evaluateMakerUnwindKernel, type ExitKernelDeps } from "./blood-exit-pipeline.js";
import { DEFAULT_TREMOR_EXIT_MIN_DROPS, TREMOR_EXIT_WINDOW_MS } from "../tremor-exit.js";
import { isStableOrSol } from "../market-gate.js";
import {
  type MakerUnwindForceExitReason,
  type MakerUnwindInput,
  type MakerUnwindOorSide,
  type MakerUnwindVerdict,
} from "../maker-unwind.js";
import { resolveEffectiveMaxPositionLossPct } from "../position-loss-cap.js";
import type { LaneId } from "../strategy-service.js";
import type { AgentDecision } from "../types.js";
import type { PositionRecord } from "../db-service.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { laneIdOf } from "./runtime-lane-helpers.js";

// ─── Normal-lane maker-unwind wiring (MAKER_UNWIND_ENABLED, default OFF) ────

/** Policy constants the wiring deliberately does not expose (the oracle owns
 *  them): the Ask band keeps one empty bin above the active bin (never
 *  Ask-at-active), and the net-edge floor / downtrend floor mirror the
 *  `engine/maker-unwind.ts` defaults. */
const MAKER_UNWIND_MIN_EXPECTED_SAVE_BPS = 30;
const MAKER_UNWIND_MAX_DOWNTREND_BPS = -300;
const MAKER_UNWIND_FALLBACK_TAKER_IMPACT_PCT = 0.005;
/** Bound on tracked windows (in-process, pruned on close/recovery). */
export const MAKER_UNWIND_MAX_TRACKED_WINDOWS = 1024;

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
  // Same fee-included PnL basis as the loss cap (current + claimed fees +
  // claimed rewards − deposited); unclaimed fees live outside currentValueUsd
  // and are never double-counted. Unknown/malformed basis stays NaN (the
  // kernel then fails safe as invalid-input) instead of leaking Infinity.
  if (!Number.isFinite(facts.depositedUsd) || !(facts.depositedUsd > 0)) return Number.NaN;
  if (
    !Number.isFinite(facts.currentValueUsd) ||
    !Number.isFinite(facts.cumulativeFeesClaimedUsd) ||
    !Number.isFinite(facts.cumulativeRewardsClaimedUsd) ||
    facts.cumulativeFeesClaimedUsd < 0 ||
    facts.cumulativeRewardsClaimedUsd < 0
  ) {
    return Number.NaN;
  }
  const pnlUsd =
    facts.currentValueUsd +
    facts.cumulativeFeesClaimedUsd +
    facts.cumulativeRewardsClaimedUsd -
    facts.depositedUsd;
  if (!Number.isFinite(pnlUsd)) return Number.NaN;
  const rawBps = (pnlUsd / facts.depositedUsd) * 10_000;
  if (!Number.isFinite(rawBps)) return Number.NaN;
  // Floor keeps a marginal loss on the conservative side of the stop.
  return Math.floor(rawBps);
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
  lossCapBreached: boolean,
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
    lossCapBreached,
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
  const lossCapBreached = await evaluateLossMagnitudeKernel(
    {
      depositedUsd: facts.depositedUsd,
      currentValueUsd: facts.currentValueUsd,
      cumulativeFeesClaimedUsd: facts.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: facts.cumulativeRewardsClaimedUsd,
      maxLossPct: facts.maxPositionLossPct,
    },
    deps,
  );
  return evaluateMakerUnwindKernel(
    makerUnwindInputFor(facts, oorSide, lossCapBreached),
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
  const oorSide =
    (await classifyOorSideKernel(facts.lowerBinId, facts.upperBinId, facts.activeBinId)) ?? "in";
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
  // Same validity domain as resolveModeledBaseFeeRate: a base fee >= 100% is
  // malformed data and must not fabricate maker edge.
  if (baseFeePct != null && Number.isFinite(baseFeePct) && baseFeePct > 0 && baseFeePct < 100) {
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
  const gasKnown = Number.isFinite(gasSol) && gasSol >= 0;
  const priceKnown = Number.isFinite(solPriceUsd) && solPriceUsd > 0;
  const gasCostUsd = gasKnown && priceKnown ? gasSol * solPriceUsd : 0;
  return {
    relistGasCostUsd: Number.isFinite(gasCostUsd) ? gasCostUsd : 0,
    // A non-finite gas knob is UNKNOWN, not free relist gas.
    relistGasCostKnown: gasKnown && priceKnown && Number.isFinite(gasCostUsd),
  };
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
    lane: laneIdOf(pos.positionMode),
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
export function makerUnwindTracker(rt: LiveProgramRuntime): Map<string, number> {
  const existing = rt.makerUnwindStartedAtMs;
  if (existing !== undefined) return existing;
  const created = new Map<string, number>();
  rt.makerUnwindStartedAtMs = created;
  return created;
}
