import { Effect, Layer } from "effect";
import { createLogger } from "./logger.js";
import { GeckoTerminalService } from "./services.js";
import { positivePriceOrNull, type PoolState } from "./types.js";

/**
 * GeckoTerminal secondary pool-stats source. Sits between the Meteora Data API
 * (primary, datapi-exclusive safety signals) and the adapter's fabricated
 * heuristic (last resort). When the Data API is unreachable, GeckoTerminal's
 * keyless public API (30 req/min) supplies REAL 24h volume and reserve TVL so
 * volume-authenticity, TVL gates and the fee/IL ratio are computed from
 * measured data instead of `tvlUsd × modeled turnover`.
 *
 * Module-function core with an injectable `fetchImpl` (so the pure parsing and
 * the pacing stay unit-testable without layers), plus a thin `GeckoTerminalLive`
 * Effect layer at the bottom. program.ts consumes it through the
 * `GeckoTerminalService` Context.Tag (symmetric with `meteoraDatapi`) — the
 * `Effect.promise` network call lives in that layer, not in program logic.
 *
 * LIVE-VERIFIED contract (2026-07-22, 5 pools across meteora/orca/raydium-clmm/
 * pancakeswap-v3-solana + raydium-v4 CPMM):
 *   - `data.attributes.volume_usd.h24`  → real 24h volume as a numeric STRING.
 *   - `data.attributes.reserve_in_usd`  → real reserve TVL as a numeric STRING.
 *   - `data.attributes.pool_fee_percentage` → **null for EVERY pool tested.**
 *     GeckoTerminal does not expose a usable fee rate for concentrated-liquidity
 *     pools (their fees are dynamic per bin). The field name is
 *     `pool_fee_percentage` (NOT `fee_percentage`); do NOT rediscover the API.
 *   - Unknown pool → HTTP 404 `{"errors":[{"status":"404","title":"Not Found"}]}`.
 *
 * Because `pool_fee_percentage` is null for the pools Prism watches, fees are
 * derived as `realVolume24h × baseFeeRate`, where the caller passes the pool's
 * binStep-derived base-fee rate (`0.0025 + binStep/1e4`, same model the adapter
 * uses) — applied to REAL volume, so it is materially better than the heuristic
 * (which applies the rate to FABRICATED volume), and is honestly tagged
 * `statsSource: "geckoterminal"` rather than `datapi`. When GeckoTerminal does
 * populate `pool_fee_percentage` (a percentage, e.g. 0.25 = 0.25%) it takes
 * precedence. Data-API-exclusive safety signals (blacklist/freeze/verification/
 * farm) are NEVER sourced from here — they stay null and the safety screener's
 * fail-open handling of null is unaffected.
 */

const logger = createLogger("gecko-terminal");

const DEFAULT_BASE_URL = "https://api.geckoterminal.com/api/v2";
const REQUEST_TIMEOUT_MS = 10_000;

// ─── Request pacing (30 req/min keyless endpoint) ────────────────────────────
// Discovery can fan out ~50 pools per cycle; if the Data API is down mid-scan
// every one of them falls through to GeckoTerminal, whose keyless tier allows
// 30 req/min. At ≥2.1s between requests (28/min) a full 50-pool list drains over
// ~2 minutes instead of exhausting the quota mid-list — the 429 → null
// fail-through in getGeckoPoolStats remains the backstop for bursts pacing
// cannot absorb.

const DEFAULT_REQUEST_INTERVAL_MS = 2_100;
// BR5: response cache — this was the only HTTP client with none, so a
// datapi+DexScreener outage refetched every pool every cycle (and paid the
// 2.1 s pacing slot each time). Successes cache 5 min (stats are 24h-window
// aggregates; modeled fees abstain downstream anyway).
// AX-PERF: failures now negative-cache for 60 s per pool. During a total
// outage the old behavior paid a 2.1 s pacing slot PER POOL PER CYCLE
// forever (80 pools ≈ 168 s of pure pacing serialized into every cycle);
// a 60 s miss TTL cuts that ~30x at 60 s cadence while still retrying
// every minute — fall-through semantics unchanged (null either way).
const GECKO_STATS_CACHE_TTL_MS = 300_000;
const GECKO_MISS_CACHE_TTL_MS = 60_000;
const geckoStatsCache = new Map<
  string,
  { readonly stats: GeckoPoolStats; readonly fetchedAt: number }
>();
const geckoMissCache = new Map<string, number>();

function isGeckoMissCached(cacheKey: string): boolean {
  const at = geckoMissCache.get(cacheKey);
  if (at === undefined) return false;
  if (Date.now() - at >= GECKO_MISS_CACHE_TTL_MS) {
    geckoMissCache.delete(cacheKey);
    return false;
  }
  return true;
}

function rememberGeckoMiss(cacheKey: string): void {
  const now = Date.now();
  for (const [key, at] of geckoMissCache) {
    if (now - at >= GECKO_MISS_CACHE_TTL_MS) geckoMissCache.delete(key);
  }
  geckoMissCache.set(cacheKey, now);
}

/** Drop every expired entry (write-path sweep; see readGeckoStatsCache). */
function pruneGeckoStatsCache(now: number): void {
  for (const [key, entry] of geckoStatsCache) {
    if (now - entry.fetchedAt >= GECKO_STATS_CACHE_TTL_MS) {
      geckoStatsCache.delete(key);
    }
  }
}

function readGeckoStatsCache(cacheKey: string): GeckoPoolStats | null {
  const cached = geckoStatsCache.get(cacheKey);
  if (cached === undefined) return null;
  if (Date.now() - cached.fetchedAt >= GECKO_STATS_CACHE_TTL_MS) {
    // Evict expired entries on read so the map stays bounded by pools
    // touched within one TTL window (BR5 review).
    geckoStatsCache.delete(cacheKey);
    return null;
  }
  return cached.stats;
}
// Absolute timestamp of the next slot a request may occupy. Reserved
// synchronously (before any await) so concurrent callers cannot all pass the
// pacing check at once and burst past the keyless rate limit.
let nextGeckoRequestAt = 0;
let requestIntervalMs = DEFAULT_REQUEST_INTERVAL_MS;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** TEST-ONLY: override the minimum inter-request interval (call with 0 to
 *  disable pacing in fast unit tests, or a small value for the pacing test).
 *  Restore to DEFAULT_REQUEST_INTERVAL_MS afterwards; production never calls
 *  this and keeps the 2.1s interval. */
export function setGeckoRequestIntervalMsForTest(ms: number): void {
  requestIntervalMs = ms;
}

/**
 * The `fetch` call surface the module needs. A bare call signature rather than
 * the runtime's full `typeof fetch`, so the global `fetch` and a plain injected
 * fake are both assignable without casts.
 */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Real pool stats resolved from GeckoTerminal. `tvlUsd` is null when the pool
 *  has no usable reserve — the caller treats that as "unavailable" and falls
 *  through to the next source rather than enriching with garbage. */
export interface GeckoPoolStats {
  readonly tvlUsd: number | null;
  readonly volume24hUsd: number;
  readonly fees24hUsd: number;
  readonly basePriceUsd: number | null;
  readonly quotePriceUsd: number | null;
}

// ─── Response parsing (live-verified semantics) ──────────────────────────────

interface RawVolume {
  readonly h24: unknown;
}

interface RawGeckoAttributes {
  readonly volume_usd: RawVolume;
  readonly reserve_in_usd: unknown;
  readonly pool_fee_percentage: unknown;
  readonly base_token_price_usd: unknown;
  readonly quote_token_price_usd: unknown;
}

interface RawGeckoData {
  readonly attributes: RawGeckoAttributes;
}

interface RawGeckoResponse {
  readonly data: RawGeckoData;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

/** Parse a numeric STRING or number into a finite number, else null. GeckoTerminal
 *  returns numeric fields as decimal strings ("23551730.42"). */
function readFiniteNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) === "[object Number]") {
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    const num = value as number;
    return Number.isFinite(num) ? num : null;
  }
  if (
    Object.prototype.toString.call(value) === "[object String]" &&
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    (value as string).trim().length > 0
  ) {
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    const parsed = Number(value as string);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * GeckoTerminal's `pool_fee_percentage` is a PERCENTAGE (e.g. 0.25 = 0.25%), so
 * the decimal fraction is value/100. Null for every concentrated-liquidity pool
 * tested (verified live 2026-07-22) — the binStep-derived baseFeeRate is the
 * operative path; this only ever runs if GeckoTerminal starts populating it.
 */
function parseFeePercentageFraction<T>(value: T): number | null {
  const num = readFiniteNumber(value);
  if (num === null || num < 0) return null;
  return num / 100;
}

/** Read the pool attributes envelope, or null when the shape is off. */
function readGeckoAttributes<T>(raw: T): RawGeckoAttributes | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const data = (raw as RawGeckoResponse).data;
  if (!isNonNullObject(data)) return null;
  const attrs = data.attributes;
  if (!isNonNullObject(attrs)) return null;
  return attrs;
}

/** Read 24h volume; null when missing or non-positive (unusable downstream). */
function readGeckoVolume24h(attrs: RawGeckoAttributes): number | null {
  const volumeUsd = attrs.volume_usd;
  const volume = isNonNullObject(volumeUsd) ? readFiniteNumber(volumeUsd.h24) : null;
  if (volume === null || volume <= 0) return null;
  return volume;
}

/** Read a reserve figure; non-positive values degrade to null (unavailable). */
function readUsableReserve<T>(value: T): number | null {
  const reserve = readFiniteNumber(value);
  if (reserve !== null && reserve <= 0) return null;
  return reserve;
}

/** Resolve an optional base-URL override (env, then default) to a clean endpoint. */
function resolveGeckoBaseUrl(configured: string | undefined, envUrl: string | undefined): string {
  const base = (configured ?? envUrl ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  return base.length > 0 ? base : DEFAULT_BASE_URL;
}

/** Reserve the next pacing slot; returns the millis the caller must wait. */
function claimGeckoRequestSlot(nowMs: number): number {
  const delayMs = Math.max(0, nextGeckoRequestAt - nowMs);
  nextGeckoRequestAt = Math.max(nowMs, nextGeckoRequestAt) + requestIntervalMs;
  return delayMs;
}

/**
 * Parse one `GET /networks/solana/pools/{address}` response. Returns null when
 * the payload is not a usable pool object or 24h volume cannot be read (the one
 * field every downstream gate needs). `tvlUsd` is null (not a failure) when the
 * reserve is missing — the caller decides whether to treat that as unavailable.
 *
 * `baseFeeRate` is the pool's binStep-derived base-fee fraction used to price
 * real volume into fees when `pool_fee_percentage` is null (always, for DLMM).
 */
export function parseGeckoPoolStats<T>(raw: T, baseFeeRate: number): GeckoPoolStats | null {
  const attrs = readGeckoAttributes(raw);
  if (attrs === null) return null;
  const volume24hUsd = readGeckoVolume24h(attrs);
  if (volume24hUsd === null) return null;
  const effectiveFeeRate = parseFeePercentageFraction(attrs.pool_fee_percentage) ?? baseFeeRate;

  return {
    tvlUsd: readUsableReserve(attrs.reserve_in_usd),
    volume24hUsd,
    fees24hUsd: volume24hUsd * effectiveFeeRate,
    basePriceUsd: positivePriceOrNull(readFiniteNumber(attrs.base_token_price_usd)),
    quotePriceUsd: positivePriceOrNull(readFiniteNumber(attrs.quote_token_price_usd)),
  };
}

// ─── Pool enrichment (source-aware) ──────────────────────────────────────────

/**
 * Replace heuristic tvl/volume/fees with real GeckoTerminal values. Mirrors
 * `enrichPoolWithDatapi` but tags `statsSource: "geckoterminal"` and leaves the
 * Data-API-exclusive signals (farm, verification, freeze) null — gecko never
 * sources safety data. APR is recomputed into the engine's annualized-percent
 * convention from the real fees/TVL. `stats.tvlUsd` is non-null on this path
 * (`getGeckoPoolStats` returns null when the reserve is missing).
 */
export function enrichPoolFromGecko(pool: PoolState, stats: GeckoPoolStats): PoolState {
  const tvlUsd = stats.tvlUsd;
  const aprAnnualizedPct =
    tvlUsd !== null && tvlUsd > 0 && stats.fees24hUsd > 0
      ? ((stats.fees24hUsd * 365) / tvlUsd) * 100
      : pool.apr;
  return {
    ...pool,
    tvlUsd: tvlUsd !== null && tvlUsd > 0 ? tvlUsd : pool.tvlUsd,
    volume24hUsd: stats.volume24hUsd,
    fees24hUsd: stats.fees24hUsd,
    apr: aprAnnualizedPct,
    hasFarm: null,
    farmAprPct: null,
    statsSource: "geckoterminal",
    // Token USD prices (#325): secondary base/quote prices fill the quote
    // price when datapi was absent (program only enriches from one source
    // per cycle, datapi first). A null secondary price keeps any price
    // already on the pool, else null (unknown — legacy fallback downstream).
    tokenXPriceUsd:
      positivePriceOrNull(stats.basePriceUsd) ?? positivePriceOrNull(pool.tokenXPriceUsd),
    tokenYPriceUsd:
      positivePriceOrNull(stats.quotePriceUsd) ?? positivePriceOrNull(pool.tokenYPriceUsd),
  };
}

// ─── Fetcher (fail-through to the next source) ───────────────────────────────

/**
 * Fetch real stats for one pool from GeckoTerminal. NEVER throws and NEVER
 * crashes the scan cycle: 404/429/5xx, timeout, fetch failure, parse failure, or
 * a missing reserve all return null so the caller falls through to the heuristic
 * (the safety net for total API outage). Logs ONE warning per failing fetch.
 *
 * `baseFeeRate` is the pool's binStep-derived base-fee fraction (the caller
 * computes `0.0025 + binStep / 1e4`); `baseUrl` overrides the endpoint
 * (env `GECKO_TERMINAL_API_URL` already resolved by the caller, else default).
 */
export async function getGeckoPoolStats(
  poolAddress: string,
  options: {
    readonly baseFeeRate: number;
    readonly baseUrl?: string;
    readonly timeoutMs?: number;
    readonly fetchImpl?: FetchLike;
  },
): Promise<GeckoPoolStats | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const effectiveBase = resolveGeckoBaseUrl(options.baseUrl, process.env.GECKO_TERMINAL_API_URL);
  const url = `${effectiveBase}/networks/solana/pools/${poolAddress}`;
  // Key includes the endpoint: a different baseUrl (env override/tests)
  // must never be served stats fetched from another host (BR5 review).
  const cacheKey = `${effectiveBase}|${poolAddress}|${options.baseFeeRate}`;
  const cachedStats = readGeckoStatsCache(cacheKey);
  if (cachedStats !== null) return cachedStats;
  if (isGeckoMissCached(cacheKey)) return null;

  // Pace toward the 30 req/min keyless limit (see the pacing constants above).
  // JS is single-threaded: reserving the next slot is a synchronous
  // read-modify-write before any await, so concurrent callers each advance
  // nextGeckoRequestAt exactly once and can never observe the same free slot.
  const delayMs = claimGeckoRequestSlot(Date.now());
  if (delayMs > 0) {
    await sleep(delayMs);
  }

  return fetchGeckoStatsOnce({
    poolAddress,
    cacheKey,
    url,
    timeoutMs,
    fetchImpl,
    baseFeeRate: options.baseFeeRate,
  });
}

/** One paced fetch + parse + cache bookkeeping round (extracted to keep
 *  `getGeckoPoolStats` under the complexity cap). Fail-through null on any
 *  unusable outcome, recording the 60 s negative cache. */
async function fetchGeckoStatsOnce(input: {
  readonly poolAddress: string;
  readonly cacheKey: string;
  readonly url: string;
  readonly timeoutMs: number;
  readonly fetchImpl: FetchLike;
  readonly baseFeeRate: number;
}): Promise<GeckoPoolStats | null> {
  const { poolAddress, cacheKey, url, timeoutMs, fetchImpl, baseFeeRate } = input;
  const miss = (msg: string, data: Record<string, string | number>): null => {
    logger.warn(msg, data);
    rememberGeckoMiss(cacheKey);
    return null;
  };
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      return miss("GeckoTerminal unavailable — falling through to next stats source", {
        pool: poolAddress,
        status: res.status,
      });
    }
    const body: unknown = await res.json();
    const parsed = parseGeckoPoolStats(body, baseFeeRate);
    if (parsed === null) {
      return miss("GeckoTerminal returned an unparseable pool payload", { pool: poolAddress });
    }
    // A usable reserve is required to enrich TVL; without it the stats are too
    // partial to trust (volume alone mis-sizes TVL gates) — treat as unavailable.
    if (parsed.tvlUsd === null) {
      return miss("GeckoTerminal pool has no reserve — treating stats as unavailable", {
        pool: poolAddress,
      });
    }
    geckoMissCache.delete(cacheKey);
    // Sweep expired entries on write so pools that leave the scan set
    // cannot accumulate unboundedly (read-path eviction only covers keys
    // that are requested again).
    const writeNow = Date.now();
    pruneGeckoStatsCache(writeNow);
    geckoStatsCache.set(cacheKey, { stats: parsed, fetchedAt: writeNow });
    return parsed;
  } catch (err) {
    return miss("GeckoTerminal fetch failed — falling through to next stats source", {
      pool: poolAddress,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ─── Effect service wiring ───────────────────────────────────────────────────
// Thin live layer so program.ts consumes gecko through the GeckoTerminalService
// Context.Tag (symmetric with MeteoraDatapiLive) instead of a direct
// Effect.promise network call. The module functions, injectable FetchLike and
// the ≥2.1s pacing stay exactly as they are — pacing is an HTTP-client concern
// and correctly lives at this layer (the rate limit is process-wide by nature).

export const GeckoTerminalLive = Layer.succeed(GeckoTerminalService, {
  getPoolStats: (poolAddress, baseFeeRate) =>
    Effect.promise(() => getGeckoPoolStats(poolAddress, { baseFeeRate })),
});
