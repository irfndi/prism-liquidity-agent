/**
 * Cycle token-risk / Data-API prefetch helpers extracted from
 * post-cycle-maintenance.ts.
 */

import { failOpenPromise } from "../promise-seam.js";
import { prefetchTokenRisks } from "../token-risk-service.js";
import { isActiveUniverseSafetyExclusion } from "../universe-safety-exclusion.js";
import { needsFreshRunnerPrint } from "./live-pool-screening.js";
import * as Effect from "effect/Effect";
import type { LiveProgramRuntime } from "./live-program-types.js";

type PostCyclePrefetchHelpers = Pick<
  LiveProgramRuntime,
  | "appendPoolLegMints"
  | "collectMarketRiskMints"
  | "collectLaunchRiskMints"
  | "collectHeldPoolRiskMints"
  | "forkScanSetTokenRiskPrefetch"
  | "prefetchDatapiDetailsForCycle"
>;

export function createPostCyclePrefetchHelpers(rt: LiveProgramRuntime): PostCyclePrefetchHelpers {
  // Token-risk prefetch: warm the overlay cache for the active scan set in
  // O(1) batched Jupiter requests (≤100 mints/chunk) instead of one paced
  // slot per pool reaching a token-risk gate inside the sequential loop (~30
  // rotating pools ≈ 75s of pacing serialized into the cycle). Forked
  // fire-and-forget so EXIT evaluation never waits on it; a gate consult
  // racing it shares the in-flight refresh inside token-risk-service. The
  // scan-set walk covers watchlist/autonomous pools whose legs are already in
  // lastKnownPoolStates, so they stop issuing per-pool requests. Bounded
  // (MAX_TOKEN_RISK_PREFETCH_MINTS, collectors first) + fail-open inside the
  // service.
  function appendPoolLegMints(
    mints: string[],
    tokenX: string | null | undefined,
    tokenY: string | null | undefined,
  ): void {
    if (tokenX && tokenY) mints.push(tokenX, tokenY);
  }
  function collectMarketRiskMints(activeScanSet: ReadonlySet<string>, mints: string[]): void {
    for (const rank of rt.marketRankedPools) {
      if (activeScanSet.has(rank.pool.address)) {
        rt.appendPoolLegMints(mints, rank.pool.tokenX, rank.pool.tokenY);
      }
    }
  }
  function collectLaunchRiskMints(activeScanSet: ReadonlySet<string>, mints: string[]): void {
    for (const address of rt.launchScanPools) {
      if (!activeScanSet.has(address)) continue;
      const rank = rt.launchRankedByAddress.get(address);
      if (rank !== undefined) rt.appendPoolLegMints(mints, rank.pool.tokenX, rank.pool.tokenY);
    }
  }
  function collectHeldPoolRiskMints(activeScanSet: ReadonlySet<string>, mints: string[]): void {
    for (const pos of rt.trackedPositions.values()) {
      if (!activeScanSet.has(pos.poolAddress)) continue;
      if (pos.tokenXMint && pos.tokenYMint) {
        rt.appendPoolLegMints(mints, pos.tokenXMint, pos.tokenYMint);
        continue;
      }
      const marketRank = rt.marketRankedByAddress.get(pos.poolAddress);
      if (marketRank !== undefined) {
        rt.appendPoolLegMints(mints, marketRank.pool.tokenX, marketRank.pool.tokenY);
        continue;
      }
      const launchRank = rt.launchRankedByAddress.get(pos.poolAddress);
      if (launchRank !== undefined) {
        rt.appendPoolLegMints(mints, launchRank.pool.tokenX, launchRank.pool.tokenY);
      }
    }
  }
  function forkScanSetTokenRiskPrefetch(): Effect.Effect<void, never> {
    if (rt.config.jupiterTokenRiskEnabled === false) {
      return Effect.void;
    }
    const activeScanSet = new Set(rt.poolsToScan);
    const prefetchMints: string[] = [];
    rt.collectMarketRiskMints(activeScanSet, prefetchMints);
    // BR28: broaden prefetch to launch pools and held-position mints so they
    // do not trickle 2 mints at a time through the paced Jupiter gate inside
    // the sequential scan loop (bounded by MAX_TOKEN_RISK_PREFETCH_MINTS).
    rt.collectLaunchRiskMints(activeScanSet, prefetchMints);
    rt.collectHeldPoolRiskMints(activeScanSet, prefetchMints);
    for (const poolAddress of rt.poolsToScan) {
      const known = rt.lastKnownPoolStates.get(poolAddress);
      if (known !== undefined) rt.appendPoolLegMints(prefetchMints, known.tokenX, known.tokenY);
    }
    const uniqueMints = [...new Set(prefetchMints)];
    if (uniqueMints.length === 0) return Effect.void;
    return Effect.forkChild(
      failOpenPromise(
        "token-risk.prefetch",
        () => prefetchTokenRisks(uniqueMints, rt.config),
        () => undefined,
      ).pipe(
        Effect.asVoid,
        Effect.catchCause(() => Effect.void),
      ),
      { startImmediately: true },
    ).pipe(Effect.asVoid);
  }
  /**
   * Issue #591: true when a positionless pool is under an active persisted
   * safety exclusion for its currently known mints (unknown mints never
   * match). Held pools are excluded by the caller before consulting this.
   */
  function isSafetyExcludedForPrefetch(poolAddress: string, nowMs: number): boolean {
    const exclusion = rt.universeSafetyExclusions?.get(poolAddress);
    if (exclusion === undefined) return false;
    const knownPool =
      rt.marketRankedByAddress.get(poolAddress)?.pool ??
      rt.launchRankedByAddress.get(poolAddress)?.pool ??
      rt.lastKnownPoolStates.get(poolAddress);
    if (knownPool === undefined) return false;
    return isActiveUniverseSafetyExclusion(exclusion, {
      tokenX: knownPool.tokenX,
      tokenY: knownPool.tokenY,
      allowTransferFeeTokens: rt.config.allowTransferFeeTokens === true,
      nowMs,
    });
  }
  function prefetchDatapiDetailsForCycle(): Effect.Effect<void, never> {
    const getPoolsData = rt.meteoraDatapi.getPoolsData;
    if (getPoolsData === undefined) return Effect.void;
    return Effect.gen(function* () {
      const nowMs = Date.now();
      const heldPools = new Set<string>();
      for (const pos of rt.trackedPositions.values()) heldPools.add(pos.poolAddress);
      const detailNeeded = rt.poolsToScan.filter((poolAddress) => {
        if (heldPools.has(poolAddress)) return true;
        // Issue #591 belt-and-braces: an actively excluded positionless pool
        // (rebuildPoolsToScan normally removes it already) must not cost a
        // batched detail prefetch either.
        if (isSafetyExcludedForPrefetch(poolAddress, nowMs)) return false;
        // Same predicate the stats path uses: a runner-watch pool needs a
        // distinct print, so it belongs in the BATCHED prefetch rather than a
        // serial per-pool detail GET later in the cycle.
        if (needsFreshRunnerPrint(rt, poolAddress)) return true;
        const cached = rt.discoveredStatsCache.getFresh(poolAddress, nowMs);
        return !(
          cached !== undefined &&
          cached.stats.isBlacklisted === false &&
          cached.stats.feeTvlRatio24h !== null
        );
      });
      if (detailNeeded.length === 0) return;
      yield* getPoolsData(detailNeeded).pipe(Effect.catch(() => Effect.succeed(new Map())));
    }).pipe(Effect.catch(() => Effect.void));
  }

  return {
    appendPoolLegMints,
    collectMarketRiskMints,
    collectLaunchRiskMints,
    collectHeldPoolRiskMints,
    forkScanSetTokenRiskPrefetch,
    prefetchDatapiDetailsForCycle,
  };
}

// BR30: one batched Jupiter Price v3 prefetch for every tracked live
// position's leg mints at the top of the pool loop. Without it each live
// position mark fetched its own 2-mint price (and paid the 2.5 s Jupiter
// pacer slot serially); the price cache then serves every mark, and the
// same observation feeds claims/exit pricing later in the cycle. Fail-open
// — per-position price reads remain the fallback when a mint is absent or
// the prefetch fails.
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
