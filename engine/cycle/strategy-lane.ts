/**
 * `StrategyLane` contract (#889 Slice 1): one typed lane surface —
 * `match`, `sizeAndRange`, `exitOverlay` — replacing ad-hoc lane branching
 * over time.
 *
 * Slice 1 ships read-only adapters for the existing covered lanes (normal,
 * hot-window, launch, fallen-angel). They wrap the existing pure lane
 * classification / baseline range helper and the shared hot-window exit
 * verdict, so they are behavior-identical to today's lane rules and are NOT
 * yet driving execution dispatch (remaining slice work).
 *
 * Slice 3 wires offline replay onto this dispatch: the replay driver asks
 * the hot-window lane for its entry band and the shared exit overlay (incl.
 * the opt-in single-sided SOL bid geometry/verdict). Live dispatch keeps its
 * existing path byte-identical.
 */
import { baselineHalfWidthForBinStep, laneIdOfMode } from "../strategy-service.js";
import type { LaneId } from "../strategy-service.js";
import { isHotWindowSolBidQuote, resolveHotWindowSolBidBand } from "../hot-window-sol-bid.js";
import { evaluateHotWindowExitVerdict } from "./decide-pool.js";
import { bpsToFraction, type QuantizedPoolContext } from "./quantized-pool-context.js";

interface LaneSizeAndRange {
  readonly sizeMicro: bigint | null;
  readonly halfWidthBins: number | null;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
}

interface LaneExitOverlay {
  readonly exits: boolean;
  readonly tag: string | null;
  readonly reasoning: string | null;
}

export interface StrategyLane {
  readonly id: LaneId;
  readonly label: string;
  match(context: QuantizedPoolContext): boolean;
  sizeAndRange(context: QuantizedPoolContext): LaneSizeAndRange;
  exitOverlay(context: QuantizedPoolContext): LaneExitOverlay;
}

function effectiveLane(context: QuantizedPoolContext): LaneId {
  if (context.position !== null) return laneIdOfMode(context.position.positionMode);
  return context.policy.lane;
}

function baselineRange(context: QuantizedPoolContext) {
  const { binStep, activeBinId } = context.pool;
  if (binStep === null || activeBinId === null) {
    return { halfWidthBins: null, lowerBinId: null, upperBinId: null };
  }
  const halfWidthBins = baselineHalfWidthForBinStep(binStep);
  return {
    halfWidthBins,
    lowerBinId: activeBinId - halfWidthBins,
    upperBinId: activeBinId + halfWidthBins,
  };
}

const NO_EXIT_OVERLAY: LaneExitOverlay = Object.freeze({
  exits: false,
  tag: null,
  reasoning: null,
});

function rangeWithProposedSize(context: QuantizedPoolContext): LaneSizeAndRange {
  return {
    sizeMicro: context.account.proposedSizeMicro,
    ...baselineRange(context),
  };
}

/**
 * Opt-in hot-window single-sided SOL bid band (live lane geometry via
 * `resolveHotWindowSolBidBand`). Null when the knob is off so the lane stays
 * on its symmetric baseline byte-for-byte. When on, every guard fails closed
 * to a null range (non-SOL quote, infeasible width) — never a silently
 * narrowed band, mirroring the live ENTER skip.
 */
// oxlint-disable-next-line complexity -- opt-in SOL bid band resolution with fail-closed guards.
function hotWindowSolBidRange(context: QuantizedPoolContext): LaneSizeAndRange | null {
  const solBid = context.policy.hotWindow?.solBid;
  if (solBid === null || solBid === undefined) return null;
  const sizeMicro = context.policy.hotWindow?.entrySizeMicro ?? context.account.proposedSizeMicro;
  const { binStep, activeBinId } = context.pool;
  if (isHotWindowSolBidQuote(context.pool.quoteMint) && binStep !== null && activeBinId !== null) {
    const band = resolveHotWindowSolBidBand({
      binStep,
      activeBinId,
      depthPct: bpsToFraction(solBid.depthPctBps) ?? Number.NaN,
      topOffsetPct: bpsToFraction(solBid.topOffsetPctBps) ?? 0,
    });
    if (band.ok) {
      return {
        sizeMicro,
        halfWidthBins: Math.max(1, Math.floor(band.band.bins / 2)),
        lowerBinId: band.band.lowerBinId,
        upperBinId: band.band.upperBinId,
      };
    }
  }
  return { sizeMicro, halfWidthBins: null, lowerBinId: null, upperBinId: null };
}

const normalLane: StrategyLane = {
  id: "normal",
  label: "normal",
  match: (context) => effectiveLane(context) === "normal",
  sizeAndRange: rangeWithProposedSize,
  exitOverlay: () => NO_EXIT_OVERLAY,
};

const launchLane: StrategyLane = {
  id: "launch",
  label: "launch/runner",
  match: (context) => effectiveLane(context) === "launch",
  sizeAndRange: rangeWithProposedSize,
  exitOverlay: () => NO_EXIT_OVERLAY,
};

const fallenAngelLane: StrategyLane = {
  id: "fallen-angel",
  label: "fallen-angel",
  match: (context) => effectiveLane(context) === "fallen-angel",
  sizeAndRange: rangeWithProposedSize,
  exitOverlay: () => NO_EXIT_OVERLAY,
};

const hotWindowLane: StrategyLane = {
  id: "hot-window",
  label: "hot-window",
  match: (context) => effectiveLane(context) === "hot-window",
  sizeAndRange: (context) =>
    hotWindowSolBidRange(context) ?? {
      sizeMicro: context.policy.hotWindow?.entrySizeMicro ?? context.account.proposedSizeMicro,
      ...baselineRange(context),
    },
  exitOverlay: (context) => {
    const verdict = evaluateHotWindowExitVerdict(context);
    return { exits: verdict.fires, tag: verdict.tag, reasoning: verdict.reasoning };
  },
};

/** Registry in prospective-lane precedence order (hot-window > fallen-angel >
 *  launch/runner > normal). */
const STRATEGY_LANES: ReadonlyArray<StrategyLane> = Object.freeze([
  hotWindowLane,
  fallenAngelLane,
  launchLane,
  normalLane,
]);

/** First matching lane for a context (normal is the terminal fallback). */
export function matchStrategyLane(context: QuantizedPoolContext): StrategyLane {
  return STRATEGY_LANES.find((lane) => lane.match(context)) ?? normalLane;
}
