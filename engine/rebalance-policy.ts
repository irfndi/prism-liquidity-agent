/**
 * Pure rebalance-policy helpers extracted from the Phase-2 decision path.
 * The crystallization-debit and recovery-force verdict are Blood primary
 * (`engine/blood-rebalance-force-kernels.ts`); directional, reshape and
 * redistribution helpers stay here.
 */

/**
 * USD value of impermanent loss a range move would crystallize: the gap
 * between the HODL benchmark (entry legs repriced) and the current mark.
 * Unknown HODL (legacy rows without entry legs) → 0, i.e. no debit — the
 * same fail-open shape as the IL-dominance EXIT, which also skips when the
 * benchmark is unknown.
 */
export function crystallizedIlUsd(hodlValueUsd: number | null, currentValueUsd: number): number {
  if (
    hodlValueUsd === null ||
    !Number.isFinite(hodlValueUsd) ||
    !Number.isFinite(currentValueUsd)
  ) {
    return 0;
  }
  return Math.max(0, hodlValueUsd - currentValueUsd);
}

export type RebalanceDirection = "both" | "up" | "down";

/**
 * Directional rebalance gate (HawkFi MCU-style up-only AR, reduced to the
 * kernel): `deltaBins` is recommended-center minus position-center. "up"
 * refuses downside chases — a range move into a falling price crystallizes
 * IL and re-enters the bleed; the recovery/EXIT gates own that path instead.
 * "down" is the mirror. "both" (default) is legacy symmetric recentering.
 * The predicate is Blood primary in `blood-policy-kernels.ts`
 * (`rebalanceDirectionOkKernel`); this module keeps only the type.
 */

/**
 * Reshape-Liquidity trigger: the position is in range, reshaping is enabled
 * (trigger > 0), and the active bin has drifted at least `triggerBins` from
 * the anchor bin recorded at the last range-establishing event. A reshape
 * redistributes liquidity inside the SAME bounds — it never moves the range.
 */
export function redistributionDue(args: {
  readonly activeBinId: number;
  readonly anchorBinId: number | null;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly triggerBins: number;
}): boolean {
  if (!(args.triggerBins > 0)) return false;
  if (args.anchorBinId === null || !Number.isFinite(args.anchorBinId)) return false;
  if (args.activeBinId < args.lowerBinId || args.activeBinId > args.upperBinId) return false;
  return Math.abs(args.activeBinId - args.anchorBinId) >= args.triggerBins;
}

/** Drift anchor for redistribution: the dedicated anchor recorded at the
 *  last range-establishing event, else the valuation anchor bin, else null
 *  (redistribution stays quiet without an anchor). */
export function redistributionAnchorBinId(pos: {
  readonly redistributionAnchorBinId?: number | null | undefined;
  readonly valuationAnchorBinId?: number | null | undefined;
}): number | null {
  return pos.redistributionAnchorBinId ?? pos.valuationAnchorBinId ?? null;
}

interface RedistributionPlan {
  /** Distribution for the redeposit: "bidask" on an edge flip, else the
   *  preserved entry distribution (undefined = Spot fallback downstream). */
  readonly distribution: "bidask" | undefined;
  readonly driftBins: number;
  readonly flipped: boolean;
}

/**
 * Redistribution verdict: null when not due (disabled, interval unmet,
 * unanchored, out of range, or drift below trigger). Edge flip: within
 * `flipBufferBins` of either bound the distribution flips to bidask.
 */
export function planRedistribution(args: {
  readonly activeBinId: number;
  readonly anchorBinId: number | null;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly triggerBins: number;
  readonly intervalSatisfied: boolean;
  readonly flipBufferBins: number;
}): RedistributionPlan | null {
  if (!args.intervalSatisfied) return null;
  if (
    !redistributionDue({
      activeBinId: args.activeBinId,
      anchorBinId: args.anchorBinId,
      lowerBinId: args.lowerBinId,
      upperBinId: args.upperBinId,
      triggerBins: args.triggerBins,
    })
  ) {
    return null;
  }
  // SAFETY: redistributionDue above established the anchor is a finite number.
  const anchorBinId = args.anchorBinId as number;
  const driftBins = Math.abs(args.activeBinId - anchorBinId);
  const edgeDist = Math.min(args.activeBinId - args.lowerBinId, args.upperBinId - args.activeBinId);
  const flipped = args.flipBufferBins > 0 && edgeDist <= args.flipBufferBins;
  return { distribution: flipped ? "bidask" : undefined, driftBins, flipped };
}
