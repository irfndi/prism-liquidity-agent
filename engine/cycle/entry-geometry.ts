import type { AppConfig } from "../config-service.js";
import type { ValuedBinUsd } from "../fee-capture.js";
import { dipOffsetBinsForPct } from "../strategy-service.js";
import type { BinCrowdingMetrics } from "../bin-crowding.js";
import { binCrowdingGateConfig, evaluateBinCrowdingGate } from "./bin-crowding-gate.js";
import { planRunnerSellLadder } from "./runner-sell-ladder.js";
import {
  SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT,
  resolveSolBidBand,
  solBidResearchActive,
  type SolBidBandOk,
} from "../sol-bid-research.js";
import type { PaperLadderSplit } from "../paper-ledger.js";
import type { AgentDecision, EntrySingleSidedSide, PoolState } from "../types.js";
import { MIN_ENTRY_EMPTY_BIN_MARGIN, fitsBelowMarketBand } from "../entry-range-guard.js";
import type { StrategyApi } from "../services.js";

/**
 * Entry-geometry kernel shared by the scan loop and both ENTER dispatchers:
 * runner lane shape (dip band / sell ladder), the bonded gate plan, and the
 * exact ranges a dispatcher would fund for the bin-crowding screen. Extracted
 * from `program.ts` (Phase 1 pure leaf extraction) so gate and dispatch read
 * one implementation.
 */

/** Runner-lane entry shape: dip-anchored below-market ladder for LAUNCH entries. */
export function isRunnerLaunchEntry(
  launchRunnerModeEnabled: boolean | undefined,
  positionMode: AgentDecision["positionMode"],
  inLaunchScan: boolean,
  runner: boolean,
): boolean {
  return launchRunnerModeEnabled === true && positionMode === "launch" && (inLaunchScan || runner);
}

/** Dip offset below the active bin for a runner-lane entry. */
export function resolveRunnerDipOffset(binStep: number, dipPct: number | undefined): number {
  return dipOffsetBinsForPct(binStep, dipPct ?? 0.12);
}

/** Runner half-width within the operator risk cap and clear of the active bin. */
export function clampRunnerHalfWidth(
  dipOffsetBins: number,
  halfWidthBins: number | undefined,
  maxRebalanceRangeBins: number | undefined,
): number {
  return Math.max(
    1,
    Math.min(
      halfWidthBins ?? 5,
      // The band's near edge must stay one empty bin below the active bin
      // (`entry-range-guard` refuses a flush band), so the width cap is the
      // dip depth minus the active bin AND minus that empty bin.
      Math.floor(Math.abs(dipOffsetBins)) - 1 - MIN_ENTRY_EMPTY_BIN_MARGIN,
      Math.floor((maxRebalanceRangeBins ?? 100) / 2),
    ),
  );
}

export type RunnerBandConfig = Pick<
  AppConfig,
  | "solBidResearchEnabled"
  | "paperTrading"
  | "solBidResearchDepthPct"
  | "launchRunnerDipPct"
  | "launchRunnerHalfWidthBins"
  | "maxRebalanceRangeBins"
>;

export type RunnerBandGeometryResult =
  | {
      readonly ok: true;
      readonly dipOffsetBins: number;
      readonly halfWidthBins: number;
      readonly researchBand: SolBidBandOk | null;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly researchBand: null;
    };

export type RunnerSellLadderConfig = Pick<
  AppConfig,
  | "runnerSellLadderEnabled"
  | "runnerSellLadderGapBins"
  | "runnerSellLadderHalfWidthBins"
  | "maxRebalanceRangeBins"
>;

/**
 * Resolved runner-lane entry shape: a dip-anchored bid ladder, or the opt-in
 * above-market sell ladder when that lane is on. Shared by dispatch and the
 * ENTER-tail crowding gate so both describe the SAME range. Null for
 * non-runner entries.
 */
export interface RunnerEntryGeometry {
  readonly dipOffsetBins: number;
  readonly halfWidthBins: number | null;
  readonly singleSidedSide: EntrySingleSidedSide | undefined;
  /**
   * Explicit applied bounds when the sell ladder is on. Passing them (instead
   * of only an offset + half-width) makes the band ineligible for the generic
   * paper ladder split, which would otherwise widen one leg across the active
   * bin and fund a shape the lane never approved.
   */
  readonly bounds: { readonly lowerBinId: number; readonly upperBinId: number } | null;
}

/**
 * Runner geometry resolution result. `ok:false` means the entry IS a runner
 * entry but its approved band is infeasible (the paper SOL deep-bid research
 * band cannot cover the requested depth within the width cap, or its inputs
 * are invalid). Callers MUST skip the entry fail-closed — substituting the
 * normal entry range would silently fund a shape the research lane never
 * approved and pollute the paper A/B. Null (not a runner entry) stays the
 * only "no runner geometry" outcome.
 */
export type RunnerEntryGeometryResult =
  | { readonly ok: true; readonly geometry: RunnerEntryGeometry }
  | { readonly ok: false; readonly reason: string };

export function resolveRunnerEntryGeometry(
  config: RunnerSellLadderConfig & RunnerBandConfig,
  binStep: number,
  activeBinId: number,
  runnerLaunchEntry: boolean,
): RunnerEntryGeometryResult | null {
  if (!runnerLaunchEntry) return null;
  // The isolated paper SOL deep-bid research lane owns its geometry: when it is
  // active, the sell ladder is NOT consulted, so an approved deep bid is never
  // replaced by an above-market X ask (the experiment would fund the opposite
  // side of the book from the one its gate approved). Ordinary runners with the
  // sell-ladder flag still get the X ask.
  const researchActive = solBidResearchActive(config.solBidResearchEnabled, config.paperTrading);
  const ladder = researchActive ? null : resolveRunnerSellLadderPlan(config, activeBinId, true);
  if (ladder?.applied === true && ladder.lowerBinId !== null && ladder.upperBinId !== null) {
    return {
      ok: true,
      geometry: {
        dipOffsetBins: ladder.dipOffsetBins ?? 0,
        halfWidthBins: ladder.halfWidthBins,
        singleSidedSide: "x",
        bounds: { lowerBinId: ladder.lowerBinId, upperBinId: ladder.upperBinId },
      },
    };
  }
  const band = resolveRunnerBandGeometry(config, binStep);
  if (!band.ok) {
    return { ok: false, reason: band.reason };
  }
  return {
    ok: true,
    geometry: {
      dipOffsetBins: band.dipOffsetBins,
      halfWidthBins: band.halfWidthBins,
      singleSidedSide: band.dipOffsetBins !== 0 ? "y" : undefined,
      bounds: null,
    },
  };
}

/** Human-readable crowding metrics for the audited skip reason. */
export function binCrowdingMetricsSummary(metrics: BinCrowdingMetrics | null): string {
  if (metrics === null) return "metrics unavailable";
  const weighted = (metrics.weightedProRataShare * 100).toFixed(1);
  const worst = (metrics.worstBinShare * 100).toFixed(1);
  return (
    `weighted share ${weighted}%, worst bin ${worst}%, ` +
    `${metrics.contestedBinCount}/${metrics.rangeBinCount} contested`
  );
}

/** Bonded entry shape the quality gates screen (same resolvers as dispatch). */
export interface GateEntryPlan {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly dipOffsetBins: number;
  readonly halfWidthBins: number;
  /** True when the decision carries explicit asym bounds (support-range lane). */
  readonly explicitBounds: boolean;
}

/**
 * Gate-plan resolution result. `ok:false` carries the infeasible-runner-band
 * reason: the quality gates (and dispatch) must skip the entry instead of
 * screening/funding the normal range the lane never approved.
 */
export type GateEntryPlanResult =
  | { readonly ok: true; readonly plan: GateEntryPlan }
  | { readonly ok: false; readonly reason: string };

type EntryGatePlanInput = {
  readonly decision: Pick<AgentDecision, "entrySupportRange" | "entryDipOffsetBins">;
  readonly pool: Pick<PoolState, "activeBinId" | "binStep">;
  readonly rangeHalfWidth: number;
  readonly runnerEntry: boolean;
  readonly config: RunnerSellLadderConfig & RunnerBandConfig;
  readonly strategy: Pick<StrategyApi, "recommendBinRange">;
};

/** Explicit-bounds (sell ladder) gate plan for an applied runner geometry. */
function explicitBoundsGatePlan(
  geometry: RunnerEntryGeometry & {
    readonly bounds: { readonly lowerBinId: number; readonly upperBinId: number };
  },
  rangeHalfWidth: number,
): GateEntryPlanResult {
  return {
    ok: true,
    plan: {
      lowerBinId: geometry.bounds.lowerBinId,
      upperBinId: geometry.bounds.upperBinId,
      dipOffsetBins: geometry.dipOffsetBins,
      halfWidthBins: geometry.halfWidthBins ?? rangeHalfWidth,
      explicitBounds: true,
    },
  };
}

/** Dip-band gate plan: runner geometry wins, then the decision's dip fields. */
function dipGatePlan(
  geometry: RunnerEntryGeometry | null,
  input: EntryGatePlanInput,
): GateEntryPlanResult {
  const dipOffsetBins = geometry?.dipOffsetBins ?? input.decision.entryDipOffsetBins ?? 0;
  const halfWidthBins = geometry?.halfWidthBins ?? input.rangeHalfWidth;
  const bounds = input.strategy.recommendBinRange(
    input.pool.activeBinId,
    input.pool.binStep,
    halfWidthBins,
    dipOffsetBins,
  );
  return {
    ok: true,
    plan: {
      lowerBinId: bounds.lowerBinId,
      upperBinId: bounds.upperBinId,
      dipOffsetBins,
      halfWidthBins,
      explicitBounds: false,
    },
  };
}

/** Runner-geometry gate plan: explicit ladder bounds, dip band, or refusal. */
function runnerGatePlan(
  result: RunnerEntryGeometryResult | null,
  input: EntryGatePlanInput,
): GateEntryPlanResult {
  if (result?.ok === false) {
    return { ok: false, reason: result.reason };
  }
  const geometry = result?.geometry ?? null;
  const bounds = geometry?.bounds ?? null;
  if (geometry !== null && bounds !== null) {
    return explicitBoundsGatePlan({ ...geometry, bounds }, input.rangeHalfWidth);
  }
  return dipGatePlan(geometry, input);
}

export function resolveEntryGatePlan(input: EntryGatePlanInput): GateEntryPlanResult {
  const support = input.decision.entrySupportRange;
  if (support !== undefined) {
    return {
      ok: true,
      plan: {
        lowerBinId: support.lowerBinId,
        upperBinId: support.upperBinId,
        dipOffsetBins: 0,
        halfWidthBins: input.rangeHalfWidth,
        explicitBounds: true,
      },
    };
  }
  const result = resolveRunnerEntryGeometry(
    input.config,
    input.pool.binStep,
    input.pool.activeBinId,
    input.runnerEntry,
  );
  return runnerGatePlan(result, input);
}

/** One range the crowding gate must screen (single or ladder leg). */
export interface CrowdingLeg {
  readonly label: string;
  readonly sizeUsd: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
}

/**
 * Shared crowding screen: the first leg the bin-crowding gate blocks, or null.
 * Used by BOTH ENTER dispatchers (in-slot tail and idle redeploy) so one gate
 * implementation governs every path that spends capital.
 */
export function firstCrowdingBlocker(input: {
  readonly legs: ReadonlyArray<CrowdingLeg>;
  readonly valuedBins: ReadonlyArray<ValuedBinUsd> | null;
  readonly config: Parameters<typeof binCrowdingGateConfig>[0];
  readonly activeBinId: number;
  readonly coverageLowerBinId: number | null;
  readonly coverageUpperBinId: number | null;
}): {
  readonly reason: string;
  readonly label: string;
  readonly metrics: BinCrowdingMetrics | null;
} | null {
  const gateConfig = binCrowdingGateConfig(input.config);
  for (const leg of input.legs) {
    const gate = evaluateBinCrowdingGate({
      config: gateConfig,
      valuedBins: input.valuedBins,
      activeBinId: input.activeBinId,
      lowerBinId: leg.lowerBinId,
      upperBinId: leg.upperBinId,
      positionSizeUsd: leg.sizeUsd,
      coverageLowerBinId: input.coverageLowerBinId,
      coverageUpperBinId: input.coverageUpperBinId,
    });
    if (gate.blocked) {
      return { reason: gate.reason, label: leg.label, metrics: gate.metrics };
    }
  }
  return null;
}

/**
 * Ranges an execution plan would actually FUND, for the crowding screen. One
 * source of truth shared by the gate and the dispatcher:
 * - explicit bounds (support-range lane or runner sell ladder) → that ONE band;
 * - a paper ladder split → the tight + wide legs at their dispatched widths;
 * - otherwise → the single plan band.
 */
export function crowdingLegsForExecutionPlan(input: {
  readonly bounds: { readonly lowerBinId: number; readonly upperBinId: number } | undefined;
  readonly dipOffsetBins: number;
  readonly halfWidthBins: number;
  readonly positionSizeUsd: number;
  readonly ladderSplit: PaperLadderSplit | null;
  readonly strategy: Pick<StrategyApi, "recommendBinRange">;
  readonly pool: Pick<PoolState, "activeBinId" | "binStep">;
}): ReadonlyArray<CrowdingLeg> {
  if (input.bounds !== undefined) {
    return [
      {
        label: "single",
        sizeUsd: input.positionSizeUsd,
        lowerBinId: input.bounds.lowerBinId,
        upperBinId: input.bounds.upperBinId,
      },
    ];
  }
  const split = input.ladderSplit;
  if (split === null) {
    const bounds = input.strategy.recommendBinRange(
      input.pool.activeBinId,
      input.pool.binStep,
      input.halfWidthBins,
      input.dipOffsetBins,
    );
    return [
      {
        label: "single",
        sizeUsd: input.positionSizeUsd,
        lowerBinId: bounds.lowerBinId,
        upperBinId: bounds.upperBinId,
      },
    ];
  }
  return [
    { label: "tight", halfWidth: split.tightHalf },
    { label: "wide", halfWidth: split.wideHalf },
  ].map((leg) => {
    const bounds = input.strategy.recommendBinRange(
      input.pool.activeBinId,
      input.pool.binStep,
      leg.halfWidth,
      input.dipOffsetBins,
    );
    return {
      label: leg.label,
      sizeUsd: split.halfSizeUsd,
      lowerBinId: bounds.lowerBinId,
      upperBinId: bounds.upperBinId,
    };
  });
}

/**
 * Runner eligibility for an IDLE-REDEPLOY candidate. The lane is a property of
 * the POOL (captured at candidate time), never of the redeploy decision — a
 * redeploy decision carries no `positionMode`, so deriving the lane from it
 * always missed the runner and funded the opposite side of the book.
 */
export function resolveRedeployRunnerLane(input: {
  readonly runner: boolean;
  readonly launchRunnerModeEnabled: boolean | undefined;
  readonly researchActive: boolean;
}): boolean {
  if (!input.runner) return false;
  return input.launchRunnerModeEnabled === true || input.researchActive;
}

/**
 * Opt-in sell-ladder plan for a runner entry (null when the lane is off or the
 * decision is not a runner entry).
 */
function resolveRunnerSellLadderPlan(
  config: RunnerSellLadderConfig,
  activeBinId: number,
  runnerLaunchEntry: boolean,
): ReturnType<typeof planRunnerSellLadder> | null {
  if (!runnerLaunchEntry || config.runnerSellLadderEnabled !== true) return null;
  return planRunnerSellLadder(
    {
      enabled: true,
      gapBins: config.runnerSellLadderGapBins,
      halfWidthBins: config.runnerSellLadderHalfWidthBins,
      maxRebalanceRangeBins: config.maxRebalanceRangeBins,
    },
    activeBinId,
  );
}

/**
 * Resolve the runner-lane band geometry. Inert by default: non-research
 * configs keep the original dip-offset/tight-width math bit-identical. When
 * the paper-only SOL deep-bid research lane is active, its flat deep band
 * replaces the geometry (bounded by the configured MAX_REBALANCE_RANGE_BINS
 * risk cap; infeasible depth/width fails closed so dispatch rejects the entry
 * rather than silently shrinking the hypothesis).
 */
export function resolveRunnerBandGeometry(
  config: RunnerBandConfig,
  binStep: number,
): RunnerBandGeometryResult {
  if (!solBidResearchActive(config.solBidResearchEnabled, config.paperTrading)) {
    const dipOffset = resolveRunnerDipOffset(binStep, config.launchRunnerDipPct);
    const halfWidth = clampRunnerHalfWidth(
      dipOffset,
      config.launchRunnerHalfWidthBins,
      config.maxRebalanceRangeBins,
    );
    // A dip too shallow to hold any band with the guard's empty-bin margin has
    // no legal shape at all: fail closed so dispatch skips the entry instead of
    // planning a band `entry-range-guard` will refuse to broadcast.
    if (!fitsBelowMarketBand(dipOffset, halfWidth)) {
      return {
        ok: false,
        reason: `[runner-band] dip depth ${Math.abs(dipOffset)} bin(s) cannot hold a ${halfWidth}-bin band with ${MIN_ENTRY_EMPTY_BIN_MARGIN} empty bin(s) of margin (binStep=${binStep}, dipPct=${config.launchRunnerDipPct ?? 0.12})`,
        researchBand: null,
      };
    }
    return {
      ok: true,
      dipOffsetBins: dipOffset,
      halfWidthBins: halfWidth,
      researchBand: null,
    };
  }
  const depthPct = config.solBidResearchDepthPct ?? SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT;
  const maxWidthBins = Math.max(3, Math.floor(config.maxRebalanceRangeBins ?? 200) + 1);
  const band = resolveSolBidBand({ binStep, depthPct, maxWidthBins });
  if (!band.feasible) {
    return {
      ok: false,
      reason:
        band.requiredBinCount === null
          ? `[sol-bid-range] invalid band inputs (binStep=${binStep}, depthPct=${depthPct})`
          : `[sol-bid-range] depth ${(depthPct * 100).toFixed(0)}% needs ${band.requiredBinCount} bins > cap ${band.maxWidthBins} (binStep=${binStep})`,
      researchBand: null,
    };
  }
  return {
    ok: true,
    dipOffsetBins: band.dipOffsetBins,
    halfWidthBins: band.halfWidthBins,
    researchBand: band,
  };
}
