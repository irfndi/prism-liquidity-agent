/**
 * Scale-invariant volatility units (Issue #888 Phase 2).
 *
 * The binary high-volatility gate used to compare raw active-bin stddev
 * against one global `VOLATILITY_EXIT_STDDEV` (default 5 bins). That number
 * is not portable across bin steps: 5 bins at binStep=1 is 0.05% of price,
 * while 5 bins at binStep=100 is 5.0% — a 100× skew.
 *
 * This module normalizes the measurement to price basis points:
 *
 *   priceBps = stddevBins × binStep
 *
 * `binStep` is the DLMM price step in basis points per bin, so multiplying
 * bins by binStep yields an approximate price move in bps (the same linear
 * conversion `engine/fee-capture.ts` uses). The comparison is quantized to
 * integer milli-units so the TS host projection, Lean kernel and Blood port
 * agree on every boundary:
 *
 *   stddevMilliBins = round(stddevBins × 1000)
 *   highVol         = stddevMilliBins × binStep >= thresholdBps × 1000
 *
 * The `config-units` Blood family is the PRIMARY computation for the integer
 * conversion/comparison (Phase 4, no TypeScript twin). This module keeps only
 * the float projections at the ingestion boundary: quantizing bin stddev to
 * integer milli-bins, dividing the kernel's milli-bps back to float bps, and
 * the legacy raw-bin override comparison (verbatim float semantics).
 *
 * Unknown/invalid inputs fail closed for the exit gate (return false/null —
 * the gate does not fire on values it cannot price). The legacy raw-bin
 * override (`legacyVolatilityExitStddev`, set explicitly through the
 * deprecated `VOLATILITY_EXIT_STDDEV` key) keeps the old `stddevBins >=
 * threshold` comparison verbatim so an explicit operator pin never silently
 * changes meaning.
 */

import {
  isHighVolatilityPriceBpsMilliKernel,
  volatilityPriceBpsMilliKernel,
} from "./blood-config-units-kernels.js";

const VOLATILITY_STDDEV_MILLI_SCALE = 1000;
export const DEFAULT_VOLATILITY_EXIT_PRICE_BPS = 500;

/** Quantize stddev in bins to integer milli-bins; null when unknown/invalid. */
function stddevBinsToMilliBins(stddevBins: number): number | null {
  if (!Number.isFinite(stddevBins) || stddevBins < 0) return null;
  return Math.round(stddevBins * VOLATILITY_STDDEV_MILLI_SCALE);
}

/**
 * Synchronous linear price-bps projection (`stddevBins × binStep`) for
 * derivation inputs that cannot await the Blood kernel (e.g. the T1-14
 * volatility-scaled trailing stop built in the synchronous exit-policy
 * builder). The EXIT gate itself still compares through the kernel; this
 * projection matches its milli-bin quantization. Null when unknown/invalid.
 */
export function priceBpsFromStddevBins(stddevBins: number, binStep: number): number | null {
  if (!Number.isFinite(binStep) || binStep <= 0) return null;
  const milliBins = stddevBinsToMilliBins(stddevBins);
  if (milliBins === null) return null;
  return (milliBins * Math.round(binStep)) / VOLATILITY_STDDEV_MILLI_SCALE;
}

/** Normalized price volatility in basis points, or null when unknown.
 *  Float projection over the Blood `volatility_price_bps_milli` kernel. */
export async function binVolatilityPriceBps(
  stddevBins: number,
  binStep: number,
): Promise<number | null> {
  if (!Number.isFinite(binStep) || binStep <= 0) return null;
  const milliBins = stddevBinsToMilliBins(stddevBins);
  if (milliBins === null) return null;
  const priceBpsMilli = await volatilityPriceBpsMilliKernel(milliBins, Math.round(binStep));
  return priceBpsMilli === null ? null : priceBpsMilli / VOLATILITY_STDDEV_MILLI_SCALE;
}

/**
 * Scale-invariant high-volatility check: compares `stddevBins × binStep`
 * against `thresholdBps` through the Blood `is_high_volatility_price_bps`
 * kernel (inclusive `>=`). Unknown/non-finite inputs return false.
 */
export async function isHighVolatilityPriceBps(
  stddevBins: number,
  binStep: number,
  thresholdBps: number,
): Promise<boolean> {
  if (!Number.isFinite(binStep) || binStep <= 0) return false;
  if (!Number.isFinite(thresholdBps) || thresholdBps < 0) return false;
  const milliBins = stddevBinsToMilliBins(stddevBins);
  if (milliBins === null) return false;
  // Scale both sides to milli-bps so decimal VOLATILITY_EXIT_PRICE_BPS
  // thresholds keep their precision on the integer kernel grid.
  return isHighVolatilityPriceBpsMilliKernel(
    milliBins,
    Math.round(binStep * VOLATILITY_STDDEV_MILLI_SCALE),
    Math.round(thresholdBps * VOLATILITY_STDDEV_MILLI_SCALE),
  );
}

export interface HighVolatilityConfigInput {
  readonly stddevBins: number;
  readonly binStep: number;
  /** Normalized price-bps threshold (VOLATILITY_EXIT_PRICE_BPS). */
  readonly volatilityExitPriceBps?: number | undefined;
  /** Explicit legacy raw-bin threshold (VOLATILITY_EXIT_STDDEV), if pinned. */
  readonly volatilityExitStddev?: number | undefined;
}

/**
 * Resolve the effective high-volatility verdict for one pool.
 *
 * Explicit legacy override always wins (old raw-bin semantics verbatim, kept
 * in TypeScript — float comparison, not a unit conversion). Otherwise the
 * normalized price-bps threshold applies through the Blood kernel; a missing
 * `volatilityExitPriceBps` falls back to the documented 500 bps default.
 */
export async function isHighVolatilityForPool(input: HighVolatilityConfigInput): Promise<boolean> {
  if (input.volatilityExitStddev !== undefined) {
    return input.stddevBins >= input.volatilityExitStddev;
  }
  return isHighVolatilityPriceBps(
    input.stddevBins,
    input.binStep,
    input.volatilityExitPriceBps ?? DEFAULT_VOLATILITY_EXIT_PRICE_BPS,
  );
}
