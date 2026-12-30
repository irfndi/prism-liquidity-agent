/**
 * Pool stats overlay (Data API / DexScreener / GeckoTerminal resolution, runner
 * APR ring, snapshot capture) split out of live-pool-screening.ts.
 */

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import { setBoundedMap } from "../bounded-collections.js";
import { detectDepegAndLiquidityDrain } from "../depeg-liquidity-detector.js";
import { enrichPoolFromDexscreener } from "../dexscreener-service.js";
import { enrichPoolFromGecko } from "../gecko-terminal-service.js";
import {
  DATAPI_POOL_STATS_CACHE_TTL_MS,
  enrichPoolWithDatapi,
  datapiTokenMetadataHints,
} from "../meteora-datapi-service.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import { failOpenPromise } from "../promise-seam.js";
import { supportRangeActive } from "../support-range.js";
import { PoolSnapshot, PoolState, positivePriceOrNull } from "../types.js";
import { MAX_TRACKED_POOL_STATE, PREVIOUS_SNAPSHOT_WINDOW_MS, logger } from "./cycle-support.js";
import { pushBinHistory } from "./bin-history-stage.js";
import { readPreviousSnapshots } from "./snapshot-history.js";
import type { GeckoPoolStats } from "../gecko-terminal-service.js";
import type { DexscreenerPoolStats } from "../dexscreener-service.js";
import type { MeteoraDatapiObservation, MeteoraPoolStats } from "../services.js";
import type { PoolStatsOutcome } from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { resolveModeledBaseFeeRate } from "../fee-capture.js";
import { DEFAULT_RUNNER_MIN_FEE_APR } from "../market-runner.js";

type StatsOverlayHelpers = Pick<
  LiveProgramRuntime,
  | "shouldPreserveCachedBlacklist"
  | "readDatapiObservation"
  | "resolveDatapiStats"
  | "lowestEnabledLaneTvlFloorUsd"
  | "resolveSecondaryPoolStats"
  | "prefetchColdPathCachesForCycle"
  | "secondaryFeeRateForPool"
  | "resolvePoolStats"
  | "capturePoolSnapshot"
>;

type StatsOverlayRuntime = Pick<
  LiveProgramRuntime,
  | "config"
  | "adapter"
  | "strategy"
  | "db"
  | "meteoraDatapi"
  | "gecko"
  | "dexscreenerOption"
  | "discoveredStatsCache"
  | "trackedPositions"
  | "lastKnownPoolStates"
  | "marketRankedByAddress"
  | "launchRankedByAddress"
  | "binStepByAddress"
  | "poolFeeAprByAddress"
  | "poolsToScan"
  | "recentWarningPools"
  | "appendPoolLegMints"
  | "collectMarketRiskMints"
  | "collectLaunchRiskMints"
  | "collectHeldPoolRiskMints"
  | "readDatapiObservation"
  | "shouldPreserveCachedBlacklist"
  | "resolveDatapiStats"
  | "resolveSecondaryPoolStats"
  | "secondaryFeeRateForPool"
  | "trackRunnerApr"
  | "binHistory"
  | "binHistoryLastPushAt"
  | "binHistoryCap"
>;

export function createPoolStatsOverlayHelpers(rt: StatsOverlayRuntime): StatsOverlayHelpers {
  function shouldPreserveCachedBlacklist(
    entry: { readonly stats: MeteoraPoolStats } | undefined,
  ): boolean {
    return entry !== undefined && entry.stats.isBlacklisted !== false;
  }
  /**
   * One datapi print read with its identity: the observation variant when the
   * service provides it (cache hits carry the cached print's fetch time), else
   * the plain read treated as a fresh print (test doubles stay valid).
   */
  function readDatapiObservation(
    poolAddress: string,
  ): Effect.Effect<MeteoraDatapiObservation | null, never> {
    if (rt.meteoraDatapi.getPoolDataObservation !== undefined) {
      return rt.meteoraDatapi.getPoolDataObservation(poolAddress);
    }
    return rt.meteoraDatapi
      .getPoolData(poolAddress)
      .pipe(Effect.map((stats) => (stats === null ? null : { stats, observedAtMs: null })));
  }
  /**
   * Datapi stats resolution (BR7): positionless universe pools reuse this
   * refresh's list row (age-bounded by the refresh interval); held pools and
   * non-universe pools fetch per-pool detail. Returns the stats PRINT time for
   * the runner-ring and dynamic-fee confirmation rings (null = fetched from the
   * API this call). The Data API service caches rows for 30s, so a detail read
   * at a faster scan cadence can re-serve one print — the observation variant
   * carries that print's fetch time so a cached row never counts as a new tick.
   */
  function resolveDatapiStats(poolAddress: string): Effect.Effect<
    {
      readonly stats: MeteoraPoolStats | null;
      readonly observedAtMs: number | null;
      /** Expected gap between DISTINCT prints of this source (null = scan cadence). */
      readonly printIntervalMs: number | null;
      /** True when this is a preserved DISCOVERY verdict (not a real detail read). */
      readonly preservedDiscoveryFallback: boolean;
    },
    never
  > {
    // oxlint-disable-next-line complexity -- discovery reuse + blacklist preservation + print-identity read are one ordered stats pipeline.
    return Effect.gen(function* () {
      const hasTrackedPosition = [...rt.trackedPositions.values()].some(
        (pos) => pos.poolAddress === poolAddress,
      );
      // Held positions always fetch fresh per-pool detail; positionless pools
      // reuse a fresh discovery row within its source staleness bound.
      const cachedEntry = hasTrackedPosition
        ? undefined
        : rt.discoveredStatsCache.getFresh(poolAddress, Date.now());
      // A runner-watch pool (a measured APR at/above the runner floor) needs a
      // DISTINCT print per cycle: the confirmation window counts consecutive
      // measured prints and a reused universe row re-serves ONE print for the
      // whole refresh interval (measured 2026-12-23: one ring entry across 59
      // cycles, so a 746.7 % APR runner never confirmed). `cachedEntry` stays in
      // hand — the discovery row's blacklist verdict is preserved below.
      const forceDetailPrint = !hasTrackedPosition && needsFreshRunnerPrint(rt, poolAddress);
      // Completeness gate: a row without the 24h fee window is a partial
      // payload (schema drift or synthetic fixture) — detail-fetch instead
      // of synthesizing stats the gates would misread.
      const reuseCachedStats =
        cachedEntry !== undefined &&
        cachedEntry.stats.isBlacklisted === false &&
        cachedEntry.stats.feeTvlRatio24h !== null;
      if (reuseCachedStats && !forceDetailPrint) {
        return {
          stats: cachedEntry.stats,
          observedAtMs: cachedEntry.fetchedAtMs,
          printIntervalMs: rt.config.marketScanRefreshIntervalMs ?? 1_800_000,
          // A universe list row is discovery provenance: its blacklist verdict
          // stays non-terminal (quarantine) until a real detail response.
          preservedDiscoveryFallback: true,
        };
      }
      // Print identity: a 30s-cached Data API row re-served to several scans is
      // ONE observation. Without the cached print's fetch time every fast cycle
      // would append a tick, and one cached low ratio could satisfy a
      // multi-tick fee-death confirmation on a mature held position.
      const observation = yield* rt.readDatapiObservation(poolAddress);
      const stats = observation?.stats ?? null;
      // Failed refresh of a suspicious cached row (blacklist flag true or
      // unknown): preserve the cached verdict entry-blocking instead of
      // failing open to secondary stats. The caller treats cached verdicts
      // as non-terminal (no candidate quarantine) — a later successful
      // detail response with explicit false clears the restriction. The
      // entry is already inside its source staleness bound (getFresh).
      // A FORCED detail print whose read fails keeps the cached row too: the
      // print cadence must never cost the pool its measured stats (or, above,
      // its blacklist verdict) for a cycle — a re-served row adds no ring
      // entry, so nothing is faked.
      if (
        stats === null &&
        (rt.shouldPreserveCachedBlacklist(cachedEntry) ||
          (forceDetailPrint && cachedEntry !== undefined))
      ) {
        return {
          stats: cachedEntry!.stats,
          observedAtMs: cachedEntry!.fetchedAtMs,
          printIntervalMs: rt.config.marketScanRefreshIntervalMs ?? 1_800_000,
          // Preserved after a FAILED detail refresh: the verdict blocks entry but
          // is not terminal, so it must not quarantine the candidate.
          preservedDiscoveryFallback: true,
        };
      }
      const observedAtMs = observation?.observedAtMs ?? null;
      return {
        stats,
        observedAtMs,
        // The Data API service caches detail rows for 30s, so DISTINCT detail
        // prints are 30s apart whether or not THIS read happened to hit that
        // cache. Keying the window off the cache hit made the same print count
        // in a 20s window on a fresh fetch and a 40s window on the next read.
        printIntervalMs: DATAPI_POOL_STATS_CACHE_TTL_MS,
        // A real detail response (even one served from the service cache) is
        // current verdict provenance, never a preserved discovery fallback.
        preservedDiscoveryFallback: false,
      };
    });
  }
  /**
   * Lowest TVL floor among every enabled entry lane. A positionless pool whose
   * fresh Data-API-measured TVL is strictly below this floor cannot pass any
   * lane's TVL gate, so it is deterministically rejected before any pool-state
   * or bin RPC. Hot-window's own depth band/floor and launch/fallen-angel
   * floors are included so lower-lane entries are never short-circuited.
   */
  // oxlint-disable-next-line complexity -- explicit per-lane floor list is clearer inline.
  function lowestEnabledLaneTvlFloorUsd(): number {
    const floors: number[] = [rt.config.minPoolTvlUsd];
    if (rt.config.launchScanEnabled === true || rt.config.launchExecutionEnabled === true) {
      floors.push(rt.config.launchScanMinTvlUsd ?? 5_000);
    }
    if (rt.config.fallenAngelEnabled === true) {
      floors.push(rt.config.fallenAngelMinTvlUsd);
    }
    if (rt.config.hotWindowEnabled === true) {
      floors.push(rt.config.hotWindowMinPoolTvlUsd ?? 500);
    }
    if (
      solBidResearchActive(rt.config.solBidResearchEnabled, rt.config.paperTrading) ||
      supportRangeActive(rt.config.supportRangeEnabled, rt.config.paperTrading)
    ) {
      floors.push(0);
    }
    const finite = floors.filter((floor) => Number.isFinite(floor));
    return finite.length > 0 ? Math.min(...finite) : rt.config.minPoolTvlUsd;
  }
  interface PrefetchedSecondaryStats {
    readonly stats: GeckoPoolStats | null;
    readonly baseFeeRate: number;
  }
  let prefetchedDexStats = new Map<string, PrefetchedSecondaryStats>();
  let prefetchedGeckoStats = new Map<string, PrefetchedSecondaryStats>();
  /**
   * Consume a cycle-prefetched secondary result. A prefetch is an ATTEMPT: a
   * null entry means the batch already established the provider has no usable
   * stats for the pool, so no per-pool single GET is issued (that fallback is
   * exactly the cold-pool stampede the batch replaced). When the prefetched
   * fee rate differs from the exact local rate, modeled fees are re-priced
   * from the exact volume; stats with a provider-explicit fee that cannot be
   * re-priced fall back to the single read (hit: false).
   */
  function readPrefetchedSecondaryStats<T extends GeckoPoolStats>(
    map: ReadonlyMap<string, PrefetchedSecondaryStats>,
    poolAddress: string,
    priceFeeRate: number,
    alwaysModeledFees: boolean,
  ): { readonly hit: true; readonly stats: T | null } | { readonly hit: false } {
    const prefetched = map.get(poolAddress);
    if (prefetched === undefined) return { hit: false };
    // SAFETY: the map's caller-selected generic T matches the producer stored under it.
    const stats = prefetched.stats as T | null;
    if (stats === null) return { hit: true, stats: null };
    if (prefetched.baseFeeRate === priceFeeRate) return { hit: true, stats };
    const modeledAtPrefetch = stats.volume24hUsd * prefetched.baseFeeRate;
    const tolerance = Math.max(1, Math.abs(stats.fees24hUsd), Math.abs(modeledAtPrefetch)) * 1e-9;
    if (alwaysModeledFees || Math.abs(stats.fees24hUsd - modeledAtPrefetch) <= tolerance) {
      return { hit: true, stats: { ...stats, fees24hUsd: stats.volume24hUsd * priceFeeRate } };
    }
    return { hit: false };
  }
  // oxlint-disable-next-line complexity -- one ordered known-state → binStep → rate fallback chain.
  function prefetchSecondaryFeeRate(poolAddress: string): number {
    const known = rt.lastKnownPoolStates.get(poolAddress);
    if (known !== undefined) return rt.secondaryFeeRateForPool(known);
    const market = rt.marketRankedByAddress.get(poolAddress)?.pool;
    const launch = rt.launchRankedByAddress.get(poolAddress)?.pool;
    const binStep = market?.binStep ?? launch?.binStep ?? rt.binStepByAddress.get(poolAddress);
    if (binStep === undefined) return 0;
    return resolveModeledBaseFeeRate({ binStep })?.rate ?? 0;
  }
  function rateRecordForPools(
    poolAddresses: readonly string[],
    feeRateByPool: ReadonlyMap<string, number>,
  ) {
    const rates: Record<string, number> = {};
    for (const poolAddress of poolAddresses) {
      const rate = feeRateByPool.get(poolAddress);
      if (rate !== undefined) rates[poolAddress] = rate;
    }
    return rates;
  }
  /**
   * Cycle-top secondary-stats prefetch: batch every Data-API miss through the
   * providers' multi-pool endpoints (≤30 addresses/request) instead of one
   * paced single GET per pool inside the sequential scan loop. Fail-open: when
   * a batch API is unavailable the per-pool path is unchanged, and a prefetch
   * failure leaves null results (breaker semantics stay in the services).
   */
  function datapiPrefetchStatus(poolAddress: string, nowMs: number): "hit" | "miss" | "unknown" {
    const hasTrackedPosition = [...rt.trackedPositions.values()].some(
      (pos) => pos.poolAddress === poolAddress,
    );
    const cachedEntry = hasTrackedPosition
      ? undefined
      : rt.discoveredStatsCache.getFresh(poolAddress, nowMs);
    const forceDetailPrint = !hasTrackedPosition && needsFreshRunnerPrint(rt, poolAddress);
    if (
      cachedEntry !== undefined &&
      cachedEntry.stats.isBlacklisted === false &&
      cachedEntry.stats.feeTvlRatio24h !== null &&
      !forceDetailPrint
    ) {
      return "hit";
    }
    const peek = rt.meteoraDatapi.peekPoolData;
    if (peek === undefined) return "unknown";
    return peek(poolAddress) !== null ? "hit" : "miss";
  }
  function prefetchSecondaryPoolStatsForCycle(): Effect.Effect<void, never> {
    // oxlint-disable-next-line complexity -- one ordered datapi-miss → dex batch → gecko batch prefetch.
    return Effect.gen(function* () {
      prefetchedDexStats = new Map();
      prefetchedGeckoStats = new Map();
      const poolAddresses = [...new Set(rt.poolsToScan)];
      if (poolAddresses.length === 0) return;
      const nowMs = Date.now();
      const feeRateByPool = new Map<string, number>();
      const datapiMisses: string[] = [];
      for (const poolAddress of poolAddresses) {
        feeRateByPool.set(poolAddress, prefetchSecondaryFeeRate(poolAddress));
        if (datapiPrefetchStatus(poolAddress, nowMs) === "miss") datapiMisses.push(poolAddress);
      }
      if (datapiMisses.length === 0) return;
      const dexOption = rt.dexscreenerOption;
      const dexEnabled = rt.config.dexscreenerEnabled !== false && dexOption._tag === "Some";
      let dexBatchAttempted = false;
      if (dexEnabled) {
        const getPoolsStats = dexOption.value.getPoolsStats;
        if (getPoolsStats !== undefined) {
          dexBatchAttempted = true;
          const rates = rateRecordForPools(datapiMisses, feeRateByPool);
          const batch = yield* getPoolsStats(datapiMisses, rates).pipe(
            Effect.catchCause(() => Effect.succeed(new Map<string, DexscreenerPoolStats>())),
          );
          for (const poolAddress of datapiMisses) {
            prefetchedDexStats.set(poolAddress, {
              stats: batch.get(poolAddress) ?? null,
              baseFeeRate: rates[poolAddress] ?? 0,
            });
          }
        }
      }
      if (rt.config.geckoTerminalEnabled === false) return;
      const geckoPools: string[] = dexEnabled
        ? dexBatchAttempted
          ? datapiMisses.filter(
              (poolAddress) => prefetchedDexStats.get(poolAddress)?.stats === null,
            )
          : []
        : datapiMisses;
      if (geckoPools.length === 0) return;
      const getGeckoPoolsStats = rt.gecko.getPoolsStats;
      if (getGeckoPoolsStats === undefined) return;
      const rates = rateRecordForPools(geckoPools, feeRateByPool);
      const batch = yield* getGeckoPoolsStats(geckoPools, rates).pipe(
        Effect.catchCause(() => Effect.succeed(new Map<string, GeckoPoolStats>())),
      );
      for (const poolAddress of geckoPools) {
        prefetchedGeckoStats.set(poolAddress, {
          stats: batch.get(poolAddress) ?? null,
          baseFeeRate: rates[poolAddress] ?? 0,
        });
      }
    }).pipe(Effect.catchCause(() => Effect.void));
  }
  function resolveSecondaryPoolStats(
    poolAddress: string,
    datapiStats: MeteoraPoolStats | null,
    priceFeeRate: number,
  ): Effect.Effect<
    {
      readonly geckoStats: GeckoPoolStats | null;
      readonly dexscreenerStats: DexscreenerPoolStats | null;
    },
    never
  > {
    return Effect.gen(function* () {
      let dexscreenerStats: DexscreenerPoolStats | null = null;
      if (
        datapiStats === null &&
        rt.config.dexscreenerEnabled !== false &&
        rt.dexscreenerOption._tag === "Some"
      ) {
        const prefetched = readPrefetchedSecondaryStats<DexscreenerPoolStats>(
          prefetchedDexStats,
          poolAddress,
          priceFeeRate,
          true,
        );
        dexscreenerStats = prefetched.hit
          ? prefetched.stats
          : yield* rt.dexscreenerOption.value.getPoolStats(poolAddress, priceFeeRate);
      }
      let geckoStats: GeckoPoolStats | null = null;
      if (
        datapiStats === null &&
        dexscreenerStats === null &&
        rt.config.geckoTerminalEnabled !== false
      ) {
        const prefetched = readPrefetchedSecondaryStats<GeckoPoolStats>(
          prefetchedGeckoStats,
          poolAddress,
          priceFeeRate,
          false,
        );
        geckoStats = prefetched.hit
          ? prefetched.stats
          : yield* rt.gecko.getPoolStats(poolAddress, priceFeeRate);
      }
      return { geckoStats, dexscreenerStats };
    });
  }
  function secondaryFeeRateForPool(pool: PoolState): number {
    // Modeled secondary-source fee rate (never measured — hasMeasuredFees
    // stays datapi-only): datapi baseFeePct → on-chain base fee → binStep
    // model, one resolver for every consumer. 0 only when no tier is usable.
    return (
      resolveModeledBaseFeeRate({
        baseFeePct: pool.baseFeePct,
        baseFeeRate: pool.baseFeeRate,
        binStep: pool.binStep,
      })?.rate ?? 0
    );
  }
  function resolvePoolStats(
    poolAddress: string,
    preResolvedDatapi?: {
      readonly stats: MeteoraPoolStats | null;
      readonly observedAtMs: number | null;
      readonly printIntervalMs: number | null;
      readonly preservedDiscoveryFallback: boolean;
    },
  ): Effect.Effect<PoolStatsOutcome, Error> {
    // oxlint-disable-next-line complexity -- one ordered stats/enrichment pipeline.
    return Effect.gen(function* () {
      // Lazy stats: datapi is cached 30s and hits near-100% on watched pools —
      // check it FIRST so the adapter skips its reserve + price reads entirely.
      const {
        stats: datapiStats,
        observedAtMs: statsObservedAtMs,
        printIntervalMs: statsPrintIntervalMs,
        preservedDiscoveryFallback: statsPreservedDiscoveryFallback,
      } = preResolvedDatapi ?? (yield* rt.resolveDatapiStats(poolAddress));
      // BR25b: hydrate the adapter token-metadata cache from the already-
      // fetched Data API row (mint + symbol + decimals) before getPoolState
      // resolves metadata, so known tokens skip DefiLlama/RPC single-mint
      // probes. Missing/partial hints are ignored fail-open.
      if (datapiStats !== null && rt.adapter.hydrateTokenMetadata !== undefined) {
        const hints = datapiTokenMetadataHints(datapiStats);
        if (hints.length > 0) yield* rt.adapter.hydrateTokenMetadata(hints);
      }
      const rawPool = yield* rt.adapter.getPoolState(
        poolAddress,
        datapiStats !== null ? { skipStats: true } : undefined,
      );
      // Bins are fetched by the caller AFTER the safety screen: a
      // safety-rejected pool with no held positions needs no bins,
      // snapshot, or metrics (saves 1-2 Solana RPC per rejected pool).
      pushBinHistory(rt, poolAddress, rawPool.activeBinId);
      setBoundedMap(rt.binStepByAddress, poolAddress, rawPool.binStep, MAX_TRACKED_POOL_STATE);
      // DexScreener has 10× the keyless quota and a 30s edge cache, so it is
      // the first secondary. GeckoTerminal is only consumed when DexScreener
      // misses; the providers have independent quotas and never compete for
      // the same bucket. Prefer the exact local DLMM base-fee fraction
      // (getFeeInfo) over the crude binStep heuristic when available.
      const { geckoStats, dexscreenerStats } = yield* rt.resolveSecondaryPoolStats(
        poolAddress,
        datapiStats,
        rt.secondaryFeeRateForPool(rawPool),
      );
      // The gecko* fee rate is the pool's binStep-derived base fee applied to
      // REAL volume (gecko's own pool_fee_percentage is null for every CL pool,
      // and DexScreener exposes no fee field at all). DexScreener carries
      // the SAME trust posture as gecko (measured volume/TVL, modeled fees, NO
      // safety signals) and is enriched through the same `enrichPoolFromGecko`
      // path, so no new `statsSource` value ripples through the trust model —
      // but each provider stamps its OWN `statsProvider`, because a
      // fail-through between them changes how TVL is measured and must never
      // read as a real move (hasCompatibleMeasuredStatsSource).
      // skipStats zeroes heuristic tvl — the overlay overwrites it on this path.
      const pool =
        datapiStats !== null
          ? enrichPoolWithDatapi(rawPool, datapiStats)
          : dexscreenerStats !== null
            ? enrichPoolFromDexscreener(rawPool, dexscreenerStats)
            : geckoStats !== null
              ? enrichPoolFromGecko(rawPool, geckoStats)
              : rawPool;
      // A runner-admitted pool (any managed scan path) whose MEASURED
      // (datapi) fee APR clears the runner floor enters with the LAUNCH
      // posture instead of the flat normal posture. Modeled
      // secondary-source / heuristic fees never classify a runner. The APR
      // ring records for every scanned pool, so persistence accumulates
      // regardless of which path admitted it.
      const poolFeeAprPct = pool.tvlUsd > 0 ? (pool.fees24hUsd * 365 * 100) / pool.tvlUsd : 0;
      const { runnerConsecutiveCount, runnerAprOutlier } = yield* rt.trackRunnerApr(
        poolAddress,
        poolFeeAprPct,
        pool.tvlUsd,
        pool.statsSource === "datapi",
        statsObservedAtMs,
        statsPrintIntervalMs,
      );
      if (runnerAprOutlier) {
        logger.info(
          `[regime-gate] runner APR self-outlier ${poolAddress} — ${poolFeeAprPct.toFixed(0)}% sits at the top of its own recent history; runner classification suppressed`,
        );
      }
      return {
        pool,
        datapiStats,
        datapiStatsObservedAtMs: statsObservedAtMs,
        datapiStatsPreservedDiscoveryFallback: statsPreservedDiscoveryFallback,
        poolFeeAprPct,
        runnerAprOutlier,
        runnerConsecutiveCount,
        // Fresh raw pool read from this cycle's getPoolState (0 when the
        // datapi-hit path skipped on-chain stats). Reused by the TVL-drop
        // guard when it carries a usable on-chain reserve TVL.
        rawPoolTvlUsd: rawPool.tvlUsd,
      };
    });
  }
  /** Per-cycle snapshot + W15 depeg/drain signals for one pool. */
  function capturePoolSnapshot(
    poolAddress: string,
    pool: PoolState,
    binArray: Effect.Success<ReturnType<typeof rt.adapter.getBinArray>>,
  ) {
    return Effect.gen(function* () {
      // TVL velocity + IL price-drift need a previous reference point, so the
      // previous snapshot must be read BEFORE persisting the current one.
      // R20: only three positions in the window are consumed — the OLDEST row
      // (price/24h anchor), the newest row, and W15's `lookback` reference — so
      // the bounded anchor query replaces the full 26h light scan. The full
      // light read remains the fallback for older layers/tests.
      // The bounded anchor query reads at most 64 rows (matching the config
      // ceiling): a larger lookback would leave the reference snapshot unfetched
      // and silently disable the drain signal.
      const anchorLookback = Math.min(
        64,
        Math.max(2, Math.floor(rt.config.liquidityDrainLookbackSnapshots)),
      );
      const previousSnapshots = yield* readPreviousSnapshots(
        rt.db,
        poolAddress,
        pool.timestamp - PREVIOUS_SNAPSHOT_WINDOW_MS,
        pool.timestamp,
        anchorLookback,
      );
      const previousSnapshot =
        previousSnapshots.length > 0 ? previousSnapshots[previousSnapshots.length - 1] : undefined;
      const w15Signals = yield* failOpenPromise(
        "live-pool-screening:detectDepegAndLiquidityDrain",
        () => detectDepegAndLiquidityDrain(pool, previousSnapshots, rt.config),
        () => ({ depeg: null, liquidityDrain: null }),
      );
      // Persist a snapshot every cycle (both paper and live): TVL velocity and
      // the TVL-drop EXIT are dead code without per-cycle history. The full
      // bin-array detail is only stored under ENABLE_SNAPSHOT_CAPTURE (paper)
      // as before; routine rows stay lightweight.
      function buildPersistedSnapshot(): PoolSnapshot {
        const windowRatio = (key: string): number | null => pool.feeYieldWindows?.[key] ?? null;
        return {
          poolAddress: poolAddress,
          timestamp: pool.timestamp,
          activeBinId: pool.activeBinId,
          tvlUsd: pool.tvlUsd,
          volume24hUsd: pool.volume24hUsd,
          fees24hUsd: pool.fees24hUsd,
          apr: pool.apr,
          currentPrice: pool.currentPrice,
          binStep: pool.binStep,
          statsSource: pool.statsSource,
          // Persisted beside the tag (v53): the next cycle's TVL velocity must
          // know WHICH secondary provider measured this row.
          statsProvider: pool.statsProvider,
          tokenXSymbol: pool.tokenXSymbol,
          tokenYSymbol: pool.tokenYSymbol,
          // v30 capture enrichments: everything replay needs that the 24h
          // aggregates alone cannot reconstruct — leg mints (safety/W15
          // replay), farm flags (score/confidence terms), Data-API fee
          // windows (stable-fee expected-profit + launch decay), per-pool
          // base fee (modeled-fee honesty), and the bin-utilization scalar
          // computed from the FULL fetched bins even when the stored
          // bin_array_json below is the lightweight empty-bins form.
          tokenXMint: pool.tokenX,
          tokenYMint: pool.tokenY,
          hasFarm: pool.hasFarm ?? null,
          farmAprPct: pool.farmAprPct ?? null,
          feeTvlRatio30m: windowRatio("30m"),
          feeTvlRatio1h: windowRatio("1h"),
          feeTvlRatio2h: windowRatio("2h"),
          feeTvlRatio4h: windowRatio("4h"),
          feeTvlRatio12h: windowRatio("12h"),
          feeTvlRatio24h: windowRatio("24h"),
          baseFeePct: pool.baseFeePct ?? null,
          // NULL (unknown), not 0, when reserves weren't fetched —
          // otherwise replay can't distinguish measured-zero from unknown.
          binUtilization:
            binArray.reservesKnown === false ? null : rt.strategy.computeBinUtilization(binArray),
          reservesKnown: binArray.reservesKnown ?? null,
          binArray:
            rt.config.enableSnapshotCapture && rt.config.paperTrading
              ? { ...binArray, binStep: pool.binStep }
              : {
                  lowerBinId: binArray.lowerBinId,
                  upperBinId: binArray.upperBinId,
                  bins: [],
                  activeBinId: binArray.activeBinId,
                  binStep: pool.binStep,
                  reservesKnown: binArray.reservesKnown,
                },
        };
      }
      // Never persist an invalid mark into price history (NaN fails the NOT
      // NULL constraint as a synchronous SQLite defect; 0/negative would
      // poison drift/volatility feeds). Snapshot writes are auxiliary and
      // fail open for both typed errors and synchronous driver defects.
      const snapshotPrice = positivePriceOrNull(pool.currentPrice);
      if (snapshotPrice === null) {
        logger.warn("Snapshot skipped: invalid pool price", {
          pool: poolAddress,
          currentPrice: pool.currentPrice,
        });
      } else {
        yield* rt.db
          .saveSnapshot({ ...buildPersistedSnapshot(), currentPrice: snapshotPrice })
          .pipe(
            Effect.catchCause((err) => {
              logger.warn("Snapshot save failed", { pool: poolAddress, err: Cause.pretty(err) });
              return Effect.void;
            }),
          );
      }
      return { previousSnapshot, previousSnapshots, w15Signals };
    });
  }

  const prefetchColdPathCachesForCycle = () =>
    Effect.gen(function* () {
      const prefetch = rt.adapter.prefetchMintAuthorities;
      if (prefetch !== undefined) {
        const activeScanSet = new Set(rt.poolsToScan);
        const mints: string[] = [];
        rt.collectMarketRiskMints(activeScanSet, mints);
        rt.collectLaunchRiskMints(activeScanSet, mints);
        rt.collectHeldPoolRiskMints(activeScanSet, mints);
        for (const poolAddress of rt.poolsToScan) {
          const known = rt.lastKnownPoolStates.get(poolAddress);
          if (known !== undefined) rt.appendPoolLegMints(mints, known.tokenX, known.tokenY);
        }
        const uniqueMints = [...new Set(mints)];
        if (uniqueMints.length > 0) {
          yield* prefetch(uniqueMints).pipe(Effect.catchCause(() => Effect.void));
        }
      }
      const listWarnings = rt.db.listRecentWarningPools;
      rt.recentWarningPools =
        listWarnings === undefined
          ? null
          : new Set(
              yield* listWarnings
                .call(rt.db, Date.now() - RECENT_WARNING_WINDOW_MS)
                .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([]))),
            );
      yield* prefetchSecondaryPoolStatsForCycle();
    });
  return {
    lowestEnabledLaneTvlFloorUsd,
    shouldPreserveCachedBlacklist,
    readDatapiObservation,
    resolveDatapiStats,
    resolveSecondaryPoolStats,
    prefetchColdPathCachesForCycle,
    secondaryFeeRateForPool,
    resolvePoolStats,
    capturePoolSnapshot,
  };
}

/**
 * A pool that already printed a MEASURED APR at or above the runner floor needs
 * a DISTINCT print per cycle: the runner confirmation window counts consecutive
 * provider prints, and a reused universe row re-serves ONE print for the whole
 * refresh interval (measured 2026-12-23: a 746.7 % APR pool held one ring entry
 * across 14 cycles, so it never confirmed and the normal lane kept taking every
 * slot). A detail read advances on the Data API's own cadence.
 */
const RECENT_WARNING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function needsFreshRunnerPrint(
  rt: {
    config: StatsOverlayRuntime["config"];
    poolFeeAprByAddress: StatsOverlayRuntime["poolFeeAprByAddress"];
  },
  poolAddress: string,
): boolean {
  if (rt.config.marketScanRunnerEnabled !== true) return false;
  const observed = rt.poolFeeAprByAddress.get(poolAddress);
  if (observed === undefined || observed.measured !== true) return false;
  const runnerFloorAprPct = rt.config.marketScanRunnerMinFeeApr ?? DEFAULT_RUNNER_MIN_FEE_APR;
  return observed.feeAprPct >= runnerFloorAprPct;
}
