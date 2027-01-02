import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ConfigService } from "./contracts/core.js";
import {
  DlmmProMarketService,
  type DlmmProMarketApi,
  type DlmmProPoolObservation,
} from "./contracts/market-and-external.js";
import { createLogger } from "./logger.js";
import { failOpenPromise } from "./promise-seam.js";
import { BoundedTtlCache, PublicProviderBreaker, RequestPacer } from "./public-data-client.js";
import type { VenuePoolSnapshot } from "./venue-model.js";
import {
  fetchDlmmProPoolReadOnly,
  fetchDlmmProPoolsReadOnly,
  type DlmmProRequestOptions,
} from "./venues/dlmm-pro-readonly.js";
import type { FetchLike } from "./venues/readonly-http.js";

export type {
  DlmmProPoolObservation,
  DlmmProPoolTokenInfo,
} from "./contracts/market-and-external.js";

/**
 * Read-only Meteora DLMM Pro market-data provider for the paper-only lane.
 *
 * Scope: normalized observations for `engine/dlmm-pro-paper-service.ts` ONLY.
 * Nothing here can place orders, touch a wallet, or enter the Meteora scan
 * set; the underlying client is the keyless DLMM Pro read-only provider
 * (`engine/venues/dlmm-pro-readonly.ts`, fail-open null/[]). Pacing, bounded
 * TTL caching + single-flight coalescing, and the circuit breaker mirror the
 * Orca/Raydium read-only services.
 */

const logger = createLogger("dlmm-pro-market");

const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_INTERVAL_MS = 1_000;
const OBSERVATION_CACHE_TTL_MS = 60_000;
const REQUEST_CACHE_TTL_MS = 10_000;
const MAX_OBSERVATION_CACHE_ENTRIES = 500;
const MAX_LIST_CACHE_ENTRIES = 50;
const BREAKER_FAILURE_THRESHOLD = 3;
const BREAKER_OPEN_MS = 30_000;

interface DlmmProFetchOptions {
  readonly baseUrl?: string | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly observedAtMs?: number | undefined;
  readonly holdHorizonMs?: number | undefined;
}

function pairNameOf(snapshot: VenuePoolSnapshot): string {
  const x = snapshot.tokenX.symbol ?? snapshot.tokenX.mint.slice(0, 4);
  const y = snapshot.tokenY.symbol ?? snapshot.tokenY.mint.slice(0, 4);
  return `${x}/${y}`;
}

function poolAgeHoursAt(createdAtMs: number | null, observedAt: number): number | null {
  if (createdAtMs === null) return null;
  const age = Math.max(0, observedAt - createdAtMs) / 3_600_000;
  return Number.isFinite(age) ? age : null;
}

// oxlint-disable-next-line complexity -- projection from the read-only snapshot; one branch per optional field.
function observationFromSnapshot(
  snapshot: VenuePoolSnapshot,
  observedAtMs: number = snapshot.observedAt,
): DlmmProPoolObservation | null {
  if (snapshot.venue !== "meteora-dlmm-pro") return null;
  const details = snapshot.dlmmPro;
  if (details === undefined) return null;
  const ticks = snapshot.liquidity.kind === "ticks" ? snapshot.liquidity : null;
  return {
    protocol: "dlmm-pro",
    venue: "meteora-dlmm-pro",
    poolAddress: snapshot.poolAddress,
    pairName: pairNameOf(snapshot),
    tokenX: {
      mint: snapshot.tokenX.mint,
      symbol: snapshot.tokenX.symbol,
      decimals: snapshot.tokenX.decimals,
    },
    tokenY: {
      mint: snapshot.tokenY.mint,
      symbol: snapshot.tokenY.symbol,
      decimals: snapshot.tokenY.decimals,
    },
    priceNative: details.priceNative,
    currentTick: ticks?.currentTick ?? null,
    tickSpacing: details.tickSpacing ?? ticks?.tickSpacing ?? null,
    spacingBps: details.spacingBps,
    tvlUsd: snapshot.tvlUsd,
    volume24hUsd: snapshot.volume24hUsd,
    fees24hUsd: snapshot.fees24hUsd,
    fees1hUsd: details.fees1hUsd ?? null,
    fees4hUsd: details.fees4hUsd ?? null,
    fees12hUsd: details.fees12hUsd ?? null,
    volume30mUsd: details.volume30mUsd ?? null,
    volume1hUsd: details.volume1hUsd ?? null,
    feeTvlRatio30mPct: details.feeTvlRatio30mPct ?? null,
    feeTvlRatio1hPct: details.feeTvlRatio1hPct ?? null,
    hasFeeScheduler: details.hasFeeScheduler ?? null,
    feeSchedulerActive: details.feeSchedulerActive ?? null,
    launchpad: details.launchpad ?? null,
    baseFeePct: details.baseFeePct ?? null,
    collectFeeMode: details.collectFeeMode ?? null,
    feeSchedule: details.feeSchedule,
    activationTimeMs: details.activationTimeMs,
    isActive: details.isActive,
    actionFlags: {
      addLiquidity: details.addLiquidityEnabled ?? null,
      removeLiquidity: details.removeLiquidityEnabled ?? null,
      swap: details.swapEnabled ?? null,
    },
    safety: {
      blacklisted: snapshot.safety.blacklisted,
      verifiedX: snapshot.safety.verifiedX,
      verifiedY: snapshot.safety.verifiedY,
      freezeDisabledX: snapshot.safety.freezeDisabledX,
      freezeDisabledY: snapshot.safety.freezeDisabledY,
    },
    circuitBreakerTripped: details.circuitBreakerTripped,
    actionsDisabled: details.actionsDisabled,
    poolEnterEligibility: details.poolEnterEligibility,
    supportsNativeLimitOrders: details.supportsNativeLimitOrders,
    feePctNow: details.feePctNow,
    expectedAverageFeePct: details.expectedAverageFeePct,
    expectedFeeAprPct: details.expectedFeeAprPct,
    expectedFees24hUsd: details.expectedFees24hUsd,
    tokenXPriceUsd: snapshot.tokenX.priceUsd,
    tokenYPriceUsd: snapshot.tokenY.priceUsd,
    poolCreatedAtMs: details.poolCreatedAtMs,
    poolAgeHours: poolAgeHoursAt(details.poolCreatedAtMs, observedAtMs),
    observedAt: observedAtMs,
    holdHorizonMs: details.holdHorizonMs,
    statsSource: "dlmm-pro-api",
    warnings: snapshot.warnings,
  };
}

const marketPacer = new RequestPacer(DEFAULT_REQUEST_INTERVAL_MS);
const marketBreaker = new PublicProviderBreaker(BREAKER_FAILURE_THRESHOLD, BREAKER_OPEN_MS);
const observationCache = new BoundedTtlCache<DlmmProPoolObservation>(MAX_OBSERVATION_CACHE_ENTRIES);
const listCache = new BoundedTtlCache<ReadonlyArray<DlmmProPoolObservation>>(
  MAX_LIST_CACHE_ENTRIES,
);
interface DlmmProRequestOutcome<T> {
  readonly data: T;
  readonly cacheable: boolean;
}

const poolRequestCache = new BoundedTtlCache<DlmmProRequestOutcome<DlmmProPoolObservation | null>>(
  MAX_OBSERVATION_CACHE_ENTRIES,
);
const listRequestCache = new BoundedTtlCache<
  DlmmProRequestOutcome<ReadonlyArray<DlmmProPoolObservation> | null>
>(MAX_LIST_CACHE_ENTRIES);

interface MutableDlmmProRequestOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  holdHorizonMs?: number;
  nowMs?: number;
}

function readonlyOpts(options: DlmmProFetchOptions): DlmmProRequestOptions {
  const projected: MutableDlmmProRequestOptions = {};
  if (options.baseUrl !== undefined) projected.baseUrl = options.baseUrl;
  if (options.fetchImpl !== undefined) projected.fetchImpl = options.fetchImpl;
  projected.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  if (options.holdHorizonMs !== undefined) projected.holdHorizonMs = options.holdHorizonMs;
  if (options.observedAtMs !== undefined) projected.nowMs = options.observedAtMs;
  return projected;
}

function sortObservations(
  observations: ReadonlyArray<DlmmProPoolObservation>,
): ReadonlyArray<DlmmProPoolObservation> {
  return observations
    .slice()
    .sort(
      (a, b) =>
        (b.expectedFeeAprPct ?? -1) - (a.expectedFeeAprPct ?? -1) ||
        (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0) ||
        a.poolAddress.localeCompare(b.poolAddress),
    );
}

/** Fetch one DLMM Pro observation (read-only). Never throws. */
async function getDlmmProObservation(
  poolAddress: string,
  options: DlmmProFetchOptions = {},
): Promise<DlmmProPoolObservation | null> {
  const address = poolAddress.trim();
  if (address.length === 0) return null;
  const cacheKey = `${options.baseUrl ?? ""}|${address}`;
  const cached = observationCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const outcome = await poolRequestCache.getOrFetch(
      cacheKey,
      REQUEST_CACHE_TTL_MS,
      async () => {
        if (!marketBreaker.canTry()) return { data: null, cacheable: false };
        let recorded = false;
        try {
          await marketPacer.wait();
          const snapshot = await fetchDlmmProPoolReadOnly(address, readonlyOpts(options));
          if (snapshot === null) {
            marketBreaker.recordFailure();
            recorded = true;
            return { data: null, cacheable: true };
          }
          marketBreaker.recordSuccess();
          recorded = true;
          const observation = observationFromSnapshot(snapshot, options.observedAtMs);
          if (observation === null) return { data: null, cacheable: true };
          observationCache.set(cacheKey, observation, OBSERVATION_CACHE_TTL_MS);
          return { data: observation, cacheable: true };
        } catch (error) {
          // Guarantee the trial records an outcome on unexpected throws.
          if (!recorded) marketBreaker.recordFailure();
          logger.warn("DLMM Pro observation fetch failed", {
            pool: address,
            error: error instanceof Error ? error.message : String(error),
          });
          return { data: null, cacheable: true };
        }
      },
      Date.now(),
      (value) => value.cacheable,
    );
    return outcome.data;
  } catch (error) {
    logger.warn("DLMM Pro observation fetch failed", {
      pool: address,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Fetch top DLMM Pro observations sorted by scheduled expected fee APR desc. */
async function getDlmmProTopObservations(
  limit: number,
  options: DlmmProFetchOptions = {},
): Promise<ReadonlyArray<DlmmProPoolObservation>> {
  if (!Number.isFinite(limit)) return [];
  const bounded = Math.min(Math.max(Math.trunc(limit), 1), 1_000);
  const cacheKey = `${options.baseUrl ?? ""}|top|${bounded}`;
  const cached = listCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const outcome = await listRequestCache.getOrFetch(
      cacheKey,
      REQUEST_CACHE_TTL_MS,
      async () => {
        if (!marketBreaker.canTry()) return { data: null, cacheable: false };
        let recorded = false;
        try {
          await marketPacer.wait();
          const snapshots = await fetchDlmmProPoolsReadOnly(bounded, readonlyOpts(options));
          if (snapshots.length === 0) {
            marketBreaker.recordFailure();
            recorded = true;
            return { data: null, cacheable: true };
          }
          marketBreaker.recordSuccess();
          recorded = true;
          const observations = snapshots
            .map((snapshot) => observationFromSnapshot(snapshot, options.observedAtMs))
            .filter((observation): observation is DlmmProPoolObservation => observation !== null);
          const sorted = sortObservations(observations);
          listCache.set(cacheKey, sorted, OBSERVATION_CACHE_TTL_MS);
          return { data: sorted, cacheable: true };
        } catch (error) {
          if (!recorded) marketBreaker.recordFailure();
          logger.warn("DLMM Pro top-pools fetch failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          return { data: null, cacheable: true };
        }
      },
      Date.now(),
      (value) => value.cacheable,
    );
    return outcome.data ?? [];
  } catch (error) {
    logger.warn("DLMM Pro top-pools fetch failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * Thin live layer for program.ts, symmetric with the Orca/Raydium market
 * layers. All pacing, caching, and breaker state lives in this module.
 */
export const DlmmProMarketLive = Layer.effect(
  DlmmProMarketService,
  Effect.gen(function* () {
    const config = yield* ConfigService;
    const baseUrl = config.dlmmProApiUrl;
    logger.debug("DLMM Pro market service ready", { configured: baseUrl !== undefined });
    return {
      getPool: (poolAddress: string) =>
        failOpenPromise(
          "dlmm-pro.pool",
          () => getDlmmProObservation(poolAddress, { baseUrl }),
          () => null,
        ),
      getTopPools: (limit: number) =>
        failOpenPromise<ReadonlyArray<DlmmProPoolObservation>>(
          "dlmm-pro.top-pools",
          () => getDlmmProTopObservations(limit, { baseUrl }),
          () => [],
        ),
    } satisfies DlmmProMarketApi;
  }),
);
