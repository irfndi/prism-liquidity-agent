import type { AppConfig } from "../config-service.js";
import type { ValuedBinUsd } from "../fee-capture.js";
import { dipOffsetBinsForPct } from "../strategy-service.js";
import type { BinCrowdingMetrics } from "../bin-crowding.js";
import { binCrowdingGateConfig, evaluateBinCrowdingGate } from "./bin-crowding-gate.js";
import { planRunnerSellLadder } from "./runner-sell-ladder.js";
import {
  SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT,
  resolveSolBidBand,
  type SolBidBandOk,
} from "../sol-bid-research.js";
import {
  HOT_WINDOW_SOL_BID_DEFAULT_DEPTH_PCT,
  buildHotWindowSolBidPlan,
  isHotWindowSolBidQuote,
  resolveHotWindowSolBidBand,
} from "../hot-window-sol-bid.js";
import { MAX_SINGLE_POSITION_WIDTH_BINS } from "../strategy-service.js";
import type { BloodEntryKernelDecisions } from "./blood-entry-decisions.js";
import type { PaperLadderSplit } from "../paper-ledger.js";
import type {
  AgentDecision,
  BelowSpotBidAskPlan,
  EntrySingleSidedSide,
  EntryStrategySpec,
  PoolState,
} from "../types.js";
import { MIN_ENTRY_EMPTY_BIN_MARGIN } from "../entry-range-guard.js";
import type { StrategyApi } from "../services.js";

/**
 * Entry-geometry kernel shared by the scan loop and both ENTER dispatchers:
 * runner lane shape (dip band / sell ladder), the bonded gate plan, and the
 * exact ranges a dispatcher would fund for the bin-crowding screen. Extracted
 * from `program.ts` (Phase 1 pure leaf extraction) so gate and dispatch read
 * one implementation.
 */

/**
 * Runner-lane entry shape: dip-anchored below-market ladder for LAUNCH entries.
 * Blood primary: the `runner-guards` provenance kernel is the only decision
 * source; an absent decision (worker unavailable) fails closed to false.
 */
export function isRunnerLaunchEntry(bloodDecision: boolean | undefined): boolean {
  return bloodDecision === true;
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

/** Hot-window single-sided SOL bid knobs (OFF by default). */
export type HotWindowSolBidConfig = Pick<
  AppConfig,
  "hotWindowSingleSidedSolEnabled" | "hotWindowSolBidDepthPct" | "hotWindowSolBidTopOffsetPct"
>;

export type HotWindowSolBidPlanResult =
  | { readonly ok: true; readonly plan: BelowSpotBidAskPlan }
  | { readonly ok: false; readonly reason: string };

/**
 * Plan the hot-window single-sided SOL below-market bid for a pool: the exact
 * explicit band a dispatcher will fund. The lane attaches the plan to the
 * ENTER decision, so the ENTER quality gates, the live/paper executors and the
 * recorded position all read ONE band.
 *
 * Fail-closed and explicit: a non-SOL quote leg or a depth wider than one
 * Meteora position can hold yields a `[hot-window-sol-bid]` reason the caller
 * skips on — never a silently narrowed or re-quoted band.
 */
export function planHotWindowSolBid(input: {
  readonly pool: Pick<PoolState, "binStep" | "activeBinId"> & {
    readonly tokenY?: string | null | undefined;
  };
  readonly config: HotWindowSolBidConfig;
  readonly strategySpec: EntryStrategySpec;
}): HotWindowSolBidPlanResult {
  if (!isHotWindowSolBidQuote(input.pool.tokenY)) {
    return {
      ok: false,
      reason:
        `[hot-window-sol-bid] pool quote leg ${String(input.pool.tokenY)} is not SOL — ` +
        `a single-sided SOL bid requires token Y = SOL (refusing to deploy the wrong quote token)`,
    };
  }
  const band = resolveHotWindowSolBidBand({
    binStep: input.pool.binStep,
    activeBinId: input.pool.activeBinId,
    depthPct: input.config.hotWindowSolBidDepthPct ?? HOT_WINDOW_SOL_BID_DEFAULT_DEPTH_PCT,
    topOffsetPct: input.config.hotWindowSolBidTopOffsetPct ?? 0,
  });
  if (!band.ok) return { ok: false, reason: band.reason };
  return {
    ok: true,
    plan: buildHotWindowSolBidPlan(band.band, input.strategySpec),
  };
}

type HotWindowSolBidGateResult =
  | { readonly ok: true; readonly lowerBinId: number; readonly upperBinId: number }
  | { readonly ok: false; readonly reason: string };

/**
 * Validate a decision's carried below-spot plan as a hot-window SOL bid
 * (`null` when the decision is not one). Defense-in-depth at the ENTER gates:
 * the lane's planner is the single source of a bid band, and this guard makes
 * a stale or malformed plan un-fundable instead of screening bounds the
 * adapter would reject on-chain (non-SOL quote, forced-X side, a band not
 * strictly below market, or more bins than one position can hold).
 */
function hotWindowSolBidPlanViolation(
  plan: BelowSpotBidAskPlan,
  tokenY: string | null | undefined,
  activeBinId: number,
): string | null {
  if (!isHotWindowSolBidQuote(tokenY)) {
    return `pool quote leg ${String(tokenY)} is not SOL — refusing to deploy the wrong quote token`;
  }
  if (plan.forceSingleSided !== "y") {
    return "plan is not a forced quote-leg deposit; the SOL bid funds the quote leg only";
  }
  if (!Number.isInteger(plan.lowerBinId) || !Number.isInteger(plan.upperBinId)) {
    return `non-integer plan bounds ${plan.lowerBinId}..${plan.upperBinId}`;
  }
  if (plan.lowerBinId > plan.upperBinId) {
    return `inverted plan bounds ${plan.lowerBinId}..${plan.upperBinId}`;
  }
  // The band must keep the entry-range guard's empty-bin margin: the top edge
  // sits at least `1 + MIN_ENTRY_EMPTY_BIN_MARGIN` bins below the active bin.
  // The configurable top offset only pushes it FURTHER down, so any upper edge
  // at or below that floor is accepted verbatim.
  const minUpperBinId = activeBinId - (1 + MIN_ENTRY_EMPTY_BIN_MARGIN);
  if (!(plan.upperBinId <= minUpperBinId)) {
    return `plan band ${plan.lowerBinId}..${plan.upperBinId} keeps less than ${1 + MIN_ENTRY_EMPTY_BIN_MARGIN} empty bin(s) below active bin ${activeBinId}`;
  }
  const bins = plan.upperBinId - plan.lowerBinId + 1;
  if (bins > MAX_SINGLE_POSITION_WIDTH_BINS) {
    return `plan band spans ${bins} bins > cap ${MAX_SINGLE_POSITION_WIDTH_BINS} — refusing to fund a range one position cannot hold`;
  }
  return null;
}

function resolveHotWindowSolBidEntryGeometry(input: {
  readonly decision: Pick<AgentDecision, "positionMode" | "entryBelowSpotBidAsk">;
  readonly pool: Pick<PoolState, "binStep" | "activeBinId"> & {
    readonly tokenY?: string | null | undefined;
  };
  readonly config: HotWindowSolBidConfig;
}): HotWindowSolBidGateResult | null {
  if (input.config.hotWindowSingleSidedSolEnabled !== true) return null;
  if (input.decision.positionMode !== "hot-window") return null;
  const plan = input.decision.entryBelowSpotBidAsk;
  if (plan === undefined) return null;
  const violation = hotWindowSolBidPlanViolation(plan, input.pool.tokenY, input.pool.activeBinId);
  if (violation !== null) return { ok: false, reason: `[hot-window-sol-bid] ${violation}` };
  return { ok: true, lowerBinId: plan.lowerBinId, upperBinId: plan.upperBinId };
}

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

// oxlint-disable-next-line complexity -- optional batched sol-bid/entry-band decisions add short-circuit branches.
export function resolveRunnerEntryGeometry(
  config: RunnerSellLadderConfig & RunnerBandConfig,
  binStep: number,
  activeBinId: number,
  runnerLaunchEntry: boolean,
  decisions?: BloodEntryKernelDecisions,
): RunnerEntryGeometryResult | null {
  if (!runnerLaunchEntry) return null;
  // The isolated paper SOL deep-bid research lane owns its geometry: when it is
  // active, the sell ladder is NOT consulted, so an approved deep bid is never
  // replaced by an above-market X ask (the experiment would fund the opposite
  // side of the book from the one its gate approved). Ordinary runners with the
  // sell-ladder flag still get the X ask. Blood primary: the `sol-bid` lane
  // decision is required; a missing verdict fails the runner geometry closed.
  const researchActive = decisions?.solBidResearchActive;
  if (researchActive === undefined) {
    return {
      ok: false,
      reason:
        "[sol-bid-range] Blood sol-bid kernel decision unavailable — refusing runner entry geometry",
    };
  }
  const entryAdmitted = decisions?.solBidEntryAdmitted;
  if (entryAdmitted === undefined) {
    return {
      ok: false,
      reason:
        "[sol-bid-range] Blood sol-bid entry kernel decision unavailable — refusing runner entry geometry",
    };
  }
  if (!entryAdmitted) {
    return {
      ok: false,
      reason: "[sol-bid-range] Blood sol-bid entry kernel refused the band geometry",
    };
  }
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
  const band = resolveRunnerBandGeometry(config, binStep, decisions);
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
  readonly decision: Pick<
    AgentDecision,
    | "entrySupportRange"
    | "entryDipOffsetBins"
    | "entryBelowSpotBidAsk"
    | "positionMode"
    | "entrySingleSidedSide"
  >;
  readonly pool: Pick<PoolState, "activeBinId" | "binStep"> & {
    readonly tokenY?: string | null | undefined;
  };
  readonly rangeHalfWidth: number;
  readonly runnerEntry: boolean;
  readonly config: RunnerSellLadderConfig & RunnerBandConfig & HotWindowSolBidConfig;
  readonly strategy: Pick<StrategyApi, "recommendBinRange">;
  readonly bloodDecisions?: BloodEntryKernelDecisions | undefined;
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
  // Hot-window single-sided SOL bid (opt-in): the lane stamps the forced quote
  // leg; one shared resolver feeds the gates and dispatch, so the screened and
  // funded bands cannot drift. An infeasible band fails the gate plan closed.
  const hotBid = resolveHotWindowSolBidEntryGeometry({
    decision: input.decision,
    pool: input.pool,
    config: input.config,
  });
  if (hotBid !== null) {
    if (!hotBid.ok) return { ok: false, reason: hotBid.reason };
    return {
      ok: true,
      plan: {
        lowerBinId: hotBid.lowerBinId,
        upperBinId: hotBid.upperBinId,
        dipOffsetBins: 0,
        halfWidthBins: hotBid.upperBinId - hotBid.lowerBinId + 1,
        explicitBounds: true,
      },
    };
  }
  const bidAsk = input.decision.entryBelowSpotBidAsk;
  if (bidAsk !== undefined) {
    return {
      ok: true,
      plan: {
        lowerBinId: bidAsk.lowerBinId,
        upperBinId: bidAsk.upperBinId,
        dipOffsetBins: -bidAsk.dipOffsetBins,
        halfWidthBins: Math.max(0, (bidAsk.upperBinId - bidAsk.lowerBinId) / 2),
        explicitBounds: true,
      },
    };
  }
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
    input.bloodDecisions,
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
// oxlint-disable-next-line complexity -- optional batched sol-bid/entry-band decisions add short-circuit branches.
export function resolveRunnerBandGeometry(
  config: RunnerBandConfig,
  binStep: number,
  decisions?: BloodEntryKernelDecisions,
): RunnerBandGeometryResult {
  const researchActive = decisions?.solBidResearchActive;
  if (researchActive === undefined) {
    return {
      ok: false,
      reason:
        "[sol-bid-range] Blood sol-bid kernel decision unavailable — refusing runner band geometry",
      researchBand: null,
    };
  }
  if (!researchActive) {
    const dipOffset = resolveRunnerDipOffset(binStep, config.launchRunnerDipPct);
    const halfWidth = clampRunnerHalfWidth(
      dipOffset,
      config.launchRunnerHalfWidthBins,
      config.maxRebalanceRangeBins,
    );
    if (decisions?.entryBand === undefined) {
      return {
        ok: false,
        reason: "[runner-band] Blood entry-band kernel decision unavailable — refusing runner band",
        researchBand: null,
      };
    }
    const bandFits =
      decisions.entryBand.dipOffset === dipOffset && decisions.entryBand.halfWidth === halfWidth
        ? decisions.entryBand.fits
        : false;
    // A dip too shallow to hold any band with the guard's empty-bin margin has
    // no legal shape at all: fail closed so dispatch skips the entry instead of
    // planning a band `entry-range-guard` will refuse to broadcast.
    if (!bandFits) {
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
  const widthDecision = decisions?.solBidWidth;
  // Blood primary: the `sol-bid` width verdict is required; a missing or
  // mismatched decision fails the band closed (never admits an unverified width).
  const band = resolveSolBidBand(
    { binStep, depthPct, maxWidthBins },
    (requiredBinCount, cap) =>
      widthDecision !== undefined &&
      widthDecision.binCount === requiredBinCount &&
      widthDecision.maxWidthBins === cap &&
      widthDecision.ok,
  );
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
