/**
 * Pool stats overlay, safety/blacklist/freeze/token-risk screening, metrics
 * pre-filter and quality gating extracted from program.ts.
 */

import * as Cause from "effect/Cause";

import { addBoundedSet, setBoundedMap } from "../bounded-collections.js";
import { detectDepegAndLiquidityDrain } from "../depeg-liquidity-detector.js";
import { BlacklistError } from "../errors.js";
import { positionsForPool } from "../execution-helpers.js";
import { resolveModeledBaseFeeRate } from "../fee-capture.js";
import { enrichPoolFromDexscreener } from "../dexscreener-service.js";
import { enrichPoolFromGecko } from "../gecko-terminal-service.js";
import { classifyPoolStockExposure } from "../stock-lookalike.js";
import {
  isMintAuthorityRunnerExemptLeg,
  isStableOrSol,
  mintAuthorityRejectReason,
} from "../market-gate.js";
import {
  DEFAULT_RUNNER_MIN_FEE_APR,
  MAX_RUNNER_CONFIRM_CYCLES,
  appendRunnerAprObservation,
  consecutiveAboveFloorObservations,
  runnerObservationMaxGapMs,
} from "../market-runner.js";
import {
  DATAPI_POOL_STATS_CACHE_TTL_MS,
  datapiTokenMetadataHints,
  enrichPoolWithDatapi,
} from "../meteora-datapi-service.js";
import { parseJsonMetadata } from "../paper-ledger.js";
import { isProposalStale } from "../proposal-schema.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import { LaneId, preFilterFailures } from "../strategy-service.js";
import { volumeAuthFloorMilli, volumeAuthMilliOf } from "../volume-auth-floor.js";
import { binUtilizationThresholdBps } from "../bin-utilization.js";
import { failOpenPromise } from "../promise-seam.js";
import { usdFieldToMicroUsd, usdToMicroUsd } from "../fixed-usd.js";
import {
  binUtilizationRequest,
  runBloodEntryBatch,
  tvlThresholdRequest,
  volumeAuthRequest,
  type BloodEntryKernelRequest,
} from "../blood-entry-kernels.js";
import type { PreFilterKernelDecisions } from "../strategy-service.js";
import { supportRangeActive } from "../support-range.js";
import { consultTokenRisks } from "../token-risk-service.js";
import { pushBinHistory } from "./bin-history-stage.js";
import {
  buildUniverseSafetyExclusion,
  type UniverseSafetyExclusion,
  type UniverseSafetyExclusionKind,
} from "../universe-safety-exclusion.js";
import {
  AgentDecision,
  AgentProposal,
  PoolMetrics,
  PoolSnapshot,
  PoolState,
  hasMeasuredVolume,
  positivePriceOrNull,
} from "../types.js";
import { MAX_TRACKED_POOL_STATE, PREVIOUS_SNAPSHOT_WINDOW_MS, logger } from "./cycle-support.js";
import { evaluateHolderClusterGate, holderClusterGateConfig } from "./holder-cluster-gate.js";
import { resolveRunnerAprOutlier } from "./launch-helpers.js";
import {
  describeExemptedFreezeLegs,
  hasUntrustedFreeze,
  isFreezeAuthorityEnabled,
  isTrustedMint,
  resolveMintAuthority,
  tokenRiskScreeningEnabled,
} from "./program-policy.js";
import { readPreviousSnapshots } from "./snapshot-history.js";
import * as Effect from "effect/Effect";
import type { DiscoveredPool } from "../contracts/adapter-types.js";
import type { DexscreenerPoolStats } from "../dexscreener-service.js";

import type { GeckoPoolStats } from "../gecko-terminal-service.js";
import type { MeteoraDatapiObservation, MeteoraPoolStats } from "../services.js";
import type { TokenRiskSignal } from "../token-risk-service.js";
import type {
  FreezeLegStatus,
  FreezeTrustClassification,
  PoolStatsOutcome,
} from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { currentEquityUsd, maxEntrySizeUsdFor } from "./runtime-capital.js";

/** Lookback for the recent-warning-memory gate. */
const RECENT_WARNING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

type PoolScreeningHelpers = Pick<
  LiveProgramRuntime,
  | "findPendingProposal"
  | "parseAprObsRing"
  | "runnerAprMaxGapMs"
  | "recordRunnerAprObservation"
  | "trackRunnerApr"
  | "shouldPreserveCachedBlacklist"
  | "readDatapiObservation"
  | "resolveDatapiStats"
  | "lowestEnabledLaneTvlFloorUsd"
  | "resolveSecondaryPoolStats"
  | "prefetchColdPathCachesForCycle"
  | "secondaryFeeRateForPool"
  | "resolvePoolStats"
  | "capturePoolSnapshot"
  | "classifyFreezeTrust"
  | "screenPoolSafety"
  | "screenHolderClusters"
  | "recordHolderClusterRejection"
  | "screenFreezeAuthority"
  | "classifyFreezeLegs"
  | "describeFreezeLegs"
  | "resolveUnknownFreezeLegs"
  | "gatePoolQuality"
>;

export function createPoolScreeningHelpers(rt: LiveProgramRuntime): PoolScreeningHelpers {
  // ─── Agent check-ins ────────────────────────────────────────────────────────

  /** Latest approved, non-stale proposal for the pool (supervised apply). */
  const findPendingProposal = (
    proposals: ReadonlyArray<AgentProposal>,
    poolAddress: string,
    staleMs: number,
    now: number,
  ): AgentProposal | undefined => {
    for (let i = proposals.length - 1; i >= 0; i--) {
      const p = proposals[i];
      if (!p) continue;
      if (p.poolAddress !== poolAddress) continue;
      if (p.status !== "approved") continue;
      if (isProposalStale(p, staleMs, now)) continue;
      return p;
    }
    return undefined;
  };
  function parseAprObsRing(raw: string | null): Array<{ at: number; apr: number }> {
    if (!raw) return [];
    const parsed = parseJsonMetadata(raw);
    // SAFETY: the array shape is the ring's own writer contract (recordRunnerAprObservation).
    return Array.isArray(parsed) ? (parsed as Array<{ at: number; apr: number }>) : [];
  }
  function runnerAprMaxGapMs(printIntervalMs: number | null): number {
    const scanIntervalMs = rt.config.scanIntervalMs ?? 600_000;
    return runnerObservationMaxGapMs(
      // Null = a fresh detail print per scan; otherwise the source's real
      // print cadence (universe refresh, or the Data API cache TTL).
      printIntervalMs ?? scanIntervalMs,
      scanIntervalMs,
      rt.config.marketScanRunnerConfirmCycles ?? 2,
    );
  }
  /** Record this cycle's fee-APR observation; persistence across the
   * confirm window keeps single-cycle spikes from qualifying a runner. */
  function recordRunnerAprObservation(
    poolAddress: string,
    poolFeeAprPct: number,
    runnerFloorApr: number,
    observedAtMs: number | null,
    printIntervalMs: number | null,
  ): Effect.Effect<{ readonly consecutiveCount: number; readonly priorAprs: number[] }, never> {
    return Effect.gen(function* () {
      // G1: runner admission + rotation superiority must PERSIST across
      // consecutive above-floor observations — a single-cycle fee spike never
      // qualifies. The per-pool observation ring lives in the metadata table
      // (`aprob:<pool>`, newest-first, max 4). Fail-open: a metadata read
      // error yields an empty history, so a cold-start pool builds
      // observations before it can qualify.
      // Wall-clock confirmation (MARKET_SCAN_RUNNER_CONFIRM_MS) derives the
      // effective cycle count against the current cadence; keep at least the
      // legacy 4-slot ring and grow it when a faster cadence needs more prints.
      const requiredConfirmCycles = rt.config.marketScanRunnerConfirmCycles ?? 2;
      const RUNNER_OBS_RING = Math.max(
        MAX_RUNNER_CONFIRM_CYCLES,
        Math.max(1, Math.ceil(requiredConfirmCycles)),
      );
      const aprObsRaw = yield* rt.db
        .getMetadata(`aprob:${poolAddress}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const aprObs = rt.parseAprObsRing(aprObsRaw);
      const obsNow = observedAtMs ?? Date.now();
      // Universe prints follow the refresh cadence; detail prints follow the
      // scan cadence. Include scan-cycle jitter across the supported window
      // so four production refreshes can still confirm a runner.
      const runnerMaxGapMs = rt.runnerAprMaxGapMs(printIntervalMs);
      // BR7 dedupe (BR10 review): a universe print served across cycles
      // carries the same observedAtMs — appending it again fakes
      // persistence. Reject ANY already-seen-or-older timestamp, not just
      // a duplicate head (a detail print can land between two servings of
      // the same universe print; appending the older one would corrupt
      // the newest-first ring and double-count one print).
      const appended = appendRunnerAprObservation({
        ring: aprObs,
        at: obsNow,
        identityAt: observedAtMs,
        apr: poolFeeAprPct,
        maxEntries: RUNNER_OBS_RING,
      });
      if (!appended.appended) {
        return {
          consecutiveCount: consecutiveAboveFloorObservations(
            aprObs,
            runnerFloorApr,
            aprObs[0]?.at ?? obsNow,
            runnerMaxGapMs,
          ),
          priorAprs: aprObs.filter((o) => o.at !== observedAtMs).map((o) => o.apr),
        };
      }
      if (appended.resetOnClockBackstep) {
        // The clock moved behind the persisted head: real time since those
        // prints is unmeasurable, so the streak restarts at this observation.
        logger.warn("[runner-apr-ring] clock reads behind the persisted ring; streak restarted", {
          pool: poolAddress,
          resetFrom: aprObs[0]?.at ?? null,
          observedAt: appended.at,
        });
      }
      yield* rt.db
        .setMetadata(`aprob:${poolAddress}`, JSON.stringify(appended.ring))
        .pipe(Effect.catch(() => Effect.void));
      return {
        consecutiveCount: consecutiveAboveFloorObservations(
          appended.ring,
          runnerFloorApr,
          Math.max(obsNow, appended.at),
          runnerMaxGapMs,
        ),
        priorAprs: aprObs.map((o) => o.apr),
      };
    });
  }
  // Real pool stats, resolved datapi (primary) > dexscreener (300 req/min)
  // > geckoterminal (30 req/min) > the adapter's fabricated heuristic
  // (last-resort safety net). The chosen source is tagged onto the pool so
  // the volume/fee gates skip heuristic fiction instead of acting on it.
  // Data-API-exclusive safety signals are never sourced from DexScreener or
  // gecko: they stay null and the screener fails open on null.
  // Runner APR tracking: map write stays UNCONDITIONAL (rotation reads every
  // incumbent's APR regardless of runner-enabled); only the SQLite ring is gated.
  function trackRunnerApr(
    poolAddress: string,
    poolFeeAprPct: number,
    tvlUsd: number,
    measured: boolean,
    observedAtMs: number | null,
    printIntervalMs: number | null,
  ): Effect.Effect<
    { readonly runnerConsecutiveCount: number; readonly runnerAprOutlier: boolean },
    never
  > {
    return Effect.gen(function* () {
      setBoundedMap(
        rt.poolFeeAprByAddress,
        poolAddress,
        {
          feeAprPct: poolFeeAprPct,
          tvlUsd,
          measured,
          scanCount: rt.scanCount,
        },
        MAX_TRACKED_POOL_STATE,
      );
      // Without runner or rotation no consumer reads these (isMarketRunner checks
      // enabled; mult doubles only on outlier) — stay at fail-closed defaults.
      const runnerTracking =
        rt.config.marketScanRunnerEnabled === true || rt.config.marketScanRotationEnabled === true;
      if (!runnerTracking) return { runnerConsecutiveCount: 0, runnerAprOutlier: false };
      // Measured-only ring: a modeled (gecko) or fabricated (heuristic) APR
      // must never satisfy the persistence proof — classification already
      // requires a datapi print this cycle, so modeled observations would
      // only let a spike qualify one cycle early through a datapi flicker.
      // The gap check on the next measured observation breaks consecutiveness
      // across the modeled stretch.
      if (!measured) return { runnerConsecutiveCount: 0, runnerAprOutlier: false };
      const runnerFloorApr = rt.config.marketScanRunnerMinFeeApr ?? DEFAULT_RUNNER_MIN_FEE_APR;
      const obs = yield* rt.recordRunnerAprObservation(
        poolAddress,
        poolFeeAprPct,
        runnerFloorApr,
        observedAtMs,
        printIntervalMs,
      );
      // Euphoria damper: CURRENT measured APR spiking vs its OWN recent history
      // suppresses runner classification from admission + rotation superiority.
      // Cold-start (<3 prior obs) fail-opens; durable spikes re-classify as
      // history catches up.
      const outlier = resolveRunnerAprOutlier(
        rt.config.runnerAprOutlierEnabled,
        obs.priorAprs,
        poolFeeAprPct,
        rt.config.runnerAprOutlierPercentile,
      );
      return { runnerConsecutiveCount: obs.consecutiveCount, runnerAprOutlier: outlier };
    });
  }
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
  function classifyFreezeTrust(
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    authX: Effect.Success<ReturnType<typeof rt.adapter.getMintAuthorities>> | null,
    authY: Effect.Success<ReturnType<typeof rt.adapter.getMintAuthorities>> | null,
  ): FreezeTrustClassification {
    const freezeEnabledX = isFreezeAuthorityEnabled(
      datapiStats?.tokenXFreezeAuthorityDisabled,
      authX?.freezeAuthority,
    );
    const freezeEnabledY = isFreezeAuthorityEnabled(
      datapiStats?.tokenYFreezeAuthorityDisabled,
      authY?.freezeAuthority,
    );
    const trustedX = isTrustedMint(rt.config.stablecoinMints, pool.tokenX);
    const trustedY = isTrustedMint(rt.config.stablecoinMints, pool.tokenY);
    return {
      freezeEnabledX,
      freezeEnabledY,
      trustedX,
      trustedY,
      untrustedFreezeX: hasUntrustedFreeze(freezeEnabledX, trustedX),
      untrustedFreezeY: hasUntrustedFreeze(freezeEnabledY, trustedY),
    };
  }
  // Safety screening (fail-closed on positive signals, fail-open on
  // transport errors): Data-API flags, on-chain authorities, blacklists,
  // freeze-authority screening via the token-risk overlay. Returns a
  // rejected HOLD decision, or null when the pool passes.
  // oxlint-disable-next-line complexity -- ordered safety gate chain (blacklist, authorities, Token-2022, mint, freeze).
  function screenPoolSafety(
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    poolFeeAprPct: number,
    runnerConsecutiveCount: number,
    runnerAprOutlier: boolean,
    preservedDiscoveryFallback: boolean,
    preRunnerOnly = false,
  ): Effect.Effect<
    {
      rejections: ReadonlyArray<AgentDecision> | null;
      mintAuthorityRunnerExempt: boolean;
      /**
       * True only when rejection came from a deterministic pre-runner gate
       * (Token-2022 raw safety screen, transfer-fee screen, or the
       * config-driven stock-lookalike symbol screen). Used solely by
       * the positionless cached-rejection fast path to skip getPoolState;
       * runner-exemption-dependent gates never take it.
       */
      preRunnerRejection: boolean;
      /** #591: persistable exclusion for deterministic pre-runner rejections
       *  on successful mint reads; null otherwise (transient read failures
       *  and runner-dependent gates never persist an exclusion). */
      universeSafetyExclusion: UniverseSafetyExclusion | null;
    },
    never
  > {
    const recordSafetyWarning = (content: string) =>
      rt.memory
        .upsert({ category: "warning", content, poolAddress })
        .pipe(Effect.catch(() => Effect.void));
    const rejectForSafety = (reason: string): Effect.Effect<ReadonlyArray<AgentDecision>> =>
      Effect.gen(function* () {
        logger.warn("Pool rejected by safety screening", { pool: poolAddress, reason });
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId,
            poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: `[safety] ${reason}`,
            riskResult: { approved: false, reason: `[safety] ${reason}` },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* recordSafetyWarning(`Safety screening rejected ${poolAddress}: ${reason}`);
        return [];
      });
    // oxlint-disable-next-line complexity -- ordered safety gate chain (blacklist, authorities, Token-2022, mint, freeze).
    return Effect.gen(function* () {
      // #591: a persistable exclusion is built ONLY from a deterministic
      // pre-runner rejection on a successful mint read. The entry is
      // fingerprint-bound to the pool's mints + the transfer-fee flag, so a
      // config flip or changed pair re-screens instead of staying excluded.
      const exclusionFor = (
        kind: UniverseSafetyExclusionKind,
        reason: string,
      ): UniverseSafetyExclusion | null =>
        buildUniverseSafetyExclusion({
          poolAddress,
          tokenX: pool.tokenX,
          tokenY: pool.tokenY,
          kind,
          reason,
          allowTransferFeeTokens: rt.config.allowTransferFeeTokens === true,
          nowMs: Date.now(),
        });
      // 1. Meteora Data API flags: is_blacklisted, freeze_authority_disabled.
      // The positionless cached-safety probe deliberately starts at the mint
      // screen so a non-pre-runner rejection is never audited twice.
      if (!preRunnerOnly && datapiStats !== null && datapiStats.isBlacklisted !== false) {
        const isBlacklisted = datapiStats.isBlacklisted === true;
        const blacklistReason = isBlacklisted
          ? "Meteora Data API flags pool as blacklisted"
          : "Meteora Data API blacklist flag is missing or invalid";
        // The only verdict quarantined on the candidate: a third-party
        // blacklist that is never exempted by any config flag, so there is no
        // operator action that could legitimately rehabilitate it. A verdict
        // preserved from a DISCOVERY fallback (an unexpired universe row, or a
        // suspicious cached row kept after a FAILED detail refresh) blocks entry
        // but is NOT terminal — a later successful detail response with explicit
        // false clears it. A cache hit on a real detail response is current
        // verdict provenance and DOES quarantine.
        if (isBlacklisted && !preservedDiscoveryFallback) {
          yield* rt.rejectCandidatesForPool(poolAddress, blacklistReason);
        }
        return {
          rejections: yield* rejectForSafety(blacklistReason),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }
      // 1b. Stock-lookalike screen: a leg symbol imitating a curated US
      //     equity ticker (TSLA, $TSLA, TSLAx, SPYx, ...) on a mint that is
      //     NOT operator-curated in RWA_MINTS. Opt-in: with the flag off this
      //     is a session-once warning and admission is byte-identical.
      const stockExposure = classifyPoolStockExposure({
        tokenXSymbol: pool.tokenXSymbol,
        tokenXMint: pool.tokenX,
        tokenYSymbol: pool.tokenYSymbol,
        tokenYMint: pool.tokenY,
        rwaMints: rt.config.rwaMints,
      });
      if (stockExposure.isStockLookalike) {
        const symbol = stockExposure.lookalikeSymbol ?? "unknown";
        const ticker = stockExposure.matchedTicker ?? "unknown";
        const reason =
          `[stock-lookalike] ${symbol} imitates the US equity ticker ${ticker}, but its mint is not in RWA_MINTS ` +
          "— add the mint to RWA_MINTS if it is a legitimate tokenized equity, or set " +
          "BLOCK_STOCK_LOOKALIKES=false to admit lookalikes";
        if (rt.config.blockStockLookalikes === true) {
          return {
            rejections: yield* rejectForSafety(reason),
            mintAuthorityRunnerExempt: false,
            preRunnerRejection: true,
            universeSafetyExclusion: null,
          };
        }
        const warned = (rt.stockLookalikeWarnedPools ??= new Set<string>());
        if (!warned.has(poolAddress)) {
          logger.warn("Stock lookalike admitted (BLOCK_STOCK_LOOKALIKES is off)", {
            pool: poolAddress,
            symbol,
            matchedTicker: ticker,
            hint: "add the mint to RWA_MINTS if it is a legitimate tokenized equity, or set BLOCK_STOCK_LOOKALIKES=true to reject lookalikes",
          });
          addBoundedSet(warned, poolAddress, MAX_TRACKED_POOL_STATE);
        }
      }
      // 2. On-chain mint accounts: mint authority doubles as the documented
      //    deployer fallback for the deployer blacklist.
      type MintAuthorityOutcome =
        | {
            readonly ok: true;
            readonly auth: Effect.Success<ReturnType<typeof rt.adapter.getMintAuthorities>>;
          }
        | { readonly ok: false; readonly error: string };
      const fetchAuthorities = (mint: string): Effect.Effect<MintAuthorityOutcome, never> =>
        rt.adapter.getMintAuthorities(mint).pipe(
          Effect.map((auth) => ({ ok: true as const, auth })),
          Effect.catch((err) => {
            const error = err instanceof Error ? err.message : String(err);
            logger.warn(
              "Mint authority fetch failed — skipping on-chain authority screening (fail-open in paper; live Token-2022 fails closed)",
              { pool: poolAddress, mint, err: String(err) },
            );
            return Effect.succeed({ ok: false as const, error });
          }),
        );
      const [authorityOutcomeX, authorityOutcomeY] = yield* Effect.all(
        [fetchAuthorities(pool.tokenX), fetchAuthorities(pool.tokenY)],
        { concurrency: 2 },
      );
      const authX = authorityOutcomeX.ok ? authorityOutcomeX.auth : null;
      const authY = authorityOutcomeY.ok ? authorityOutcomeY.auth : null;
      // Deterministic Token-2022 raw-TLV safety screen (both legs). Dangerous
      // extensions are hard-rejected in live AND paper; RPC/decode failures
      // fail CLOSED on live ENTER (paper keeps its fail-open resilience).
      function checkToken2022Safety() {
        const failures: string[] = [];
        // #591: only a successful read that found unsafe extensions is a
        // deterministic, persistable rejection. A failed read (transient
        // RPC outage) still rejects fail-closed below, but must never be
        // persisted as an exclusion — it re-screens next cycle instead.
        const deterministicFailures: string[] = [];
        const legs = [
          { mint: pool.tokenX, symbol: pool.tokenXSymbol, auth: authX, outcome: authorityOutcomeX },
          { mint: pool.tokenY, symbol: pool.tokenYSymbol, auth: authY, outcome: authorityOutcomeY },
        ];
        for (const leg of legs) {
          if (!leg.outcome.ok) {
            if (rt.config.paperTrading !== true) {
              failures.push(
                `${leg.symbol} (${leg.mint}): mint safety read failed — ${leg.outcome.error} (fail-closed on live ENTER)`,
              );
            }
            continue;
          }
          if (leg.auth?.token2022Safe === false) {
            const reasons =
              leg.auth.token2022RejectReasons !== undefined &&
              leg.auth.token2022RejectReasons.length > 0
                ? leg.auth.token2022RejectReasons.join("; ")
                : "unsafe Token-2022 mint extension";
            const failure = `${leg.symbol} (${leg.mint}): ${reasons}`;
            failures.push(failure);
            deterministicFailures.push(failure);
          }
        }
        if (failures.length === 0) return { reject: null, deterministicReject: null };
        return {
          reject: `[token2022-screen] ${failures.join("; ")}`,
          deterministicReject:
            deterministicFailures.length > 0
              ? `[token2022-screen] ${deterministicFailures.join("; ")}`
              : null,
        };
      }

      const token2022Screen = checkToken2022Safety();
      if (token2022Screen.reject !== null) {
        return {
          rejections: yield* rejectForSafety(token2022Screen.reject),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: true,
          universeSafetyExclusion:
            token2022Screen.deterministicReject !== null
              ? exclusionFor("token2022", token2022Screen.deterministicReject)
              : null,
        };
      }
      // G5 transfer-tax screen (rule: abnormal transfer taxes are
      // inadmissible — high fees never override a failed safety gate).
      function checkTransferFeeLegs(): Effect.Effect<string | null, never> {
        if (rt.config.allowTransferFeeTokens === true) return Effect.succeed(null);
        const feeLegs = [
          { mint: pool.tokenX, symbol: pool.tokenXSymbol, auth: authX },
          { mint: pool.tokenY, symbol: pool.tokenYSymbol, auth: authY },
        ];
        const feeChargingLegs = feeLegs.filter((leg) => leg.auth?.transferFeeEnabled === true);
        if (feeChargingLegs.length === 0) return Effect.succeed(null);
        return Effect.succeed(
          `leg ${feeChargingLegs
            .map((leg) => leg.symbol)
            .join(", ")} charges a transfer fee (ALLOW_TRANSFER_FEE_TOKENS not enabled)`,
        );
      }

      const feeReject = yield* checkTransferFeeLegs();
      if (feeReject) {
        // NOT a candidate quarantine: whether a transfer-fee leg is allowed is
        // config-dependent (ALLOW_TRANSFER_FEE_TOKENS), so the verdict must stay
        // re-evaluable. `rejected` has no outgoing edge.
        return {
          rejections: yield* rejectForSafety(feeReject),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: true,
          // Successful mint read(s) proved a charging fee leg and fees are
          // disallowed right now; the fingerprint carries the flag, so
          // ALLOW_TRANSFER_FEE_TOKENS=true re-screens instead of excluding.
          universeSafetyExclusion: exclusionFor("transfer-fee", feeReject),
        };
      }
      if (preRunnerOnly) {
        return {
          rejections: null,
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }
      // ─── Hot-lane rug precondition — mint authority (market-scan/runner) ──
      // A non-trusted leg with a live mint authority (not renounced) lets the
      // dev mint+dump. Trusted legs (stables + SOL) are exempt.
      // AX-R: a runner-classified pool (datapi APR at/above the runner floor,
      // persistence-confirmed) whose minted leg has freeze disabled and a real
      // holder base is exempted by `isMintAuthorityRunnerExemptLeg`; the entry
      // is then size-capped at launch sizing via the threaded flag. Holders
      // come from the ranked universe row (PoolState/datapiStats carry none);
      // unknown holders fail closed inside the predicate.
      function runnerExemptMintSet(): ReadonlySet<string> {
        const discovered = rt.marketRankedByAddress.get(poolAddress)?.pool;
        const holdersFor = (mint: string): number | undefined =>
          discovered === undefined
            ? undefined
            : mint === discovered.tokenX
              ? discovered.tokenXHolders
              : mint === discovered.tokenY
                ? discovered.tokenYHolders
                : undefined;
        const legParams = (
          mint: string,
          auth: { mintAuthority: string | null; freezeAuthority: string | null } | null,
        ) => ({
          allowMintAuthorityRunner: rt.config.marketScanAllowMintAuthorityRunner,
          runnerEnabled: rt.config.marketScanRunnerEnabled,
          statsSource: pool.statsSource,
          feeAprPct: poolFeeAprPct,
          runnerMinFeeApr: rt.config.marketScanRunnerMinFeeApr,
          consecutiveAboveFloor: runnerConsecutiveCount,
          confirmCycles: rt.config.marketScanRunnerConfirmCycles,
          aprOutlier: runnerAprOutlier,
          // Screening only asks whether the exemption's size cap is ENABLED
          // (nonzero); the equity-scaled clamp is applied at entry sizing via
          // rt.runnerMaxSizeUsdFor.
          maxSizeUsd: rt.config.marketScanMintAuthorityRunnerMaxSizeUsd,
          freezeDisabled: auth !== null && auth.freezeAuthority === null,
          holders: holdersFor(mint),
          minHolders: rt.config.marketScanMinHolders ?? 1000,
        });
        const stablecoinMints = rt.config.stablecoinMints ?? new Set<string>();
        const legExempt = (
          mint: string,
          auth: { mintAuthority: string | null; freezeAuthority: string | null } | null,
        ): boolean => {
          if (auth?.mintAuthority == null) return false;
          if (isStableOrSol(mint, stablecoinMints)) return false;
          return isMintAuthorityRunnerExemptLeg(legParams(mint, auth));
        };
        const exempt = new Set<string>();
        if (legExempt(pool.tokenX, authX)) exempt.add(pool.tokenX);
        if (legExempt(pool.tokenY, authY)) exempt.add(pool.tokenY);
        return exempt;
      }
      function checkMintAuthorityGate(): Effect.Effect<
        { reject: string | null; runnerExempt: boolean },
        never
      > {
        if (!rt.marketScanPools.has(poolAddress)) {
          // The renounce REJECT stays market-scan-only (watchlist/launch
          // pools were never renounce-gated), but a runner-classified pool
          // admitted via any managed path still carries the AX-R size cap
          // when the exemption conditions hold — the cap is a launch-dispatch
          // safeguard, not a market-membership perk.
          return Effect.succeed({
            reject: null,
            runnerExempt: runnerExemptMintSet().size > 0,
          });
        }
        const exemptMints = runnerExemptMintSet();
        const reject = mintAuthorityRejectReason(
          [
            {
              symbol: pool.tokenXSymbol,
              mint: pool.tokenX,
              mintAuthority: authX?.mintAuthority,
              verified: datapiStats?.tokenXVerified ?? undefined,
            },
            {
              symbol: pool.tokenYSymbol,
              mint: pool.tokenY,
              mintAuthority: authY?.mintAuthority,
              verified: datapiStats?.tokenYVerified ?? undefined,
            },
          ],
          rt.config.stablecoinMints ?? new Set<string>(),
          rt.config.marketScanRequireRenouncedMint,
          rt.config.marketScanVerifiedExemptMinTvlUsd,
          pool.tvlUsd,
          exemptMints,
        );
        return Effect.succeed({
          reject,
          runnerExempt: reject === null && exemptMints.size > 0,
        });
      }

      const mintGate = yield* checkMintAuthorityGate();
      if (mintGate.reject) {
        // Runner-exemption-dependent (AX-R): never persisted as an exclusion —
        // a later runner classification could legitimately exempt this leg.
        return {
          rejections: yield* rejectForSafety(mintGate.reject),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }
      const mintAuthorityRunnerExempt = mintGate.runnerExempt;
      if (mintAuthorityRunnerExempt) {
        logger.info(
          "[mint-authority-runner] Live mint authority exempted for runner pool — entry will be size-capped",
          { pool: poolAddress },
        );
      }
      // Deterministic local rejection precedes any network lookup: a pool
      // whose token or deployer is already in the loaded blacklist rejects
      // here, without consuming the token-risk overlay's fetch budget/timeout.
      const blacklistRejection = yield* rt.blacklist
        .checkPool(
          poolAddress,
          pool.tokenX,
          pool.tokenY,
          resolveMintAuthority(authX),
          resolveMintAuthority(authY),
        )
        .pipe(
          // SAFETY: The preceding branch or fixture establishes the asserted contract before this operation.
          Effect.as(null as string | null),
          Effect.catchIf(
            (err): err is BlacklistError => err instanceof BlacklistError,
            (err) => Effect.succeed(err.message),
          ),
          Effect.catch((err) => {
            logger.warn("Blacklist check failed — proceeding (fail-open)", {
              pool: poolAddress,
              err: String(err),
            });
            return Effect.succeed(null);
          }),
        );
      if (blacklistRejection !== null) {
        // NOT a candidate quarantine: the token/deployer blacklist is
        // operator-maintained, so a later correction must be able to recover
        // the candidate. `rejected` has no outgoing edge.
        return {
          rejections: yield* rejectForSafety(blacklistRejection),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }

      // 4. Freeze authority screening: a freeze-enabled untrusted leg is
      //    adjudicated by the lazy Jupiter/Data-API token-risk overlay.
      const freezeRejections = yield* rt.screenFreezeAuthority(
        poolAddress,
        cycleId,
        pool,
        datapiStats,
        authX,
        authY,
      );
      if (freezeRejections !== null) {
        return {
          rejections: freezeRejections,
          mintAuthorityRunnerExempt,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }
      // 5. Holder-cluster / thin-LP screen (opt-in): reads one RugCheck report
      //    for the non-major leg. Major pairs skip; a transport failure fails
      //    open outside operator-listed strict lanes.
      return {
        rejections: yield* rt.screenHolderClusters(poolAddress, cycleId, pool),
        mintAuthorityRunnerExempt,
        preRunnerRejection: false,
        universeSafetyExclusion: null,
      };
    });
  }
  function positiveMarketCap(value: number | undefined): number | null {
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
  }
  function legMarketCap(discovered: DiscoveredPool, mint: string): number | null {
    if (discovered.tokenX === mint) return positiveMarketCap(discovered.tokenXMarketCapUsd);
    if (discovered.tokenY === mint) return positiveMarketCap(discovered.tokenYMarketCapUsd);
    return null;
  }
  /**
   * Worst-case base-token market cap for the holder screen, from the Data API
   * discovered row (market or launch radar). Major legs are excluded: a
   * memecoin/SOL pool's dump risk is the memecoin's mcap, never SOL's. With
   * both legs non-major the LARGER mcap is returned — a thinner pool relative
   * to mcap produces the larger single-block dump impact. Unknown → null
   * (the whale-impact gate stays fail-open).
   */
  function holderClusterMarketCapUsd(poolAddress: string, pool: PoolState): number | null {
    const discovered =
      rt.marketRankedByAddress.get(poolAddress)?.pool ??
      rt.launchRankedByAddress.get(poolAddress)?.pool;
    if (discovered === undefined) return null;
    const stablecoins = rt.config.stablecoinMints ?? new Set<string>();
    const caps = [pool.tokenX, pool.tokenY]
      .filter((mint) => !isStableOrSol(mint, stablecoins))
      .map((mint) => legMarketCap(discovered, mint))
      .filter((cap): cap is number => cap !== null);
    return caps.length > 0 ? Math.max(...caps) : null;
  }
  /**
   * Holder-cluster ENTER screen after the blacklist/freeze gates. The ticket
   * used for the LP-provider materiality test is the configured MAX entry size
   * (an upper bound: a smaller ticket can only be less material). Lane identity
   * is the managed path visible at screening time (launch radar vs market scan).
   */
  function screenHolderClusters(
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    if (rt.config.holderClusterScreeningEnabled !== true) return Effect.succeed(null);
    return Effect.gen(function* () {
      const lane = rt.launchScanPools.has(poolAddress)
        ? "launch"
        : rt.marketScanPools.has(poolAddress)
          ? "market"
          : undefined;
      const rugcheckBaseUrl =
        rt.config.rugcheckApiUrl !== undefined && rt.config.rugcheckApiUrl.length > 0
          ? rt.config.rugcheckApiUrl
          : undefined;
      const ticketUsd = yield* failOpenPromise(
        "cycle.entry-cap-blood",
        () => maxEntrySizeUsdFor(rt, currentEquityUsd(rt)),
        () => rt.config.maxEntrySizeUsd,
      );
      return yield* Effect.tryPromise(() =>
        evaluateHolderClusterGate({
          config: holderClusterGateConfig(rt.config),
          pool: {
            tokenX: pool.tokenX,
            tokenY: pool.tokenY,
            tokenXSymbol: pool.tokenXSymbol,
            tokenYSymbol: pool.tokenYSymbol,
            tvlUsd: pool.tvlUsd,
            marketCapUsd: holderClusterMarketCapUsd(poolAddress, pool),
          },
          stablecoinMints: rt.config.stablecoinMints ?? new Set<string>(),
          ticketUsd,
          lane,
          rugcheckBaseUrl,
        }),
      ).pipe(
        Effect.catch((err) => {
          logger.warn("Holder-cluster gate failed — screening fails open", {
            pool: poolAddress,
            err: String(err),
          });
          return Effect.succeed(null);
        }),
        Effect.flatMap((gate) => rt.recordHolderClusterRejection(poolAddress, cycleId, gate)),
      );
    });
  }
  function recordHolderClusterRejection(
    poolAddress: string,
    cycleId: string,
    gate: Awaited<ReturnType<typeof evaluateHolderClusterGate>> | null,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    if (gate === null || !gate.blocked) return Effect.succeed(null);
    return Effect.gen(function* () {
      logger.warn("[holder-cluster] pool rejected by holder-cluster screening", {
        pool: poolAddress,
        reason: gate.reason,
      });
      yield* rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId,
          poolAddress,
          action: "HOLD",
          confidence: 0,
          reasoning: gate.reason,
          riskResult: { approved: false, reason: gate.reason },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      yield* rt.memory
        .upsert({
          category: "warning",
          content: `Holder-cluster screening rejected ${poolAddress}: ${gate.reason}`,
          poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      return yield* Effect.succeed<ReadonlyArray<AgentDecision>>([]);
    });
  }
  // Per-leg trust exemption: a freeze-enabled leg is exempt when its mint is
  // on the trusted stablecoin allowlist (STABLECOIN_MINTS). The pool is
  // rejected only when a NON-trusted leg has freeze authority enabled. Data
  // API blacklisting above stays fail-closed — the allowlist never exempts it.
  function screenFreezeAuthority(
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    authX: Effect.Success<ReturnType<typeof rt.adapter.getMintAuthorities>> | null,
    authY: Effect.Success<ReturnType<typeof rt.adapter.getMintAuthorities>> | null,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    const recordSafetyWarning = (content: string) =>
      rt.memory
        .upsert({ category: "warning", content, poolAddress })
        .pipe(Effect.catch(() => Effect.void));
    const rejectForSafety = (reason: string): Effect.Effect<ReadonlyArray<AgentDecision>> =>
      Effect.gen(function* () {
        logger.warn("Pool rejected by safety screening", { pool: poolAddress, reason });
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId,
            poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: `[safety] ${reason}`,
            riskResult: { approved: false, reason: `[safety] ${reason}` },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* recordSafetyWarning(`Safety screening rejected ${poolAddress}: ${reason}`);
        return [];
      });
    return Effect.gen(function* () {
      const {
        freezeEnabledX,
        freezeEnabledY,
        trustedX,
        trustedY,
        untrustedFreezeX,
        untrustedFreezeY,
      } = rt.classifyFreezeTrust(pool, datapiStats, authX, authY);
      if (!(freezeEnabledX || freezeEnabledY)) return null;
      if (!untrustedFreezeX && !untrustedFreezeY) {
        // Every freeze-enabled leg is a trusted stablecoin — exempt.
        const exempted = describeExemptedFreezeLegs(
          pool,
          freezeEnabledX,
          trustedX,
          freezeEnabledY,
          trustedY,
        );
        logger.info("Freeze authority exempted via trusted stablecoin allowlist", {
          pool: poolAddress,
          exempted,
        });
        return null;
      }
      // Token-risk overlay (Wave 18): smart detection for UNTRUSTED
      // freeze-enabled legs. LAZY — Jupiter is consulted only when the
      // overlay is enabled AND an untrusted leg is freeze-enabled.
      function consultFreezeRiskOverlay(): Effect.Effect<
        ReadonlyMap<string, TokenRiskSignal>,
        never
      > {
        if (!tokenRiskScreeningEnabled(rt.config)) {
          return Effect.succeed(new Map<string, TokenRiskSignal>());
        }
        // A failed consult fails OPEN (no signals, decision unchanged) — the
        // overlay is advisory, so a transport failure must never reject into a
        // defect that would abort the cycle.
        return Effect.tryPromise(() =>
          consultTokenRisks([pool.tokenX, pool.tokenY], rt.config),
        ).pipe(
          Effect.catch((err) => {
            logger.warn("Token-risk consult failed — freeze overlay fails open", {
              pool: pool.address,
              err: String(err),
            });
            return Effect.succeed(new Map<string, TokenRiskSignal>());
          }),
        );
      }

      const riskByMint = yield* consultFreezeRiskOverlay();
      const flaggedLegs = rt.classifyFreezeLegs(
        pool,
        datapiStats,
        untrustedFreezeX,
        untrustedFreezeY,
        riskByMint,
      );
      const susLegs = flaggedLegs.filter((leg) => leg.status === "sus");
      if (susLegs.length > 0) {
        return yield* rejectForSafety(
          `Jupiter token audit flags ${rt.describeFreezeLegs(susLegs)} as suspicious (isSus) with freeze authority enabled`,
        );
      }
      const goPlusLegs = flaggedLegs.filter((leg) => leg.status === "goPlusRisk");
      if (goPlusLegs.length > 0) {
        return yield* rejectForSafety(
          `GoPlus token security flags ${rt.describeFreezeLegs(goPlusLegs)} as a contract-level risk with freeze authority enabled`,
        );
      }
      return yield* rt.resolveUnknownFreezeLegs(poolAddress, cycleId, flaggedLegs);
    });
  }
  /** Adjudicate untrusted freeze-enabled legs (isSus first — no exemption cancels it). */
  function classifyFreezeLegs(
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    untrustedFreezeX: boolean,
    untrustedFreezeY: boolean,
    riskByMint: ReadonlyMap<string, TokenRiskSignal>,
  ): Array<{ symbol: string; mint: string; status: FreezeLegStatus }> {
    // isSus and GoPlus hard-risk are checked BEFORE any exemption: a
    // flagged token is rejected even if the Data API marks it verified —
    // one spoofed positive must not cancel the only hard rejects.
    const classifyLeg = (
      flagged: boolean,
      datapiVerified: boolean,
      mint: string,
    ): FreezeLegStatus | null => {
      if (!flagged) return null;
      const signal = riskByMint.get(mint);
      if (signal?.isSus === true) return "sus";
      if (signal?.goPlusHardRisk != null) return "goPlusRisk";
      if (datapiVerified) return "datapiVerified";
      if (signal?.isVerified === true) return "jupiterVerified";
      return "unknown";
    };
    const flaggedLegs: Array<{ symbol: string; mint: string; status: FreezeLegStatus }> = [];
    const legXStatus = classifyLeg(
      untrustedFreezeX,
      datapiStats?.tokenXVerified === true,
      pool.tokenX,
    );
    if (legXStatus !== null) {
      flaggedLegs.push({ symbol: pool.tokenXSymbol, mint: pool.tokenX, status: legXStatus });
    }
    const legYStatus = classifyLeg(
      untrustedFreezeY,
      datapiStats?.tokenYVerified === true,
      pool.tokenY,
    );
    if (legYStatus !== null) {
      flaggedLegs.push({ symbol: pool.tokenYSymbol, mint: pool.tokenY, status: legYStatus });
    }
    return flaggedLegs;
  }
  /** Describe flagged legs for audit strings. */
  function describeFreezeLegs(legs: ReadonlyArray<{ symbol: string; mint: string }>): string {
    return legs.map((leg) => `${leg.symbol} (${leg.mint})`).join(" and ");
  }
  /** Verified legs pass with provenance; unknown legs smart-screen or strictly reject. */
  function resolveUnknownFreezeLegs(
    poolAddress: string,
    cycleId: string,
    flaggedLegs: Array<{ symbol: string; mint: string; status: FreezeLegStatus }>,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    const recordSafetyWarning = (content: string) =>
      rt.memory
        .upsert({ category: "warning", content, poolAddress })
        .pipe(Effect.catch(() => Effect.void));
    const rejectForSafety = (reason: string): Effect.Effect<ReadonlyArray<AgentDecision>> =>
      Effect.gen(function* () {
        logger.warn("Pool rejected by safety screening", { pool: poolAddress, reason });
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId,
            poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: `[safety] ${reason}`,
            riskResult: { approved: false, reason: `[safety] ${reason}` },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* recordSafetyWarning(`Safety screening rejected ${poolAddress}: ${reason}`);
        return [];
      });
    return Effect.gen(function* () {
      for (const leg of flaggedLegs) {
        if (leg.status === "datapiVerified") {
          logger.warn("Freeze authority exempted via Data API verification", {
            pool: poolAddress,
            token: `${leg.symbol} (${leg.mint})`,
          });
          yield* recordSafetyWarning(
            `${leg.symbol} (${leg.mint}) is a verified token (Meteora Data API) with freeze authority — exempted`,
          );
        } else if (leg.status === "jupiterVerified") {
          logger.warn("Freeze authority passed via Jupiter verification", {
            pool: poolAddress,
            token: `${leg.symbol} (${leg.mint})`,
          });
          yield* recordSafetyWarning(
            `${leg.symbol} (${leg.mint}) is a Jupiter Verified token with freeze authority — passed by risk overlay`,
          );
        }
      }
      const unknownLegs = flaggedLegs.filter((leg) => leg.status === "unknown");
      if (unknownLegs.length > 0) {
        if (rt.config.freezeSmartScreening === true) {
          // Smart screening: pass the untrusted freeze-enabled pool through to
          // the quality pipeline (pre-filters / confidence / risk gates remain
          // the backstop). No rejected [safety] HOLD audit — the pool genuinely
          // continues processing.
          logger.warn("Freeze authority passed to quality pipeline (smart screening)", {
            pool: poolAddress,
            freezeEnabled: rt.describeFreezeLegs(unknownLegs),
          });
          yield* recordSafetyWarning(
            `Freeze authority enabled on ${rt.describeFreezeLegs(unknownLegs)} for ${poolAddress}; FREEZE_SMART_SCREENING active — quality pipeline decides`,
          );
        } else {
          return yield* rejectForSafety(
            `Freeze authority enabled on ${rt.describeFreezeLegs(unknownLegs)}; add trusted stablecoin mints to STABLECOIN_MINTS to exempt, or set FREEZE_SMART_SCREENING=true`,
          );
        }
      }
      return null;
    });
  }
  /** Entry pre-filter + memory recall (null = positionless pool skipped). Metrics
   * are computed inline by the caller so the hot-window lane keeps its
   * original position between the metric warning and the pre-filter. */
  function gatePoolQuality(
    poolAddress: string,
    pool: PoolState,
    metrics: PoolMetrics,
    hotLaneOwnsPool: boolean,
    prospectiveLane: LaneId,
  ) {
    // oxlint-disable-next-line complexity -- batched pre-filter Blood decisions add a decode branch.
    return Effect.gen(function* () {
      const laneT = rt.laneThresholds[prospectiveLane];
      // Launch/runner pools are admitted under LAUNCH_SCAN_MIN_TVL_USD; gate
      // their pre-filter with that lane floor instead of the normal-lane
      // MIN_POOL_TVL_USD so $5k–$100k launch pools reach the launch gates.
      const minTvlUsd =
        prospectiveLane === "launch"
          ? (rt.config.launchScanMinTvlUsd ?? 5_000)
          : rt.config.minPoolTvlUsd;
      const volumeAuthReq = volumeAuthRequest("volume-auth", [
        {
          name: "prefilter",
          measured: hasMeasuredVolume(metrics),
          authMilli: volumeAuthMilliOf(metrics),
          floorMilli: volumeAuthFloorMilli(laneT.volumeAuthThreshold),
        },
      ]);
      const binUtilReq =
        metrics.binUtilizationActive !== undefined && metrics.binUtilizationTotal !== undefined
          ? binUtilizationRequest("bin-utilization", [
              {
                name: "prefilter",
                binKnown: metrics.binUtilizationKnown !== false,
                activeCount: metrics.binUtilizationActive,
                totalBins: metrics.binUtilizationTotal,
                thresholdBps: binUtilizationThresholdBps(laneT.minBinUtilization),
              },
            ])
          : null;
      const tvlReq = tvlThresholdRequest("tvl-threshold-prefilter", [
        {
          name: "prefilter",
          tvlMicro: usdFieldToMicroUsd(pool.tvlUsd, pool.tvlUsdMicro),
          floorMicro: usdToMicroUsd(minTvlUsd),
        },
      ]);
      const preFilterRequests: Array<BloodEntryKernelRequest<unknown>> = [volumeAuthReq, tvlReq];
      if (binUtilReq !== null) preFilterRequests.push(binUtilReq);
      const preFilterKernelResult = yield* failOpenPromise(
        "cycle.pre-filter-blood",
        () => runBloodEntryBatch(preFilterRequests, { pool: poolAddress }),
        () => null,
      );
      let preFilterKernel: PreFilterKernelDecisions;
      if (preFilterKernelResult !== null) {
        const volume = volumeAuthReq.read(preFilterKernelResult)["prefilter"];
        const bin =
          binUtilReq === null ? undefined : binUtilReq.read(preFilterKernelResult)["prefilter"];
        const tvl = tvlReq.read(preFilterKernelResult)["prefilter"];
        preFilterKernel = {
          volumeAuthRejected: volume?.fires,
          binUtilizationRejected: bin?.below,
          tvlRejected: tvl?.belowFloor ?? true,
        };
      } else {
        // Primary kernels unavailable: fail closed (reject the pool).
        preFilterKernel = {
          volumeAuthRejected: true,
          binUtilizationRejected: binUtilReq === null ? undefined : true,
          tvlRejected: true,
        };
      }
      const entryEligible = rt.strategy.passesPreFilter(
        pool,
        metrics.volumeAuthenticity,
        metrics.binUtilization,
        minTvlUsd,
        laneT.volumeAuthThreshold,
        laneT.minBinUtilization,
        hasMeasuredVolume(metrics),
        metrics.binUtilizationKnown,
        volumeAuthMilliOf(metrics),
        metrics.binUtilizationActive,
        metrics.binUtilizationTotal,
        preFilterKernel,
      );
      if (!entryEligible) {
        logger.debug("Pool failed entry pre-filter", {
          pool: poolAddress,
          reasons: preFilterFailures({
            tvlUsd: pool.tvlUsd,
            authScore: metrics.volumeAuthenticity,
            binUtilization: metrics.binUtilization,
            minTvlUsd,
            minAuthScore: laneT.volumeAuthThreshold,
            minBinUtilization: laneT.minBinUtilization,
            authKnown: hasMeasuredVolume(metrics),
            binUtilizationKnown: metrics.binUtilizationKnown,
            binUtilizationActive: metrics.binUtilizationActive,
            binUtilizationTotal: metrics.binUtilizationTotal,
            kernel: preFilterKernel,
          }),
        });
        // Deteriorating liquidity/volume must not suppress the very exits
        // that protect positions from that deterioration.
        if (!hotLaneOwnsPool && positionsForPool(rt.trackedPositions, poolAddress).length === 0) {
          return null;
        }
      }
      // Check memory for warnings. AX-PERF: the KNN recall (embedding +
      // expanding-window vec0 queries) only fed the deleted sync agent
      // prompt; the deterministic boolean is a SQL existence check and no
      // recall runs. Fail-open to false either way.
      const warnings: Array<{ category: string; createdAt: number }> = [];
      const hasRecentWarning =
        rt.recentWarningPools != null
          ? rt.recentWarningPools.has(poolAddress)
          : yield* rt.db
              .hasRecentPoolWarning(poolAddress, Date.now() - RECENT_WARNING_WINDOW_MS)
              .pipe(Effect.catch(() => Effect.succeed(false)));
      return { metrics, warnings, hasRecentWarning, entryEligible };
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
    findPendingProposal,
    parseAprObsRing,
    runnerAprMaxGapMs,
    recordRunnerAprObservation,
    trackRunnerApr,
    shouldPreserveCachedBlacklist,
    readDatapiObservation,
    resolveDatapiStats,
    lowestEnabledLaneTvlFloorUsd,
    resolveSecondaryPoolStats,
    prefetchColdPathCachesForCycle,
    secondaryFeeRateForPool,
    resolvePoolStats,
    capturePoolSnapshot,
    classifyFreezeTrust,
    screenPoolSafety,
    screenHolderClusters,
    recordHolderClusterRejection,
    screenFreezeAuthority,
    classifyFreezeLegs,
    describeFreezeLegs,
    resolveUnknownFreezeLegs,
    gatePoolQuality,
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
export function needsFreshRunnerPrint(rt: LiveProgramRuntime, poolAddress: string): boolean {
  if (rt.config.marketScanRunnerEnabled !== true) return false;
  const observed = rt.poolFeeAprByAddress.get(poolAddress);
  if (observed === undefined || observed.measured !== true) return false;
  const runnerFloorAprPct = rt.config.marketScanRunnerMinFeeApr ?? DEFAULT_RUNNER_MIN_FEE_APR;
  return observed.feeAprPct >= runnerFloorAprPct;
}
