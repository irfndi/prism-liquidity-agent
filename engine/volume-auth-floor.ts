/**
 * Integer-milli volume-authenticity comparisons (F6 in docs/money-float-audit.md).
 *
 * `checkVolumeAuthenticity` accumulates its score in integer milli-units; the
 * gates compare that integer against the configured floor without dividing
 * the score first. The floor conversion is exact against the previous float
 * comparison: it returns the smallest integer milli score for which
 * `scoreMilli / 1000 >= threshold` holds in IEEE-754 doubles, so the integer
 * decision equals the float decision for every reachable score and every
 * double threshold.
 */

import type { PoolMetrics } from "./types.js";

/** Exact integer ceil of `threshold * 1000` against the float score grid. */
export function volumeAuthFloorMilli(threshold: number): number {
  if (Number.isNaN(threshold)) return 1001;
  if (!(threshold > 0)) return 0;
  if (threshold > 1) return 1001;
  let milli = Math.ceil(threshold * 1000);
  while (milli > 0 && (milli - 1) / 1000 >= threshold) milli -= 1;
  while (milli / 1000 < threshold) milli += 1;
  return milli;
}

/** Inclusive floor compare: a score AT the floor passes. */
export function volumeAuthMeetsFloor(authMilli: number, floorMilli: number): boolean {
  return authMilli >= floorMilli;
}

/** Strict exit/pre-filter compare: a score strictly below the floor trips. */
export function volumeAuthBelowFloor(authMilli: number, floorMilli: number): boolean {
  return authMilli < floorMilli;
}

/** Integer milli score carried on metrics; legacy/hydrated metrics fall back
 *  to the exact milli grid the score always occupies. */
export function volumeAuthMilliOf(
  metrics: Pick<PoolMetrics, "volumeAuthenticity" | "volumeAuthenticityMilli">,
): number {
  return metrics.volumeAuthenticityMilli ?? Math.round(metrics.volumeAuthenticity * 1000);
}
