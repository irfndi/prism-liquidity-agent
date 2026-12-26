/**
 * Measured active/range-band USD depth for entry sizing. Pure valuation reuses
 * `valueBinsUsd` + `activeBandDepthUsd`/`valuedRangeDepthUsd` from
 * `engine/fee-capture.ts`; this module only resolves the frame inputs
 * (prices, decimals) and fails open to null when any measurement is missing.
 */
import * as Effect from "effect/Effect";
import {
  activeBandDepthUsd,
  valueBinsUsd,
  valuedRangeDepthUsd,
  type ValuedBinUsd,
} from "../fee-capture.js";
import { poolQuotePriceUsd, positivePriceOrNull } from "../types.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

type DepthRuntime = Pick<LiveProgramRuntime, "adapter">;
type DepthFrame = Pick<LivePoolFrame, "pool" | "cycleBinArray">;

/**
 * Value the frame's already-fetched `cycleBinArray` reserves to USD per bin
 * (zero extra RPC beyond cached token decimals). Null when reserves were not
 * fetched (`reservesKnown !== true`), the bin array is empty, or prices /
 * decimals cannot be resolved — callers fall back rather than fabricate.
 */
export function resolveFrameValuedBins(
  rt: DepthRuntime,
  frame: DepthFrame,
): Effect.Effect<ReadonlyArray<ValuedBinUsd> | null, never> {
  return Effect.gen(function* () {
    const binArray = frame.cycleBinArray;
    // Measured depth requires explicitly fetched reserves: production sets
    // reservesKnown true only when real bin reserves came off chain; false is
    // the unknown fallback and absent is a fixture/legacy unknown.
    if (binArray == null || binArray.reservesKnown !== true || binArray.bins.length === 0) {
      return null;
    }
    const priceX = positivePriceOrNull(frame.pool.tokenXPriceUsd);
    const priceY = poolQuotePriceUsd(frame.pool);
    if (priceX === null || priceY === null) return null;
    const decX = yield* rt.adapter
      .getTokenDecimals(frame.pool.tokenX)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const decY = yield* rt.adapter
      .getTokenDecimals(frame.pool.tokenY)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    return valueBinsUsd({
      bins: binArray.bins,
      tokenXPriceUsd: priceX,
      tokenYPriceUsd: priceY,
      tokenXDecimals: decX,
      tokenYDecimals: decY,
    });
  });
}

/** Symmetric active band depth around `frame.pool.activeBinId` (±halfWidthBins). */
export function resolveActiveBandDepthUsd(
  rt: DepthRuntime,
  frame: DepthFrame,
  halfWidthBins: number,
): Effect.Effect<number | null, never> {
  return Effect.gen(function* () {
    const valuedBins = yield* resolveFrameValuedBins(rt, frame);
    if (valuedBins === null) return null;
    return activeBandDepthUsd({
      valuedBins,
      activeBinId: frame.pool.activeBinId,
      halfWidthBins,
    });
  });
}

/** USD depth across an explicit planned range band `[lowerBinId, upperBinId]`. */
export function resolveRangeBandDepthUsd(
  rt: DepthRuntime,
  frame: DepthFrame,
  lowerBinId: number,
  upperBinId: number,
): Effect.Effect<number | null, never> {
  return Effect.gen(function* () {
    const valuedBins = yield* resolveFrameValuedBins(rt, frame);
    if (valuedBins === null) return null;
    return valuedRangeDepthUsd(valuedBins, lowerBinId, upperBinId);
  });
}
