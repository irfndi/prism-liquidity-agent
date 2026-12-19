/**
 * Opt-in runner sell-ladder geometry (paper-first).
 *
 * A runner entry normally anchors a single-sided-Y bid ladder BELOW market so
 * a shakeout fills it cheaply. The sell ladder is the mirror posture: when
 * the runner is already extended (or the operator wants to harvest strength),
 * enter wholly ABOVE the active bin with single-sided token-X asks so a rising
 * price sells the acquired bag into the bid instead of chasing it.
 *
 * Geometry: `RUNNER_SELL_LADDER_GAP_BINS` empty bins sit above the active bin
 * (normalized to at least 1 — `engine/entry-range-guard.ts` rejects a forced
 * single-sided-X band with no empty-bin margin), then a symmetric
 * `RUNNER_SELL_LADDER_HALF_WIDTH_BINS` band of X-holding bins. The returned
 * `dipOffsetBins` is positive and feeds the existing
 * `recommendBinRange(active, step, halfWidth, offset)` path, so the resulting
 * lower bound is `active + gap + 1` — strictly above the active bin, which is
 * exactly what `engine/entry-range-guard.ts` requires for forced
 * single-sided-X (`forcedXSupport`). The operator cap is compared with the
 * deposited band width (`upperBinId − lowerBinId`) only; the empty gap is not
 * part of the position. No new adapter path is involved.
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
  const requestedGap = clampedPositive(input.gapBins, RUNNER_SELL_LADDER_DEFAULT_GAP_BINS);
  // DLMM can only fill a single-sided-X band that sits strictly ABOVE the
  // active bin, and `engine/entry-range-guard.ts` requires at least one empty
  // bin of margin (`lowerBinId − activeBinId − 1 ≥ 1`). A zero configured gap
  // would produce a plan the adapter rejects before building the deposit, so
  // it is normalized to the smallest supported gap rather than left inert.
  const gap = Math.max(1, requestedGap);
  const requestedHalfWidth = Math.min(
    RUNNER_SELL_LADDER_MAX_HALF_WIDTH_BINS,
    clampedPositive(input.halfWidthBins, RUNNER_SELL_LADDER_DEFAULT_HALF_WIDTH_BINS),
  );
  if (requestedHalfWidth < 1) return inert("half width must be at least 1 bin");
  // The operator cap measures the DEPOSITED width (`upperBinId − lowerBinId`,
  // the same basis as the risk gate's MAX_REBALANCE_RANGE_BINS check) — the
  // empty gap below the band is not part of the position and must not count.
  // An oversized band fails INERT instead of being silently narrowed: a
  // half-width the operator cap cannot hold is a configuration error, not a
  // licence to shrink the hypothesis.
  if (
    input.maxRebalanceRangeBins !== undefined &&
    2 * requestedHalfWidth > input.maxRebalanceRangeBins
  ) {
    return inert(
      `ask band width ${2 * requestedHalfWidth} exceeds MAX_REBALANCE_RANGE_BINS ${input.maxRebalanceRangeBins}`,
    );
  }
  const halfWidth = requestedHalfWidth;
  const lowerBinId = activeBinId + gap + 1;
  const upperBinId = lowerBinId + 2 * halfWidth;
  const gapNote =
    gap === requestedGap
      ? `${gap} empty bin(s) above active ${activeBinId}`
      : `gap ${requestedGap} normalized to ${gap} empty bin(s) above active ${activeBinId} (adapter requires ≥1)`;
  return {
    applied: true,
    lowerBinId,
    upperBinId,
    // recommendBinRange(active, step, halfWidth, offset) → [active+offset−hw, active+offset+hw];
    // the offset that lands the lower bound at `active + gap + 1` is gap+1+hw.
    dipOffsetBins: gap + 1 + halfWidth,
    halfWidthBins: halfWidth,
    singleSidedSide: "x",
    reason: `above-market X ask ladder bins ${lowerBinId}..${upperBinId} (${gapNote})`,
  };
}
