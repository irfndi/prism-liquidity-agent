/**
 * Integer bin-utilization threshold projection (F7 in docs/money-float-audit.md).
 *
 * `binUtilization` is `activeCount / totalBins` — a quotient of two integers.
 * Callers quantize the configured fraction once to integer basis points
 * (`binUtilizationThresholdBps`) and hand it to the `bin-utilization` Blood
 * kernel, which is the primary cross-multiply comparison implementation.
 * Thresholds on the bps grid (0.3 → 3000, 0.4 → 4000) compare identically to
 * the float quotient for every reachable count pair; off-grid thresholds round
 * to the nearest bp (a ≤0.5 bp band).
 */
const BPS = 10_000;

/** Quantize a utilization fraction threshold to integer basis points. */
export function binUtilizationThresholdBps(threshold: number): number {
  return Math.round(threshold * BPS);
}
