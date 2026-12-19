/**
 * Opt-in runner sell-ladder geometry (paper-first).
 *
 * A runner entry normally anchors a single-sided-Y bid ladder BELOW market so
 * a shakeout fills it cheaply. The sell ladder is the mirror posture: when
 * the runner is already extended (or the operator wants to harvest strength),
 * enter wholly ABOVE the active bin with single-sided token-X asks so a rising
 * price sells the acquired bag into the bid instead of chasing it.
 *
 * Geometry: `RUNNER_SELL_LADDER_GAP_BINS` empty bins sit above the active bin,
 * then a symmetric `RUNNER_SELL_LADDER_HALF_WIDTH_BINS` band of X-holding
 * bins. The returned `dipOffsetBins` is positive and feeds the existing
 * `recommendBinRange(active, step, halfWidth, offset)` path, so the resulting
 * lower bound is `active + gap + 1` — strictly above the active bin, which is
 * exactly what `engine/entry-range-guard.ts` requires for forced
 * single-sided-X (`forcedXSupport`). No new adapter path is involved.
 *
 * Off by default: with the flag down the plan is inert and the launch/runner
 * lanes keep their existing dip ladder bit-for-bit.
 */

export interface RunnerSellLadderInput {
  readonly enabled: boolean;
  /** Empty bins between the active bin and the first ask bin (default 1). */
  readonly gapBins?: number | undefined;
  /** Half-width of the ask band in bins (default 5). */
  readonly halfWidthBins?: number | undefined;
  /** Operator full-range cap (MAX_REBALANCE_RANGE_BINS). */
  readonly maxRebalanceRangeBins?: number | undefined;
}

export interface RunnerSellLadderPlan {
  readonly applied: boolean;
  /** First ask bin (active + gap + 1) when applied. */
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  /** Positive offset for `recommendBinRange`, null when not applied. */
  readonly dipOffsetBins: number | null;
  readonly halfWidthBins: number | null;
  readonly singleSidedSide: "x";
  readonly reason: string;
}

export const RUNNER_SELL_LADDER_DEFAULT_GAP_BINS = 1;
export const RUNNER_SELL_LADDER_DEFAULT_HALF_WIDTH_BINS = 5;

/** Hard ceiling so a typo cannot request an unfillable full-range ask wall. */
export const RUNNER_SELL_LADDER_MAX_HALF_WIDTH_BINS = 34;

function inert(reason: string): RunnerSellLadderPlan {
  return {
    applied: false,
    lowerBinId: null,
    upperBinId: null,
    dipOffsetBins: null,
    halfWidthBins: null,
    singleSidedSide: "x",
    reason,
  };
}

function clampedPositive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/**
 * Plan the above-market sell ladder for one runner entry.
 *
 * Returns `applied: false` with a reason when disabled or degenerate; the
 * caller then keeps its existing runner geometry. A non-integer active bin or
 * a band the operator cap cannot hold also fails inert (never a partial,
 * untradeable range).
 */
export function planRunnerSellLadder(
  input: RunnerSellLadderInput,
  activeBinId: number,
): RunnerSellLadderPlan {
  if (!input.enabled) return inert("disabled");
  if (!Number.isInteger(activeBinId)) return inert("active bin unknown");
  const gap = clampedPositive(input.gapBins, RUNNER_SELL_LADDER_DEFAULT_GAP_BINS);
  const requestedHalfWidth = Math.min(
    RUNNER_SELL_LADDER_MAX_HALF_WIDTH_BINS,
    clampedPositive(input.halfWidthBins, RUNNER_SELL_LADDER_DEFAULT_HALF_WIDTH_BINS),
  );
  if (requestedHalfWidth < 1) return inert("half width must be at least 1 bin");
  const capHalfWidth = Math.floor((input.maxRebalanceRangeBins ?? 100) / 2);
  const halfWidth = Math.min(requestedHalfWidth, Math.max(1, capHalfWidth));
  if (
    input.maxRebalanceRangeBins !== undefined &&
    2 * halfWidth + gap + 1 > input.maxRebalanceRangeBins
  ) {
    return inert(
      `ask band (gap ${gap} + width ${2 * halfWidth}) exceeds MAX_REBALANCE_RANGE_BINS ${input.maxRebalanceRangeBins}`,
    );
  }
  const lowerBinId = activeBinId + gap + 1;
  const upperBinId = lowerBinId + 2 * halfWidth;
  return {
    applied: true,
    lowerBinId,
    upperBinId,
    // recommendBinRange(active, step, halfWidth, offset) → [active+offset−hw, active+offset+hw];
    // the offset that lands the lower bound at `active + gap + 1` is gap+1+hw.
    dipOffsetBins: gap + 1 + halfWidth,
    halfWidthBins: halfWidth,
    singleSidedSide: "x",
    reason: `above-market X ask ladder bins ${lowerBinId}..${upperBinId} (${gap} empty bin(s) above active ${activeBinId})`,
  };
}
