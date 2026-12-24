/**
 * Integer cross-multiplied bin-utilization comparisons (F7 in
 * docs/money-float-audit.md).
 *
 * `binUtilization` is `activeCount / totalBins` — a quotient of two integers.
 * The pre-filter and candidate gates compare it without dividing: the
 * configured fraction is quantized once to integer basis points
 * (`binUtilizationThresholdBps`) and the comparison is the exact cross-multiply
 * `activeCount × 10000 ? thresholdBps × totalBins`. Unknown bin provenance
 * (`binUtilizationKnown = false`, e.g. no stocked bin or reserves unknown)
 * still skips the pre-filter and fails ENTER closed at the gate.
 *
 * Thresholds on the bps grid (0.3 → 3000, 0.4 → 4000) compare identically to
 * the float quotient for every reachable count pair; off-grid thresholds round
 * to the nearest bp (a ≤0.5 bp band).
 */
const BPS = 10_000;

/** Quantize a utilization fraction threshold to integer basis points. */
export function binUtilizationThresholdBps(threshold: number): number {
  return Math.round(threshold * BPS);
}

/** Strict below-threshold compare: pre-filter reject basis (`ratio < min`).
 *  A zero total has no utilization (the float quotient is NaN), so it never
 *  rejects; zero total is unknown provenance and handled by the gate. */
export function binUtilizationBelowBps(
  activeCount: number,
  totalBins: number,
  thresholdBps: number,
): boolean {
  if (!(totalBins > 0)) return false;
  return activeCount * BPS < thresholdBps * totalBins;
}

/** Strict above-threshold compare: candidate pass basis (`ratio > floor`). */
export function binUtilizationAboveBps(
  activeCount: number,
  totalBins: number,
  thresholdBps: number,
): boolean {
  if (!(totalBins > 0)) return false;
  return activeCount * BPS > thresholdBps * totalBins;
}
