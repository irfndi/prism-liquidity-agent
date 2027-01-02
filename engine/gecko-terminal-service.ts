import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createLogger } from "./logger.js";
import { GeckoTerminalService, type GeckoPoolStats } from "./contracts/market-and-external.js";
import { ConfigService } from "./contracts/core.js";
import {
  positivePriceOrNull,
  type JsonValue,
  type PoolState,
  type StatsProvider,
} from "./types.js";
import { failOpenPromise } from "./promise-seam.js";
import { usdToMicroUsdField } from "./fixed-usd.js";

export type { GeckoPoolStats } from "./contracts/market-and-external.js";
import {
  resetGeckoPacerForTest,
  setGeckoRequestIntervalMsForTest,
  waitForGeckoRequestSlot,
} from "./gecko-pacer.js";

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
 * promise network call crossed by `failOpenPromise` lives in that layer, not in
 * program logic.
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
// 30 req/min. The process-wide pacer in `gecko-pacer.ts` is SHARED with the
// OHLCV client (`gecko-ohlcv-service.ts`) so both endpoints draw from the same
// 30 req/min host budget instead of bursting past it. The 429 → null
// fail-through remains the backstop for bursts pacing cannot absorb.

// BR5: response cache — this was the only HTTP client with none, so a
// datapi+DexScreener outage refetched every pool every cycle (and paid the
// pacing slot each time). Successes cache 5 min (stats are 24h-window
// aggregates; modeled fees abstain downstream anyway).
// AX-PERF: failures now negative-cache for 60 s per pool. During a total
// outage the old behavior paid a pacing slot PER POOL PER CYCLE forever (80
// pools ≈ 168 s of pure pacing serialized into every cycle); a 60 s miss TTL
// cuts that ~30x at 60 s cadence while still retrying every minute —
// fall-through semantics unchanged (null either way).
const GECKO_STATS_CACHE_TTL_MS = 300_000;
const GECKO_MULTI_POOLS_PER_REQUEST = 30;
const MAX_GECKO_CONDITIONAL_ENTRIES = 500;
const geckoStatsCache = new Map<
  string,
  { readonly stats: GeckoPoolStats; readonly fetchedAt: number }
>();
/** Per-cache-key write generations: a delayed response (e.g. 304 from an
 *  overlapping request) cannot replace stats installed after it started. */
const geckoStatsGeneration = new Map<string, number>();
const geckoMissCache = new Map<
  string,
  { readonly rememberedAtMs: number; readonly ttlMs: number }
>();
/** Persistent missing/forbidden pools stay negatively cached longer than a
 *  transient outage miss, without new config keys. */
const GECKO_MISS_TTL_MS = 60_000;
const GECKO_NOT_FOUND_MISS_TTL_MS = 5 * 60_000;
/** Conditional-refresh cache: response body + ETag per request URL. A stale
 *  200 body is retained so the next refresh can send If-None-Match and reuse
 *  the parsed stats on a 304 Not Modified (0 response bytes). */
const geckoConditionalCache = new Map<
  string,
  { readonly etag: string | null; readonly body: JsonValue }
>();

function isGeckoMissCached(cacheKey: string): boolean {
  const entry = geckoMissCache.get(cacheKey);
  if (entry === undefined) return false;
  if (Date.now() - entry.rememberedAtMs >= entry.ttlMs) {
    geckoMissCache.delete(cacheKey);
    return false;
  }
  return true;
}

function rememberGeckoMiss(cacheKey: string, status?: number): void {
  const now = Date.now();
  for (const [key, entry] of geckoMissCache) {
    if (now - entry.rememberedAtMs >= entry.ttlMs) geckoMissCache.delete(key);
  }
  const ttlMs = status === 404 || status === 410 ? GECKO_NOT_FOUND_MISS_TTL_MS : GECKO_MISS_TTL_MS;
  geckoMissCache.set(cacheKey, { rememberedAtMs: now, ttlMs });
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

function geckoStatsWriteVersion(cacheKey: string): number {
  return geckoStatsGeneration.get(cacheKey) ?? 0;
}

/** Commit stats only if no newer request wrote this cache key since the
 *  caller started. Returns false when the response was superseded. */
function commitGeckoStats(
  cacheKey: string,
  stats: GeckoPoolStats,
  expectedVersion: number,
): boolean {
  if (geckoStatsWriteVersion(cacheKey) !== expectedVersion) return false;
  geckoStatsGeneration.set(cacheKey, expectedVersion + 1);
  geckoMissCache.delete(cacheKey);
  const writeNow = Date.now();
  pruneGeckoStatsCache(writeNow);
  geckoStatsCache.set(cacheKey, { stats, fetchedAt: writeNow });
  return true;
}
/** TEST-ONLY: re-exported shared pacer knob (see gecko-pacer.ts). */
export { setGeckoRequestIntervalMsForTest };

/** TEST-ONLY: clear the stats, miss, conditional and conditional-ETag caches. */
export function clearGeckoCacheForTest(): void {
  geckoStatsCache.clear();
  geckoStatsGeneration.clear();
  geckoMissCache.clear();
  geckoConditionalCache.clear();
  resetGeckoPacerForTest();
}

/**
 * The `fetch` call surface the module needs. A bare call signature rather than
 * the runtime's full `typeof fetch`, so the global `fetch` and a plain injected
 * fake are both assignable without casts.
 */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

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

function rememberGeckoConditional(url: string, etag: string | null, body: JsonValue): void {
  geckoConditionalCache.delete(url);
  geckoConditionalCache.set(url, { etag, body });
  while (geckoConditionalCache.size > MAX_GECKO_CONDITIONAL_ENTRIES) {
    const oldest = geckoConditionalCache.keys().next().value;
    if (oldest === undefined) break;
    geckoConditionalCache.delete(oldest);
  }
}

interface ConditionalGeckoFetch {
  readonly init: RequestInit;
  readonly cachedBody: JsonValue | undefined;
}

/** Build an If-None-Match init only when a cached ETag exists. */
function conditionalFetchInit(url: string, timeoutMs: number): ConditionalGeckoFetch {
  const conditional = geckoConditionalCache.get(url);
  const init: RequestInit = { signal: AbortSignal.timeout(timeoutMs) };
  if (conditional?.etag) init.headers = { "If-None-Match": conditional.etag };
  return { init, cachedBody: conditional?.body };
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
  return parseGeckoAttributesStats(attrs, baseFeeRate);
}

function parseGeckoAttributesStats(
  attrs: RawGeckoAttributes,
  baseFeeRate: number,
): GeckoPoolStats | null {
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

interface RawGeckoMultiPool {
  readonly id: JsonValue;
  readonly attributes: JsonValue;
}

interface RawGeckoMultiResponse {
  readonly data: JsonValue;
}

const SOLANA_GECKO_ID_PREFIX = "solana_";
const DEFAULT_MULTI_BASE_FEE_RATE = 0.0025;

function readGeckoPoolIdAddress(id: JsonValue): string | null {
  if (Object.prototype.toString.call(id) !== "[object String]") return null;
  // SAFETY: the String tag check above establishes a runtime string.
  const text = id as string;
  if (!text.startsWith(SOLANA_GECKO_ID_PREFIX)) return null;
  const address = text.slice(SOLANA_GECKO_ID_PREFIX.length).trim();
  return address.length > 0 ? address : null;
}

function effectiveMultiBaseFeeRate(
  baseFeeRates: Readonly<Record<string, number>>,
  address: string,
): number {
  const rate = baseFeeRates[address];
  return rate !== undefined && Number.isFinite(rate) && rate >= 0
    ? rate
    : DEFAULT_MULTI_BASE_FEE_RATE;
}

function readGeckoAttributesRecord<T>(value: T): RawGeckoAttributes | null {
  if (!isNonNullObject(value)) return null;
  // SAFETY: the non-null object guard establishes the pool attributes record shape.
  return value as RawGeckoAttributes;
}

function parseGeckoMultiEntry<T>(
  entry: T,
  baseFeeRates: Readonly<Record<string, number>>,
): readonly [string, GeckoPoolStats] | null {
  if (!isNonNullObject(entry)) return null;
  // SAFETY: the non-null object guard establishes the multi-pool row record shape.
  const row = entry as RawGeckoMultiPool;
  const address = readGeckoPoolIdAddress(row.id);
  if (address === null) return null;
  const attrs = readGeckoAttributesRecord(row.attributes);
  if (attrs === null) return null;
  const stats = parseGeckoAttributesStats(attrs, effectiveMultiBaseFeeRate(baseFeeRates, address));
  if (stats === null || stats.tvlUsd === null) return null;
  return [address, stats];
}

/**
 * Parse a `GET /networks/solana/pools/multi/{a,b,...}` response into a map
 * keyed by the bare pool address (stripped from `solana_<pool>` IDs). Items
 * without usable 24h volume or a usable reserve are skipped, matching the
 * single-pool fetcher's fail-through rules.
 */
export function parseGeckoPoolsStats<T>(
  raw: T,
  baseFeeRates: Readonly<Record<string, number>> = {},
): ReadonlyMap<string, GeckoPoolStats> {
  const result = new Map<string, GeckoPoolStats>();
  if (!isNonNullObject(raw)) return result;
  // SAFETY: the non-null object guard establishes the multi-pool envelope record shape.
  const data = (raw as RawGeckoMultiResponse).data;
  if (!Array.isArray(data)) return result;
  for (const entry of data) {
    const parsed = parseGeckoMultiEntry(entry, baseFeeRates);
    if (parsed !== null) result.set(parsed[0], parsed[1]);
  }
  return result;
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
export function enrichPoolFromGecko(
  pool: PoolState,
  stats: GeckoPoolStats,
  provider: StatsProvider = "geckoterminal",
): PoolState {
  const statsTvlUsd = stats.tvlUsd;
  const aprAnnualizedPct =
    statsTvlUsd !== null && statsTvlUsd > 0 && stats.fees24hUsd > 0
      ? ((stats.fees24hUsd * 365) / statsTvlUsd) * 100
      : pool.apr;
  const tvlUsd = statsTvlUsd !== null && statsTvlUsd > 0 ? statsTvlUsd : pool.tvlUsd;
  return {
    ...pool,
    tvlUsd,
    tvlUsdMicro: usdToMicroUsdField(tvlUsd),
    volume24hUsd: stats.volume24hUsd,
    fees24hUsd: stats.fees24hUsd,
    apr: aprAnnualizedPct,
    hasFarm: null,
    farmAprPct: null,
    statsSource: "geckoterminal",
    // The tag is a trust class; the producer is what makes two observations
    // comparable. DexScreener delegates here with provider "dexscreener".
    statsProvider: provider,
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
    readonly baseUrl?: string | undefined;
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

  // Pace toward the shared 30 req/min keyless limit (gecko-pacer.ts).
  await waitForGeckoRequestSlot();

  return fetchGeckoStatsOnce({
    poolAddress,
    cacheKey,
    url,
    timeoutMs,
    fetchImpl,
    baseFeeRate: options.baseFeeRate,
  });
}

interface ParsedGeckoPoolBody {
  readonly stats: GeckoPoolStats | null;
  readonly reason: "unparseable" | "no-reserve" | null;
}

function parseUsableGeckoPoolBody(raw: JsonValue, baseFeeRate: number): ParsedGeckoPoolBody {
  const parsed = parseGeckoPoolStats(raw, baseFeeRate);
  if (parsed === null) return { stats: null, reason: "unparseable" };
  if (parsed.tvlUsd === null) return { stats: null, reason: "no-reserve" };
  return { stats: parsed, reason: null };
}

function commitOrLatestGeckoStats(
  cacheKey: string,
  stats: GeckoPoolStats,
  writeVersion: number,
): GeckoPoolStats {
  if (commitGeckoStats(cacheKey, stats, writeVersion)) return stats;
  return readGeckoStatsCache(cacheKey) ?? stats;
}

function geckoStatsFrom304(
  cacheKey: string,
  cachedBody: JsonValue | undefined,
  baseFeeRate: number,
  writeVersion: number,
): GeckoPoolStats | null {
  if (cachedBody === undefined) return null;
  const parsed = parseUsableGeckoPoolBody(cachedBody, baseFeeRate).stats;
  if (parsed === null) return null;
  return commitOrLatestGeckoStats(cacheKey, parsed, writeVersion);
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
  const writeVersion = geckoStatsWriteVersion(cacheKey);
  const miss = (msg: string, data: Record<string, string | number>, status?: number): null => {
    logger.warn(msg, data);
    rememberGeckoMiss(cacheKey, status);
    return null;
  };
  try {
    const { init, cachedBody } = conditionalFetchInit(url, timeoutMs);
    const res = await fetchImpl(url, init);
    const from304 =
      res.status === 304
        ? geckoStatsFrom304(cacheKey, cachedBody, baseFeeRate, writeVersion)
        : null;
    if (from304 !== null) return from304;
    if (!res.ok) {
      return miss(
        "GeckoTerminal unavailable — falling through to next stats source",
        {
          pool: poolAddress,
          status: res.status,
        },
        res.status,
      );
    }
    // SAFETY: the surrounding runtime boundary establishes the asserted JSON payload contract.
    const body = (await res.json()) as JsonValue;
    const parsed = parseUsableGeckoPoolBody(body, baseFeeRate);
    if (parsed.stats === null) {
      return miss("GeckoTerminal returned an unusable pool payload", {
        pool: poolAddress,
        reason: parsed.reason ?? "unknown",
      });
    }
    if (!commitGeckoStats(cacheKey, parsed.stats, writeVersion)) {
      return readGeckoStatsCache(cacheKey) ?? parsed.stats;
    }
    rememberGeckoConditional(url, res.headers.get("etag"), body);
    return parsed.stats;
  } catch (err) {
    return miss("GeckoTerminal fetch failed — falling through to next stats source", {
      pool: poolAddress,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ─── Multi-pool batch fetch ──────────────────────────────────────────────────

interface GeckoPoolsStatsOptions {
  readonly baseFeeRates?: Readonly<Record<string, number>>;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number;
  readonly fetchImpl?: FetchLike;
}

function isGeckoPoolsStatsOptions(
  value: Readonly<Record<string, number>> | GeckoPoolsStatsOptions,
): value is GeckoPoolsStatsOptions {
  return (
    "baseFeeRates" in value || "baseUrl" in value || "timeoutMs" in value || "fetchImpl" in value
  );
}

function normalizeGeckoBatchOptions(
  ratesOrOptions: Readonly<Record<string, number>> | GeckoPoolsStatsOptions | undefined,
  maybeOptions: GeckoPoolsStatsOptions,
): GeckoPoolsStatsOptions {
  if (ratesOrOptions === undefined) return maybeOptions;
  if (isGeckoPoolsStatsOptions(ratesOrOptions)) {
    return { ...ratesOrOptions, ...maybeOptions };
  }
  return { ...maybeOptions, baseFeeRates: ratesOrOptions };
}

function parseGeckoBatchBody(
  body: JsonValue,
  rates: Readonly<Record<string, number>>,
  requested: ReadonlySet<string>,
): Map<string, GeckoPoolStats> {
  const parsed = parseGeckoPoolsStats(body, rates);
  const filtered = new Map<string, GeckoPoolStats>();
  for (const [address, stats] of parsed) {
    if (requested.has(address)) filtered.set(address, stats);
  }
  return filtered;
}

interface GeckoMultiChunkInput {
  readonly effectiveBase: string;
  readonly timeoutMs: number;
  readonly fetchImpl: FetchLike;
  readonly rates: Readonly<Record<string, number>>;
}

function geckoStatsCacheKey(effectiveBase: string, address: string, baseFeeRate: number): string {
  return `${effectiveBase}|${address}|${baseFeeRate}`;
}

function commitGeckoBatchStats(
  effectiveBase: string,
  rates: Readonly<Record<string, number>>,
  parsed: ReadonlyMap<string, GeckoPoolStats>,
  expectedVersions: ReadonlyMap<string, number>,
): boolean {
  let allCommitted = true;
  for (const [address, stats] of parsed) {
    const cacheKey = geckoStatsCacheKey(
      effectiveBase,
      address,
      effectiveMultiBaseFeeRate(rates, address),
    );
    if (!commitGeckoStats(cacheKey, stats, expectedVersions.get(address) ?? 0)) {
      allCommitted = false;
    }
  }
  return allCommitted;
}

interface PreparedGeckoChunk {
  readonly requested: ReadonlySet<string>;
  readonly path: string;
  readonly expectedVersions: ReadonlyMap<string, number>;
}

function prepareGeckoChunk(
  chunk: ReadonlyArray<string>,
  effectiveBase: string,
  rates: Readonly<Record<string, number>>,
): PreparedGeckoChunk | null {
  const encodedAddresses: string[] = [];
  const requested = new Set<string>();
  for (const address of chunk) {
    if (address.length === 0) continue;
    try {
      const encoded = encodeURIComponent(address);
      if (encoded.length === 0) continue;
      encodedAddresses.push(encoded);
      requested.add(address);
    } catch {
      // Skip malformed addresses (e.g. lone surrogates) without discarding
      // the valid addresses in this chunk or earlier chunks.
    }
  }
  if (requested.size === 0) return null;
  const expectedVersions = new Map<string, number>();
  for (const address of requested) {
    const cacheKey = geckoStatsCacheKey(
      effectiveBase,
      address,
      effectiveMultiBaseFeeRate(rates, address),
    );
    expectedVersions.set(address, geckoStatsWriteVersion(cacheKey));
  }
  return { requested, path: encodedAddresses.join(","), expectedVersions };
}

function buildGeckoMultiFrom304(
  cachedBody: JsonValue | undefined,
  prepared: PreparedGeckoChunk,
  input: GeckoMultiChunkInput,
): Map<string, GeckoPoolStats> {
  if (cachedBody === undefined) return new Map();
  const cachedMap = parseGeckoBatchBody(cachedBody, input.rates, prepared.requested);
  commitGeckoBatchStats(input.effectiveBase, input.rates, cachedMap, prepared.expectedVersions);
  return cachedMap;
}

async function fetchGeckoPoolsChunk(
  chunk: ReadonlyArray<string>,
  input: GeckoMultiChunkInput,
): Promise<Map<string, GeckoPoolStats>> {
  const { effectiveBase, timeoutMs, fetchImpl, rates } = input;
  const prepared = prepareGeckoChunk(chunk, effectiveBase, rates);
  if (prepared === null) return new Map();
  const url = `${effectiveBase}/networks/solana/pools/multi/${prepared.path}`;
  await waitForGeckoRequestSlot();
  try {
    const { init, cachedBody } = conditionalFetchInit(url, timeoutMs);
    const res = await fetchImpl(url, init);
    if (res.status === 304) return buildGeckoMultiFrom304(cachedBody, prepared, input);
    if (!res.ok) {
      logger.warn("GeckoTerminal multi-pool unavailable — falling through to next stats source", {
        pools: chunk.length,
        status: res.status,
      });
      return new Map();
    }
    // SAFETY: the surrounding runtime boundary establishes the asserted JSON payload contract.
    const body = (await res.json()) as JsonValue;
    const parsed = parseGeckoBatchBody(body, rates, prepared.requested);
    if (commitGeckoBatchStats(effectiveBase, rates, parsed, prepared.expectedVersions)) {
      rememberGeckoConditional(url, res.headers.get("etag"), body);
    }
    return parsed;
  } catch (err) {
    logger.warn("GeckoTerminal multi-pool fetch failed — falling through to next stats source", {
      pools: chunk.length,
      error: err instanceof Error ? err.message : String(err),
    });
    return new Map();
  }
}

/**
 * Fetch real stats for several pools in batched `/networks/solana/pools/multi/`
 * requests (≤30 addresses per request). Never throws: any failure degrades to
 * the cached/partial map so callers can fall through or fetch single pools.
 */
export async function getGeckoPoolsStats(
  addresses: readonly string[],
  ratesOrOptions?: Readonly<Record<string, number>> | GeckoPoolsStatsOptions,
  maybeOptions: GeckoPoolsStatsOptions = {},
): Promise<ReadonlyMap<string, GeckoPoolStats>> {
  const options = normalizeGeckoBatchOptions(ratesOrOptions, maybeOptions);
  const rates = options.baseFeeRates ?? {};
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const effectiveBase = resolveGeckoBaseUrl(options.baseUrl, process.env.GECKO_TERMINAL_API_URL);
  const unique = [...new Set(addresses)];
  const result = new Map<string, GeckoPoolStats>();
  for (let start = 0; start < unique.length; start += GECKO_MULTI_POOLS_PER_REQUEST) {
    const chunk = unique.slice(start, start + GECKO_MULTI_POOLS_PER_REQUEST);
    const parsed = await fetchGeckoPoolsChunk(chunk, {
      effectiveBase,
      timeoutMs,
      fetchImpl,
      rates,
    });
    for (const [address, stats] of parsed) result.set(address, stats);
  }
  return result;
}

// ─── Effect service wiring ───────────────────────────────────────────────────
// Thin live layer so program.ts consumes gecko through the GeckoTerminalService
// Context.Tag (symmetric with MeteoraDatapiLive) instead of a direct promise
// call in program logic. The module functions, injectable FetchLike and
// the shared pacing stay exactly as they are — pacing is an HTTP-client concern
// and correctly lives at this layer (the rate limit is process-wide by nature).

export const GeckoTerminalLive = Layer.effect(
  GeckoTerminalService,
  Effect.gen(function* () {
    // Config-first (see DexScreenerLive): layered config.dexscreenerApiUrl
    // counterpart for GeckoTerminal; module functions retain the
    // process.env fallback for standalone callers.
    const config = yield* ConfigService;
    const baseUrl = config.geckoTerminalApiUrl;
    return {
      getPoolStats: (poolAddress: string, baseFeeRate: number) =>
        failOpenPromise(
          "geckoterminal.pool-stats",
          () => getGeckoPoolStats(poolAddress, { baseFeeRate, baseUrl }),
          () => null,
        ),
      getPoolsStats: (
        addresses: readonly string[],
        baseFeeRates?: Readonly<Record<string, number>>,
      ) =>
        failOpenPromise(
          "geckoterminal.pools-stats",
          () => getGeckoPoolsStats(addresses, { baseFeeRates: baseFeeRates ?? {}, baseUrl }),
          () => new Map(),
        ),
    };
  }),
);
