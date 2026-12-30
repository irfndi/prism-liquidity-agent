/**
 * Fee/IL model projection (integer-exact inputs for the `fee-il` Blood family).
 *
 * This is the ONLY float boundary for the fee/IL decision gates: provider USD
 * values round to nano-USD, the clamped price ratio to pico-units, the
 * concentration multiplier to ppb. The decision math itself lives in the
 * Blood `fee-il` kernel family (Phase 4 primary) and, for the synchronous
 * offline replay core, in the frozen `scripts/blood/oracle-replay-fee-il.ts` copy.
 *
 * The float `PoolMetrics.feeIlRatio` stays TypeScript for ranking/display
 * (weighted score, confidence, audit rows) — it is a projection, never a
 * gate input.
 */
import type { BinArray, FeeIlModelFacts, PoolState, PriceDriftContext } from "./types.js";

interface FeeIlModelInput {
  readonly fees24hUsd: number;
  readonly tvlUsd: number;
  readonly priceRatio: number;
  readonly elapsedMs: number;
  readonly concentration: number;
  readonly hasDrift: boolean;
  readonly binStep: number;
}

function quantizeScaled(value: number, scale: number): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.round(value * scale));
}

/** Quantize float engine inputs into the integer model. */
function quantizeFeeIlModel(input: FeeIlModelInput): FeeIlModelFacts {
  const clampedRatio = Math.min(Math.max(input.priceRatio, 0.5), 2);
  return {
    feesNano: quantizeScaled(input.fees24hUsd, 1e9),
    tvlNano: quantizeScaled(input.tvlUsd, 1e9),
    ratioPpt: BigInt(Math.round(clampedRatio * 1e12)),
    elapsedMs: BigInt(Math.max(0, Math.round(input.elapsedMs))),
    concPpb: BigInt(Math.max(1, Math.round(input.concentration * 1e9))),
    hasDrift: input.hasDrift,
    binStep: BigInt(Math.max(0, Math.round(input.binStep))),
  };
}

function driftInputs(pool: PoolState, priceDrift: PriceDriftContext | undefined) {
  const previousPrice = priceDrift?.previousPrice;
  const previousTimestamp = priceDrift?.previousTimestamp;
  const hasDrift =
    previousPrice !== undefined &&
    previousPrice > 0 &&
    previousTimestamp !== undefined &&
    pool.timestamp > previousTimestamp &&
    pool.currentPrice > 0;
  return {
    hasDrift,
    priceRatio: hasDrift ? pool.currentPrice / previousPrice : 1,
    elapsedMs: hasDrift ? pool.timestamp - previousTimestamp : 0,
  };
}

/** Build the integer fee/IL model from the same pool inputs the float
 *  estimate uses (`estimateDailyIlUsdWithConcentration`). */
export function feeIlModelFromPool(
  pool: PoolState,
  binArray: BinArray,
  priceDrift: PriceDriftContext | undefined,
  concentration: number,
): FeeIlModelFacts {
  const drift = driftInputs(pool, priceDrift);
  return quantizeFeeIlModel({
    fees24hUsd: pool.fees24hUsd,
    tvlUsd: pool.tvlUsd,
    priceRatio: drift.priceRatio,
    elapsedMs: drift.elapsedMs,
    concentration,
    hasDrift: drift.hasDrift,
    binStep: binArray.binStep ?? pool.binStep ?? 10,
  });
}
