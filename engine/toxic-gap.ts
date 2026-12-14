/**
 * @file Toxic price-gap signal (shadow): when a pool's price deviates from a
 * reference (other-venue) price by MORE than the pool's fee band, flow against
 * the LP is likely informed/arbitrage (LVR — loss-versus-rebalancing).
 *
 * Borrowed from HawkFi MEV Boost's "toxic bin" avoidance, reduced to a
 * measurable deterministic signal Prism already calibrates against its shadow
 * toxicFlow judgment. Pure module, no I/O, no Effect — like ta-signals.ts.
 *
 * Gap measure: `|ln(poolPrice / referencePrice)| * 10000`. The log ratio is
 * symmetric for up/down gaps (a 1.1x gap up and a 1/1.1 gap down score the
 * same), where a plain percent difference would overstate one direction.
 *
 * Fee band: `-ln(1 - baseFeeRate) * 10000`. Converting a fee fraction to a
 * log band via f itself differs negligibly at DLMM fee scales (25bps fee:
 * 25 vs 25.03bps); the -ln(1 - f) form is the exact log-space band a trade
 * must cross to profit after the fee, so it is used here. `baseFeeRate >= 1`
 * is unknown (the log band is undefined at a >=100% fee).
 *
 * Boundary: toxic iff `excessBps > excessThresholdBps` (strictly greater) —
 * sitting exactly on the threshold is NOT toxic. A stale reference is always
 * unknown, never toxic: a gap measured against an old venue price is venue
 * movement since the snapshot, not toxicity.
 */

export interface ToxicGapInput {
  poolPrice: number | null;
  referencePrice: number | null;
  /** Base fee as a fraction (0.0025 = 25bps); null when unknown. */
  baseFeeRate: number | null;
  /** Age of the reference price in ms; null/omitted when the caller vouches for freshness. */
  referenceAgeMs?: number | null;
  maxReferenceAgeMs: number;
  /** Excess over the fee band (bps) that must be exceeded for a toxic verdict. */
  excessThresholdBps: number;
}

export interface ToxicGapVerdict {
  known: boolean;
  toxic: boolean;
  gapBps: number | null;
  feeBandBps: number | null;
  excessBps: number | null;
  reason: string;
}

/**
 * Defaults: `maxReferenceAgeMs` 5000 — a venue-price gap is only an arbitrage
 * signal while both prices are contemporaneous; Jupiter reference prices
 * refresh per cycle, and a gap against a reference older than a few seconds
 * mostly measures staleness. `excessThresholdBps` 0 — any excess over the fee
 * band is toxic, the simplest calibration starting point; shadow calibration
 * may raise it once measured gaps are compared against realized flow toxicity.
 */
export const TOXIC_GAP_DEFAULTS = {
  maxReferenceAgeMs: 5_000,
  excessThresholdBps: 0,
} as const;

function unknownVerdict(reason: string): ToxicGapVerdict {
  return { known: false, toxic: false, gapBps: null, feeBandBps: null, excessBps: null, reason };
}

function isUsablePrice(price: number | null): boolean {
  return price !== null && Number.isFinite(price) && price > 0;
}

function isUsableFeeRate(rate: number | null): boolean {
  return rate !== null && Number.isFinite(rate) && rate >= 0 && rate < 1;
}

function isStaleReference(ageMs: number | null | undefined, maxAgeMs: number): boolean {
  if (ageMs === null || ageMs === undefined) return false;
  return !Number.isFinite(ageMs) || ageMs > maxAgeMs;
}

/** First failing input check as an unknown verdict, or null when all inputs are usable. */
function invalidInputVerdict(input: ToxicGapInput): ToxicGapVerdict | null {
  if (!isUsablePrice(input.poolPrice) || !isUsablePrice(input.referencePrice)) {
    return unknownVerdict("unknown:missing-price");
  }
  if (!isUsableFeeRate(input.baseFeeRate)) {
    return unknownVerdict("unknown:invalid-fee-rate");
  }
  if (isStaleReference(input.referenceAgeMs, input.maxReferenceAgeMs)) {
    return unknownVerdict("unknown:stale-reference");
  }
  return null;
}

export function assessToxicGap(input: ToxicGapInput): ToxicGapVerdict {
  const invalid = invalidInputVerdict(input);
  if (invalid !== null) return invalid;
  // SAFETY: invalidInputVerdict above established poolPrice is a usable number.
  const poolPrice = input.poolPrice as number;
  // SAFETY: invalidInputVerdict above established referencePrice is a usable number.
  const referencePrice = input.referencePrice as number;
  // SAFETY: invalidInputVerdict above established baseFeeRate is a usable number.
  const baseFeeRate = input.baseFeeRate as number;
  const gapBps = Math.abs(Math.log(poolPrice / referencePrice)) * 10_000;
  const feeBandBps = baseFeeRate === 0 ? 0 : -Math.log(1 - baseFeeRate) * 10_000;
  const excessBps = Math.max(0, gapBps - feeBandBps);
  const toxic = excessBps > input.excessThresholdBps;
  return {
    known: true,
    toxic,
    gapBps,
    feeBandBps,
    excessBps,
    reason: toxic ? "toxic-gap" : "within-fee-band",
  };
}
