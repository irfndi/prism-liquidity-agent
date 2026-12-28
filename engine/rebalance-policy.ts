/**
 * Pure rebalance-policy kernels extracted from the Phase-2 decision path so
 * they are unit-testable without the engine loop (same pattern as
 * engine/cycle/launch-helpers.ts). Lean twins: `adjustedRebalanceBenefit`,
 * `rebalanceDirectionOk`, `redistributionDue` in native/lean/PrismFormal/Kernels.lean.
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

/**
 * Simulation net benefit debited by the IL the move crystallizes. The SDK
 * simulation prices future fees against gas/tx costs but never charges the
 * reversible IL that repositioning locks in — moving the range converts a
 * loss price may still undo into a permanent one. `factor` scales the debit
 * (1 = full charge, 0 = legacy behavior); clamped to [0, 2] by config.
 */
export function adjustedRebalanceBenefitUsd(
  netBenefitUsd: number,
  crystallizedUsd: number,
  factor: number,
): number {
  if (!Number.isFinite(netBenefitUsd)) return netBenefitUsd;
  const debit = Number.isFinite(crystallizedUsd) ? Math.max(0, crystallizedUsd) : 0;
  const f = Number.isFinite(factor) ? Math.max(0, factor) : 0;
  return netBenefitUsd - f * debit;
}

/**
 * Phase-2 rebalance verdict from the adjusted forward net benefit and the OOR
 * recovery probability. The recovery-force path bypasses the configured
 * minimum-benefit floor when price is unlikely to revert, but it may NOT force
 * a negative-EV recenter: forcing requires strictly positive forward carry
 * (`adjustedNetBenefitUsd > 0`). Zero/negative carry returns "none" so the
 * position falls through to HOLD/EXIT instead of crystallizing IL for no
 * forward edge.
 *
 * `forceThreshold <= 0` (or non-finite) disables the force path ENTIRELY —
 * it is the operator's off switch, not a "force at probability 0" trigger
 * (the old `0 <= 0` compare force-rebalanced a flat-history pool at
 * recovery-probability 0 and chased the prism-new top). The normal
 * min-benefit gate below still applies, so disabling force never disables
 * ordinary benefit-driven rebalances.
 */
export type Phase2RebalanceVerdict = "none" | "force" | "benefit";

function forcePathEnabled(forceThreshold: number): boolean {
  return Number.isFinite(forceThreshold) && forceThreshold > 0;
}

export function phase2RebalanceVerdict(args: {
  readonly adjustedNetBenefitUsd: number;
  readonly effectiveMinNetBenefitUsd: number;
  readonly recoveryProb: number;
  readonly forceThreshold: number;
}): Phase2RebalanceVerdict {
  if (forcePathEnabled(args.forceThreshold) && args.recoveryProb <= args.forceThreshold) {
    return args.adjustedNetBenefitUsd > 0 ? "force" : "none";
  }
  return args.adjustedNetBenefitUsd > args.effectiveMinNetBenefitUsd ? "benefit" : "none";
}

export type RebalanceDirection = "both" | "up" | "down";

/**
 * Directional rebalance gate (HawkFi MCU-style up-only AR, reduced to the
 * kernel): `deltaBins` is recommended-center minus position-center. "up"
 * refuses downside chases — a range move into a falling price crystallizes
 * IL and re-enters the bleed; the recovery/EXIT gates own that path instead.
 * "down" is the mirror. "both" (default) is legacy symmetric recentering.
 */
export function rebalanceDirectionOk(direction: RebalanceDirection, deltaBins: number): boolean {
  if (!Number.isFinite(deltaBins)) return true;
  switch (direction) {
    case "up":
      return deltaBins >= 0;
    case "down":
      return deltaBins <= 0;
    case "both":
      return true;
  }
}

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
