// Frozen TypeScript oracle for the `policy-guards` subkernels that are Blood
// primary (`cooldown_min_reentry_floor`, `reshape_due`). Kept out of `engine/`
// so the live path has no TypeScript twin; fixture generation and parity
// cross-checks import these reference predicates.

/** Exit cooldown floored at the same-pool re-entry churn throttle. */
export function applyMinReentryFloor(
  triggerDurationMs: number,
  minReentryCooldownMs: number,
): number {
  return Math.max(triggerDurationMs, minReentryCooldownMs);
}

/** Reshape-Liquidity trigger: in range, positive trigger, drift at/above it. */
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
