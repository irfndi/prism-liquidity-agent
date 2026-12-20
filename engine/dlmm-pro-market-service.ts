import { Effect, Layer } from "effect";
import { ConfigService } from "./contracts/core.js";
import {
  DlmmProMarketService,
  type DlmmProMarketApi,
  type DlmmProPoolObservation,
} from "./contracts/market-and-external.js";
import { createLogger } from "./logger.js";
import {
  BoundedTtlCache,
  PublicProviderBreaker,
  RequestPacer,
  type CacheableResult,
} from "./public-data-client.js";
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
    feeSchedule: details.feeSchedule,
    activationTimeMs: details.activationTimeMs,
    isActive: details.isActive,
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
const poolRequestCache = new BoundedTtlCache<CacheableResult<DlmmProPoolObservation | null>>(
  MAX_OBSERVATION_CACHE_ENTRIES,
);
const listRequestCache = new BoundedTtlCache<
  CacheableResult<ReadonlyArray<DlmmProPoolObservation> | null>
>(MAX_LIST_CACHE_ENTRIES);

export function clearDlmmProCacheForTest(): void {
  observationCache.clear();
  listCache.clear();
  poolRequestCache.clear();
  listRequestCache.clear();
  marketBreaker.reset();
  marketPacer.reset();
}

export function setDlmmProRequestIntervalMsForTest(ms: number): void {
  marketPacer.intervalMs = ms;
  marketPacer.reset();
}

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
export async function getDlmmProObservation(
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
        // Breaker denial is not a provider result: never cache it, or a trial
        // that closes the breaker would still serve this key's stale denial.
        if (!marketBreaker.canTry()) return { value: null, cacheable: false };
        await marketPacer.wait();
        const snapshot = await fetchDlmmProPoolReadOnly(address, readonlyOpts(options));
        if (snapshot === null) {
          marketBreaker.recordFailure();
          return { value: null, cacheable: true };
        }
        marketBreaker.recordSuccess();
        const observation = observationFromSnapshot(snapshot, options.observedAtMs);
        if (observation === null) return { value: null, cacheable: true };
        observationCache.set(cacheKey, observation, OBSERVATION_CACHE_TTL_MS);
        return { value: observation, cacheable: true };
      },
      Date.now(),
      (result) => result.cacheable,
    );
    return outcome.value;
  } catch (error) {
    logger.warn("DLMM Pro observation fetch failed", {
      pool: address,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Fetch top DLMM Pro observations sorted by scheduled expected fee APR desc. */
export async function getDlmmProTopObservations(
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
        if (!marketBreaker.canTry()) return { value: null, cacheable: false };
        await marketPacer.wait();
        const snapshots = await fetchDlmmProPoolsReadOnly(bounded, readonlyOpts(options));
        if (snapshots.length === 0) {
          marketBreaker.recordFailure();
          return { value: null, cacheable: true };
        }
        marketBreaker.recordSuccess();
        const observations = snapshots
          .map((snapshot) => observationFromSnapshot(snapshot, options.observedAtMs))
          .filter((observation): observation is DlmmProPoolObservation => observation !== null);
        const sorted = sortObservations(observations);
        listCache.set(cacheKey, sorted, OBSERVATION_CACHE_TTL_MS);
        return { value: sorted, cacheable: true };
      },
      Date.now(),
      (result) => result.cacheable,
    );
    return outcome.value ?? [];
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
        Effect.promise(() => getDlmmProObservation(poolAddress, { baseUrl })),
      getTopPools: (limit: number) =>
        Effect.promise(() => getDlmmProTopObservations(limit, { baseUrl })),
    } satisfies DlmmProMarketApi;
  }),
);
