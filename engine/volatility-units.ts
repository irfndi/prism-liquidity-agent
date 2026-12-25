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
 * integer milli-units so the TS oracle, Lean kernel and Blood port agree on
 * every boundary:
 *
 *   stddevMilliBins = round(stddevBins × 1000)
 *   highVol         = stddevMilliBins × binStep >= thresholdBps × 1000
 *
 * Unknown/invalid inputs fail closed for the exit gate (return false — the
 * gate does not fire on values it cannot price). The legacy raw-bin override
 * (`legacyVolatilityExitStddev`, set explicitly through the deprecated
 * `VOLATILITY_EXIT_STDDEV` key) keeps the old `stddevBins >= threshold`
 * comparison verbatim so an explicit operator pin never silently changes
 * meaning.
 */

const VOLATILITY_STDDEV_MILLI_SCALE = 1000;
export const DEFAULT_VOLATILITY_EXIT_PRICE_BPS = 500;

/** Quantize stddev in bins to integer milli-bins; null when unknown/invalid. */
function stddevBinsToMilliBins(stddevBins: number): number | null {
  if (!Number.isFinite(stddevBins) || stddevBins < 0) return null;
  return Math.round(stddevBins * VOLATILITY_STDDEV_MILLI_SCALE);
}

/**
 * Integer kernel: stddev in milli-bins × binStep (bps per bin) yields the
 * normalized price volatility in milli-bps. Returns null on invalid input.
 */
export function volatilityPriceBpsMilli(
  stddevMilliBins: number,
  binStepBps: number,
): number | null {
  if (
    !Number.isFinite(stddevMilliBins) ||
    stddevMilliBins < 0 ||
    !Number.isFinite(binStepBps) ||
    binStepBps < 0
  ) {
    return null;
  }
  return stddevMilliBins * binStepBps;
}

/** Normalized price volatility in basis points, or null when unknown. */
export function binVolatilityPriceBps(stddevBins: number, binStep: number): number | null {
  if (!Number.isFinite(binStep) || binStep <= 0) return null;
  const milliBins = stddevBinsToMilliBins(stddevBins);
  if (milliBins === null) return null;
  const priceBpsMilli = volatilityPriceBpsMilli(milliBins, binStep);
  return priceBpsMilli === null ? null : priceBpsMilli / VOLATILITY_STDDEV_MILLI_SCALE;
}

/**
 * Integer kernel: `true` iff the normalized price move reaches the threshold
 * (`>=`, inclusive like the legacy gate). Invalid/unknown inputs return false.
 */
export function isHighVolatilityPriceBpsMilli(
  stddevMilliBins: number,
  binStepBps: number,
  thresholdBps: number,
): boolean {
  if (
    !Number.isFinite(stddevMilliBins) ||
    stddevMilliBins < 0 ||
    !Number.isFinite(binStepBps) ||
    binStepBps <= 0 ||
    !Number.isFinite(thresholdBps) ||
    thresholdBps < 0
  ) {
    return false;
  }
  const priceBpsMilli = volatilityPriceBpsMilli(stddevMilliBins, binStepBps);
  if (priceBpsMilli === null) return false;
  return priceBpsMilli >= thresholdBps * VOLATILITY_STDDEV_MILLI_SCALE;
}

/**
 * Scale-invariant high-volatility check: compares `stddevBins × binStep`
 * against `thresholdBps`. Unknown/non-finite inputs return false.
 */
export function isHighVolatilityPriceBps(
  stddevBins: number,
  binStep: number,
  thresholdBps: number,
): boolean {
  const milliBins = stddevBinsToMilliBins(stddevBins);
  if (milliBins === null) return false;
  return isHighVolatilityPriceBpsMilli(milliBins, binStep, thresholdBps);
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
 * Explicit legacy override always wins (old raw-bin semantics verbatim).
 * Otherwise the normalized price-bps threshold applies; a missing
 * `volatilityExitPriceBps` falls back to the documented 500 bps default.
 */
export function isHighVolatilityForPool(input: HighVolatilityConfigInput): boolean {
  if (input.volatilityExitStddev !== undefined) {
    return input.stddevBins >= input.volatilityExitStddev;
  }
  return isHighVolatilityPriceBps(
    input.stddevBins,
    input.binStep,
    input.volatilityExitPriceBps ?? DEFAULT_VOLATILITY_EXIT_PRICE_BPS,
  );
}
