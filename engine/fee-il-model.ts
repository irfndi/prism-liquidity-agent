/**
 * Fee/IL model projection (integer-exact inputs for the `fee-il` Blood family).
 *
 * This is the ONLY float boundary for the fee/IL decision gates: provider USD
 * values quantize to integer micro-USD (the F8 `engine/fixed-usd.ts` contract),
 * the clamped price ratio to pico-units, the concentration multiplier to ppb.
 * Micro-USD — not nano-USD — keeps fee/IL decision inputs inside the JSON-safe
 * integer grid up to $9,007,199,254.74 (the safe-integer micro-USD ceiling) so
 * deep pools above the former ~$9.007M nano-USD cutoff stay evaluable; a model
 * still outside that grid applies the dispatcher's explicit domain policy
 * (`engine/blood-fee-il-kernels.ts`).
 *
 * The decision math itself lives in the Blood `fee-il` kernel family (Phase 4
 * primary) and, for the synchronous offline replay core, in the frozen
 * `scripts/blood/oracle-replay-fee-il.ts` copy.
 *
 * The float `PoolMetrics.feeIlRatio` stays TypeScript for ranking/display
 * (weighted score, confidence, audit rows) — it is a projection, never a
 * gate input.
 */
import { usdToMicroUsd } from "./fixed-usd.js";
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

/** Non-negative integer micro-USD; absent/non-finite/non-positive input is 0. */
function quantizeUsdMicro(value: number): bigint {
  const micro = usdToMicroUsd(value);
  return micro === null || micro <= 0n ? 0n : micro;
}

/** Quantize float engine inputs into the integer model. */
function quantizeFeeIlModel(input: FeeIlModelInput): FeeIlModelFacts {
  const clampedRatio = Math.min(Math.max(input.priceRatio, 0.5), 2);
  return {
    feesMicroUsd: quantizeUsdMicro(input.fees24hUsd),
    tvlMicroUsd: quantizeUsdMicro(input.tvlUsd),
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
