import { Effect } from "effect";
import type { LiveProgramRuntime } from "./live-program-types.js";

/**
 * BR30: one batched Jupiter Price v3 prefetch for every tracked live
 * position's leg mints at the top of the pool loop. Without it each live
 * position mark fetched its own 2-mint price (and paid the 2.5 s Jupiter
 * pacer slot serially); the price cache then serves every mark, and the
 * same observation feeds claims/exit pricing later in the cycle. Fail-open
 * — per-position price reads remain the fallback when a mint is absent or
 * the prefetch fails.
 */
export function prefetchTrackedPositionPrices(rt: LiveProgramRuntime): Effect.Effect<void, never> {
  if (
    rt.config.paperTrading ||
    !rt.adapter.hasWallet() ||
    rt.adapter.getPositionValueUsd === undefined
  ) {
    return Effect.void;
  }
  const mints = new Set<string>();
  for (const pos of rt.trackedPositions.values()) {
    if (pos.positionPubKey === null) continue;
    if (pos.tokenXMint) mints.add(pos.tokenXMint);
    if (pos.tokenYMint) mints.add(pos.tokenYMint);
  }
  if (mints.size === 0) return Effect.void;
  return rt.adapter.getTokenPrices([...mints], { useFallback: false }).pipe(
    Effect.asVoid,
    Effect.catchCause(() => Effect.void),
  );
}
