import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createLogger } from "./logger.js";
import { DexScreenerService, type DexscreenerPoolStats } from "./contracts/market-and-external.js";
import { ConfigService } from "./contracts/core.js";
import type { JsonValue, PoolState } from "./types.js";
import { enrichPoolFromGecko, type GeckoPoolStats } from "./gecko-terminal-service.js";
import { failOpenPromise } from "./promise-seam.js";

export type { DexscreenerPoolStats } from "./contracts/market-and-external.js";
import { BoundedTtlCache, PublicProviderBreaker, RequestPacer } from "./public-data-client.js";
import { NegativeTtlCache } from "./rpc-scale-resilience.js";

/**
 * DexScreener primary secondary pool-stats source. Sits ahead of GeckoTerminal
 * as the first resilience tier for the Meteora Data API: when the Data API is
 * unreachable, DexScreener's keyless public API (300 req/min, far higher than
 * GeckoTerminal's 30/min) supplies REAL 24h volume and reserve TVL so
 * volume-authenticity, TVL gates and volume measurements stay computed from
 * measured data instead of `tvlUsd × modeled turnover`.
 *
 * LIVE-VERIFIED contract (tested the XST/SOL Meteora DLMM pool):
 *   - `pairs[0].volume.h24`  → real 24h volume as a NUMBER.
 *   - `pairs[0].liquidity.usd` → real reserve TVL as a NUMBER.
 *   - `pairs[0].priceUsd`    → USD price as a numeric STRING.
 *   - NO fees field of any kind. DexScreener never exposes pool fees, so fees
 *     are ALWAYS derived as `realVolume24h × baseFeeRate` (the caller passes the
 *     pool's binStep-derived base-fee rate `0.0025 + binStep/1e4`, the same model
 *     the adapter and gecko path use) — applied to REAL volume, honestly tagged.
 *   - Unknown pool → HTTP 200 with `{"pairs": null, "pair": null}` (NOT a 404).
 *     The parser MUST treat a null/empty `pairs` array as "not found".
 *   - `pairs` is an ARRAY (the single-pair endpoint nests one element; the
 *     multi-pair token endpoint nests many). We take the first element.
 *
 * Trust posture (identical to GeckoTerminal): measured volume/TVL, MODELED fees,
 * NO Data-API-exclusive safety signals (blacklist/freeze/verification/farm).
 * Because the resolver enriches both sources through the same
 * `enrichPoolFromGecko` path and tags them `statsSource: "geckoterminal"`, the
 * trust model is unchanged — DexScreener data is a measured volume/TVL overlay
 * with a modeled fee rate, exactly the gecko level. It is never a fee-measured
 * source and never sources safety data.
 */

const logger = createLogger("dexscreener");

const DEFAULT_BASE_URL = "https://api.dexscreener.com/latest/dex";
const REQUEST_TIMEOUT_MS = 10_000;

// ─── Request pacing (300 req/min keyless endpoint) ───────────────────────────
// 250ms keeps the shared pool/token lookup budget at ~240 req/min, leaving
// headroom for retries instead of deliberately running into the 429 ceiling.
const DEFAULT_REQUEST_INTERVAL_MS = 250;
const DEFAULT_TOKEN_API_URL = "https://api.dexscreener.com/tokens/v1/solana";
const MINTS_PER_REQUEST = 30;
const PAIRS_PER_REQUEST = 30;
const DEFAULT_MULTI_BASE_FEE_RATE = 0.0025;
const requestPacer = new RequestPacer(DEFAULT_REQUEST_INTERVAL_MS);
const providerBreaker = new PublicProviderBreaker(3, 60_000);
const POOL_STATS_CACHE_TTL_MS = 30_000;
const POOL_MISS_CACHE_TTL_MS = 5_000;
const MAX_POOL_STATS_CACHE_ENTRIES = 500;
const poolStatsCache = new BoundedTtlCache<DexscreenerPoolStats>(MAX_POOL_STATS_CACHE_ENTRIES);
interface DexPoolRequestOutcome {
  readonly data: DexscreenerPoolStats | null;
  readonly cacheable: boolean;
}

const poolRequestCache = new BoundedTtlCache<DexPoolRequestOutcome>(MAX_POOL_STATS_CACHE_ENTRIES);
const poolNegativeCache = new NegativeTtlCache(512);
/** Conditional-refresh cache: response body + ETag per request URL so a stale
 *  normalized cache entry revalidates with If-None-Match and reuses the body
 *  on a 304 Not Modified (0 response bytes). */
const conditionalCache = new Map<
  string,
  { readonly etag: string | null; readonly body: JsonValue }
>();

function rememberConditional(url: string, etag: string | null, body: JsonValue): void {
  conditionalCache.delete(url);
  conditionalCache.set(url, { etag, body });
  while (conditionalCache.size > MAX_POOL_STATS_CACHE_ENTRIES) {
    const oldest = conditionalCache.keys().next().value;
    if (oldest === undefined) break;
    conditionalCache.delete(oldest);
  }
}

function buildConditionalInit(
  conditional: { readonly etag: string | null } | undefined,
  timeoutMs: number,
): RequestInit {
  const init: RequestInit = { signal: AbortSignal.timeout(timeoutMs) };
  if (conditional?.etag) init.headers = { "If-None-Match": conditional.etag };
  return init;
}

export function clearDexscreenerCacheForTest(): void {
  poolStatsCache.clear();
  poolRequestCache.clear();
  poolNegativeCache.clear();
  conditionalCache.clear();
  providerBreaker.reset();
  requestPacer.reset();
}

export function setDexscreenerRequestIntervalMsForTest(ms: number): void {
  requestPacer.intervalMs = ms;
  requestPacer.reset();
}

/** The `fetch` call surface the module needs (bare signature, mirroring the
 *  gecko service so the global fetch and an injected fake are both assignable). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface RawVolume {
  readonly h24: unknown;
}

interface RawLiquidity {
  readonly usd: unknown;
}

interface RawDexscreenerToken {
  readonly address: unknown;
}

interface RawTxnsWindow {
  readonly buys?: unknown;
  readonly sells?: unknown;
}

interface RawTxns {
  readonly h24?: unknown;
}

interface RawPriceChange {
  readonly m5?: unknown;
  readonly h1?: unknown;
}

interface RawDexscreenerPair {
  readonly pairAddress?: unknown;
  readonly volume: unknown;
  readonly liquidity: unknown;
  readonly priceUsd: unknown;
  readonly priceNative: unknown;
  readonly baseToken: unknown;
  readonly quoteToken: unknown;
  readonly txns?: unknown;
  readonly priceChange?: unknown;
}

interface RawDexscreenerResponse {
  readonly pairs: unknown;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

/** Parse a numeric STRING or number into a finite number, else null. */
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

/** Read the first pair object, or null when the payload has no usable pair. */
function readDexPair<T>(raw: T): RawDexscreenerPair | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const pairs = (raw as RawDexscreenerResponse).pairs;
  // DexScreener returns `{"pairs": null}` (HTTP 200) for an unknown pair.
  if (!Array.isArray(pairs) || pairs.length === 0) return null;
  const pair = pairs[0];
  if (!isNonNullObject(pair)) return null;
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return pair as RawDexscreenerPair;
}

/** Read 24h volume; null when missing or non-positive (unusable downstream). */
function readDexVolumeUsd(pair: RawDexscreenerPair): number | null {
  const volume = isNonNullObject(pair.volume)
    ? // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      readFiniteNumber((pair.volume as RawVolume).h24)
    : null;
  if (volume === null || volume <= 0) return null;
  return volume;
}

/** Read liquidity as TVL; missing or non-positive values degrade to null. */
function readDexLiquidityUsd(pair: RawDexscreenerPair): number | null {
  const liquidity = isNonNullObject(pair.liquidity)
    ? // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      readFiniteNumber((pair.liquidity as RawLiquidity).usd)
    : null;
  if (liquidity !== null && liquidity <= 0) return null;
  return liquidity;
}

/** Non-negative finite integer or null (counts must never be negative/fractional). */
function readNonNegativeInteger<T>(value: T): number | null {
  const parsed = readFiniteNumber(value);
  return parsed !== null && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

interface DexTxns24h {
  readonly buys: number | null;
  readonly sells: number | null;
}

/** Read `pair.txns.h24.{buys,sells}`; absent/invalid fields stay unknown. */
function readDexTxns24h(pair: RawDexscreenerPair): DexTxns24h {
  if (!isNonNullObject(pair.txns)) return { buys: null, sells: null };
  // SAFETY: the non-null object guard above establishes the txns envelope shape.
  const h24 = (pair.txns as RawTxns).h24;
  if (!isNonNullObject(h24)) return { buys: null, sells: null };
  // SAFETY: the non-null object guard above establishes the h24 window shape.
  const window = h24 as RawTxnsWindow;
  return {
    buys: readNonNegativeInteger(window.buys),
    sells: readNonNegativeInteger(window.sells),
  };
}

interface DexPriceChange {
  readonly m5: number | null;
  readonly h1: number | null;
}

/** Read `pair.priceChange.{m5,h1}` in PERCENT points; absent/invalid stay unknown. */
function readDexPriceChange(pair: RawDexscreenerPair): DexPriceChange {
  if (!isNonNullObject(pair.priceChange)) return { m5: null, h1: null };
  // SAFETY: the non-null object guard above establishes the priceChange shape.
  const change = pair.priceChange as RawPriceChange;
  return {
    m5: readFiniteNumber(change.m5),
    h1: readFiniteNumber(change.h1),
  };
}

/**
 * Resolve an optional base-URL override (env, then default) to a clean
 * endpoint. An explicitly empty override (configured or env) falls back to
 * `defaultUrl` instead of producing a malformed relative request URL.
 */
function resolveDexBaseUrl(
  configured: string | undefined,
  envUrl: string | undefined,
  defaultUrl: string = DEFAULT_BASE_URL,
): string {
  const base = (configured ?? envUrl ?? defaultUrl).trim().replace(/\/+$/, "");
  return base.length > 0 ? base : defaultUrl;
}

/**
 * Parse one `GET .../pairs/solana/{address}` response. Returns null when the
 * payload has no usable pair object or 24h volume cannot be read (the one field
 * every downstream gate needs). `tvlUsd` is null (not a failure) when liquidity
 * is missing — the caller decides whether to treat that as unavailable.
 *
 * `baseFeeRate` is the pool's binStep-derived base-fee fraction used to price
 * real volume into fees (DexScreener has no fees field — always applied).
 */
export function parseDexscreenerPoolStats<T>(
  raw: T,
  baseFeeRate: number,
): DexscreenerPoolStats | null {
  const pair = readDexPair(raw);
  if (pair === null) return null;
  return parseDexscreenerPairStats(pair, baseFeeRate);
}

function parseDexscreenerPairStats(
  pair: RawDexscreenerPair,
  baseFeeRate: number,
): DexscreenerPoolStats | null {
  const volume = readDexVolumeUsd(pair);
  if (volume === null) return null;
  const basePriceUsd = readPositiveNumber(pair.priceUsd);
  const priceNative = readPositiveNumber(pair.priceNative);
  // No explicit quote USD field: quote = base USD / base-in-quote (priceNative),
  // the same derivation parseDexscreenerTokenPrices uses per mint (#325).
  const quotePriceUsd =
    basePriceUsd !== null && priceNative !== null ? basePriceUsd / priceNative : null;
  const txns24h = readDexTxns24h(pair);
  const priceChange = readDexPriceChange(pair);
  return {
    tvlUsd: readDexLiquidityUsd(pair),
    volume24hUsd: volume,
    fees24hUsd: volume * baseFeeRate,
    basePriceUsd,
    quotePriceUsd: quotePriceUsd !== null && Number.isFinite(quotePriceUsd) ? quotePriceUsd : null,
    txns24hBuys: txns24h.buys,
    txns24hSells: txns24h.sells,
    priceChange5mPct: priceChange.m5,
    priceChange1hPct: priceChange.h1,
  };
}

function readPairAddress(pair: RawDexscreenerPair): string | null {
  const address = pair.pairAddress;
  if (Object.prototype.toString.call(address) !== "[object String]") return null;
  // SAFETY: the String tag check above establishes a runtime string.
  const trimmed = (address as string).trim();
  return trimmed.length > 0 ? trimmed : null;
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

function parseDexMultiPair<T>(
  value: T,
  baseFeeRates: Readonly<Record<string, number>>,
): readonly [string, DexscreenerPoolStats] | null {
  if (!isNonNullObject(value)) return null;
  // SAFETY: the non-null object guard establishes the pair record shape.
  const pair = value as RawDexscreenerPair;
  const address = readPairAddress(pair);
  if (address === null) return null;
  const stats = parseDexscreenerPairStats(pair, effectiveMultiBaseFeeRate(baseFeeRates, address));
  if (stats === null || stats.tvlUsd === null) return null;
  return [address, stats];
}

/**
 * Parse a multi-pair response (`GET /pairs/solana/{a,b,...}`) into a map keyed
 * by `pairAddress` — response order is NOT request order. Pairs without usable
 * 24h volume, a usable liquidity figure, or a pairAddress are skipped.
 */
export function parseDexscreenerPoolsStats<T>(
  raw: T,
  baseFeeRates: Readonly<Record<string, number>> = {},
): ReadonlyMap<string, DexscreenerPoolStats> {
  const result = new Map<string, DexscreenerPoolStats>();
  if (!isNonNullObject(raw)) return result;
  // SAFETY: the non-null object guard establishes the pairs envelope shape.
  const pairs = (raw as RawDexscreenerResponse).pairs;
  if (!Array.isArray(pairs)) return result;
  for (const value of pairs) {
    const parsed = parseDexMultiPair(value, baseFeeRates);
    if (parsed !== null) result.set(parsed[0], parsed[1]);
  }
  return result;
}

function readTokenAddress<T>(value: T): string | null {
  if (!isNonNullObject(value)) return null;
  // SAFETY: isNonNullObject establishes the record shape at this external-data boundary.
  const address = (value as RawDexscreenerToken).address;
  if (Object.prototype.toString.call(address) !== "[object String]") return null;
  // SAFETY: The preceding runtime branch establishes the asserted primitive type.
  const text = address as string;
  return text.length > 0 ? text : null;
}

function readPositiveNumber<T>(value: T): number | null {
  const number = readFiniteNumber(value);
  return number !== null && number > 0 ? number : null;
}

/** Parse the batch token-pairs response, choosing each mint's deepest pair. */
export function parseDexscreenerTokenPrices<T>(
  raw: T,
  requestedMints: ReadonlyArray<string>,
): ReadonlyMap<string, number> {
  const result = new Map<string, number>();
  if (!Array.isArray(raw)) return result;
  const requested = new Set(requestedMints);
  const bestLiquidity = new Map<string, number>();
  const consider = (mint: string | null, price: number | null, liquidityUsd: number): void => {
    if (mint === null || !requested.has(mint) || price === null || price <= 0) return;
    const previous = bestLiquidity.get(mint);
    if (previous !== undefined && previous >= liquidityUsd) return;
    bestLiquidity.set(mint, liquidityUsd);
    result.set(mint, price);
  };
  for (const value of raw) {
    if (!isNonNullObject(value)) continue;
    // SAFETY: isNonNullObject establishes the record shape at this external-data boundary.
    const pair = value as RawDexscreenerPair;
    const liquidityUsd = readDexLiquidityUsd(pair) ?? 0;
    const priceUsd = readPositiveNumber(pair.priceUsd);
    const priceNative = readPositiveNumber(pair.priceNative);
    consider(readTokenAddress(pair.baseToken), priceUsd, liquidityUsd);
    if (priceUsd !== null && priceNative !== null) {
      consider(readTokenAddress(pair.quoteToken), priceUsd / priceNative, liquidityUsd);
    }
  }
  return result;
}

async function fetchDexscreenerTokenChunk(
  chunk: ReadonlyArray<string>,
  options: {
    readonly baseUrl: string;
    readonly timeoutMs: number;
    readonly fetchImpl: FetchLike;
  },
): Promise<ReadonlyMap<string, number>> {
  const encodedMints: string[] = [];
  const requestedMints: string[] = [];
  for (const mint of chunk) {
    if (mint.length === 0) continue;
    try {
      const encoded = encodeURIComponent(mint);
      encodedMints.push(encoded);
      requestedMints.push(mint);
    } catch {
      // Skip malformed addresses independently; preserve the rest of the chunk.
    }
  }
  if (requestedMints.length === 0) return new Map();
  if (!providerBreaker.canTry()) return new Map();
  const path = encodedMints.join(",");
  try {
    await requestPacer.wait();
    const response = await options.fetchImpl(`${options.baseUrl}/${path}`, {
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!response.ok) {
      providerBreaker.recordFailure();
      logger.warn("DexScreener token prices unavailable", { status: response.status });
      return new Map();
    }
    const body: unknown = await response.json();
    providerBreaker.recordSuccess();
    return parseDexscreenerTokenPrices(body, requestedMints);
  } catch (error) {
    providerBreaker.recordFailure();
    logger.warn("DexScreener token price fetch failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return new Map();
  }
}

/**
 * Fetch up to 30 mints per request from DexScreener's keyless token-pairs API.
 * No local TTL cache: the adapter's price cache already dedupes to missing
 * mints before calling, so a second cache layer would only risk staleness.
 */
export async function getDexscreenerTokenPrices(
  mints: ReadonlyArray<string>,
  options: {
    readonly baseUrl?: string | undefined;
    readonly timeoutMs?: number;
    readonly fetchImpl?: FetchLike;
  } = {},
): Promise<ReadonlyMap<string, number>> {
  const uniqueMints = [...new Set(mints)];
  const result = new Map<string, number>();
  if (uniqueMints.length === 0) return result;
  const request = {
    // Same empty-env fallback as the pool-stats path: an explicitly empty
    // DEXSCREENER_TOKEN_API_URL resolves to the default endpoint, not "".
    baseUrl: resolveDexBaseUrl(
      options.baseUrl,
      process.env.DEXSCREENER_TOKEN_API_URL,
      DEFAULT_TOKEN_API_URL,
    ),
    timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
    fetchImpl: options.fetchImpl ?? fetch,
  };
  for (let start = 0; start < uniqueMints.length; start += MINTS_PER_REQUEST) {
    const chunk = uniqueMints.slice(start, start + MINTS_PER_REQUEST);
    const parsed = await fetchDexscreenerTokenChunk(chunk, request);
    for (const [mint, price] of parsed) result.set(mint, price);
  }
  return result;
}

// ─── Pool enrichment (source-aware) ──────────────────────────────────────────
// DexScreener data is enriched through the SAME `enrichPoolFromGecko` path as
// GeckoTerminal (identical trust posture: measured volume/TVL, modeled fees, no
// safety signals) and tagged `statsSource: "geckoterminal"` so the trust model
// and every gate are unchanged. The two providers do NOT measure TVL the same
// way (DexScreener `liquidity.usd` vs GeckoTerminal `reserve_in_usd`), so the
// producer is stamped beside the tag: a cycle that fails through from one
// provider to the other must not read as a real TVL move (see
// `hasCompatibleMeasuredStatsSource`).

/**
 * Enrich a pool with DexScreener stats: the shared measured-secondary trust
 * posture (real volume/TVL, modeled fees, no safety signals) tagged
 * `statsSource: "geckoterminal"` but with the producer recorded as
 * `dexscreener`, so TVL velocity never compares across a provider switch.
 */
export function enrichPoolFromDexscreener(pool: PoolState, stats: GeckoPoolStats): PoolState {
  return enrichPoolFromGecko(pool, stats, "dexscreener");
}

// ─── Fetcher (fail-through to the next source) ───────────────────────────────

function cachePoolStats(
  poolAddress: string,
  baseFeeRate: number,
  baseUrl: string,
  stats: DexscreenerPoolStats,
): void {
  poolStatsCache.set(`${poolAddress}|${baseFeeRate}|${baseUrl}`, stats, POOL_STATS_CACHE_TTL_MS);
}

/**
 * Fetch real stats for one pool from DexScreener. NEVER throws and NEVER crashes
 * the scan cycle: an empty `pairs` array, 429/5xx, timeout, fetch failure, parse
 * failure, or missing liquidity all return null so the caller falls through.
 * Logs ONE warning per failing fetch.
 *
 * `baseFeeRate` is the pool's binStep-derived base-fee fraction (the caller
 * computes `0.0025 + binStep / 1e4`); `baseUrl` overrides the endpoint.
 */
function parseUsableDexPoolBody(
  body: JsonValue,
  poolAddress: string,
  baseFeeRate: number,
): DexscreenerPoolStats | null {
  const parsed = parseDexscreenerPoolStats(body, baseFeeRate);
  if (parsed === null) {
    logger.warn("DexScreener returned an unparseable or unknown pool payload", {
      pool: poolAddress,
    });
    return null;
  }
  // A usable liquidity figure is required to enrich TVL; without it the stats
  // are too partial to trust (volume alone mis-sizes TVL gates).
  if (parsed.tvlUsd === null) {
    logger.warn("DexScreener pool has no liquidity — treating stats as unavailable", {
      pool: poolAddress,
    });
    return null;
  }
  return parsed;
}

function cachedDexPoolFor304(
  conditional: { readonly body: JsonValue } | undefined,
  poolAddress: string,
  baseFeeRate: number,
): DexscreenerPoolStats | null {
  if (conditional === undefined) return null;
  const parsed = parseUsableDexPoolBody(conditional.body, poolAddress, baseFeeRate);
  return parsed;
}

async function fetchDexscreenerPoolStatsUncached(
  poolAddress: string,
  options: {
    readonly baseFeeRate: number;
    readonly baseUrl?: string | undefined;
    readonly timeoutMs?: number;
    readonly fetchImpl?: FetchLike;
  },
): Promise<DexPoolRequestOutcome> {
  // A breaker denial is not a provider result: report it uncacheable so the
  // request cache never freezes it as a (negative) pool result.
  if (!providerBreaker.canTry()) return { data: null, cacheable: false };
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const effectiveBase = resolveDexBaseUrl(options.baseUrl, process.env.DEXSCREENER_API_URL);
  const url = `${effectiveBase}/pairs/solana/${poolAddress}`;
  const negativeKey = `${poolAddress}|${options.baseFeeRate}|${effectiveBase}`;

  try {
    await requestPacer.wait();
    const conditional = conditionalCache.get(url);
    const init = buildConditionalInit(conditional, timeoutMs);
    const res = await fetchImpl(url, init);
    if (res.status === 304) {
      const cached = cachedDexPoolFor304(conditional, poolAddress, options.baseFeeRate);
      if (cached !== null) {
        providerBreaker.recordSuccess();
        cachePoolStats(poolAddress, options.baseFeeRate, effectiveBase, cached);
        return { data: cached, cacheable: true };
      }
    }
    if (!res.ok) {
      providerBreaker.recordFailure();
      poolNegativeCache.remember(negativeKey, res.status);
      logger.warn("DexScreener unavailable — falling through to next stats source", {
        pool: poolAddress,
        status: res.status,
      });
      return { data: null, cacheable: true };
    }
    // SAFETY: the surrounding runtime boundary establishes the asserted JSON payload contract.
    const body = (await res.json()) as JsonValue;
    const parsed = parseUsableDexPoolBody(body, poolAddress, options.baseFeeRate);
    providerBreaker.recordSuccess();
    if (parsed === null) return { data: null, cacheable: true };
    rememberConditional(url, res.headers.get("etag"), body);
    cachePoolStats(poolAddress, options.baseFeeRate, effectiveBase, parsed);
    return { data: parsed, cacheable: true };
  } catch (err) {
    providerBreaker.recordFailure();
    logger.warn("DexScreener fetch failed — falling through to next stats source", {
      pool: poolAddress,
      error: err instanceof Error ? err.message : String(err),
    });
    return { data: null, cacheable: true };
  }
}

export async function getDexscreenerPoolStats(
  poolAddress: string,
  options: {
    readonly baseFeeRate: number;
    readonly baseUrl?: string | undefined;
    readonly timeoutMs?: number;
    readonly fetchImpl?: FetchLike;
  },
): Promise<DexscreenerPoolStats | null> {
  const effectiveBase = resolveDexBaseUrl(options.baseUrl, process.env.DEXSCREENER_API_URL);
  const cacheKey = `${poolAddress}|${options.baseFeeRate}|${effectiveBase}`;
  const cached = poolStatsCache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (poolNegativeCache.isBlocked(cacheKey)) return null;
  const requestKey = `${cacheKey}|${options.timeoutMs ?? REQUEST_TIMEOUT_MS}`;
  const outcome = await poolRequestCache.getOrFetch(
    requestKey,
    POOL_MISS_CACHE_TTL_MS,
    () => fetchDexscreenerPoolStatsUncached(poolAddress, options),
    Date.now(),
    (value) => value.cacheable,
  );
  return outcome.data;
}

// ─── Multi-pair batch fetch ──────────────────────────────────────────────────

interface DexscreenerPoolsStatsOptions {
  readonly baseFeeRates?: Readonly<Record<string, number>>;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number;
  readonly fetchImpl?: FetchLike;
}

function isDexscreenerPoolsStatsOptions(
  value: Readonly<Record<string, number>> | DexscreenerPoolsStatsOptions,
): value is DexscreenerPoolsStatsOptions {
  return (
    "baseFeeRates" in value || "baseUrl" in value || "timeoutMs" in value || "fetchImpl" in value
  );
}

function normalizeDexscreenerBatchOptions(
  ratesOrOptions: Readonly<Record<string, number>> | DexscreenerPoolsStatsOptions | undefined,
  maybeOptions: DexscreenerPoolsStatsOptions,
): DexscreenerPoolsStatsOptions {
  if (ratesOrOptions === undefined) return maybeOptions;
  if (isDexscreenerPoolsStatsOptions(ratesOrOptions)) {
    return { ...ratesOrOptions, ...maybeOptions };
  }
  return { ...maybeOptions, baseFeeRates: ratesOrOptions };
}

function parseDexscreenerBatchBody(
  body: JsonValue,
  requested: ReadonlySet<string>,
  rates: Readonly<Record<string, number>>,
): Map<string, DexscreenerPoolStats> {
  const parsed = parseDexscreenerPoolsStats(body, rates);
  const result = new Map<string, DexscreenerPoolStats>();
  for (const [address, stats] of parsed) {
    if (requested.has(address)) result.set(address, stats);
  }
  return result;
}

interface DexBatchChunkInput {
  readonly effectiveBase: string;
  readonly timeoutMs: number;
  readonly fetchImpl: FetchLike;
  readonly rates: Readonly<Record<string, number>>;
}

function cachedDexBatchFor304(
  conditional: { readonly body: JsonValue } | undefined,
  requested: ReadonlySet<string>,
  input: DexBatchChunkInput,
  cacheEntryCurrent: boolean,
): Map<string, DexscreenerPoolStats> | null {
  if (conditional === undefined) return null;
  providerBreaker.recordSuccess();
  const parsed = parseDexscreenerBatchBody(conditional.body, requested, input.rates);
  // Only refresh shared per-pool TTLs when the captured body is still the
  // current entry for this URL (a concurrent response may have superseded it).
  if (cacheEntryCurrent) warmBatchPoolCaches(parsed, input.rates, input.effectiveBase);
  return parsed;
}

interface DexBatchChunkTarget {
  readonly requested: ReadonlySet<string>;
  readonly path: string;
}

function prepareDexBatchChunk(chunk: ReadonlyArray<string>): DexBatchChunkTarget | null {
  const encodedAddresses: string[] = [];
  const requested = new Set<string>();
  for (const address of chunk) {
    if (address.length === 0) continue;
    try {
      const encoded = encodeURIComponent(address);
      encodedAddresses.push(encoded);
      requested.add(address);
    } catch {
      // Skip malformed addresses independently; preserve earlier chunks and
      // valid addresses in this chunk.
    }
  }
  if (requested.size === 0) return null;
  return { requested, path: encodedAddresses.join(",") };
}

async function fetchDexscreenerPoolsChunk(
  chunk: ReadonlyArray<string>,
  input: DexBatchChunkInput,
): Promise<Map<string, DexscreenerPoolStats>> {
  const { effectiveBase, timeoutMs, fetchImpl, rates } = input;
  const target = prepareDexBatchChunk(chunk);
  if (target === null) return new Map();
  if (!providerBreaker.canTry()) return new Map();
  const url = `${effectiveBase}/pairs/solana/${target.path}`;
  try {
    await requestPacer.wait();
    const conditional = conditionalCache.get(url);
    const res = await fetchImpl(url, buildConditionalInit(conditional, timeoutMs));
    if (res.status === 304) {
      const cached = cachedDexBatchFor304(
        conditional,
        target.requested,
        input,
        conditional !== undefined && conditionalCache.get(url) === conditional,
      );
      if (cached !== null) return cached;
    }
    if (!res.ok) {
      providerBreaker.recordFailure();
      logger.warn("DexScreener multi-pair unavailable — falling through to next stats source", {
        pools: chunk.length,
        status: res.status,
      });
      return new Map();
    }
    // SAFETY: the surrounding runtime boundary establishes the asserted JSON payload contract.
    const body = (await res.json()) as JsonValue;
    rememberConditional(url, res.headers.get("etag"), body);
    const parsed = parseDexscreenerBatchBody(body, target.requested, rates);
    providerBreaker.recordSuccess();
    warmBatchPoolCaches(parsed, rates, effectiveBase);
    return parsed;
  } catch (err) {
    providerBreaker.recordFailure();
    logger.warn("DexScreener multi-pair fetch failed — falling through to next stats source", {
      pools: chunk.length,
      error: err instanceof Error ? err.message : String(err),
    });
    return new Map();
  }
}

function warmBatchPoolCaches(
  parsed: ReadonlyMap<string, DexscreenerPoolStats>,
  rates: Readonly<Record<string, number>>,
  effectiveBase: string,
): void {
  for (const [address, stats] of parsed) {
    const rate = rates[address];
    const baseFeeRate =
      rate !== undefined && Number.isFinite(rate) && rate >= 0 ? rate : DEFAULT_MULTI_BASE_FEE_RATE;
    cachePoolStats(address, baseFeeRate, effectiveBase, stats);
  }
}

/**
 * Fetch real stats for several pools in batched `GET /pairs/solana/{a,b,...}`
 * requests (≤30 addresses per request), mapped by `pairAddress` because
 * response order is not request order. Never throws; failures degrade to the
 * partial map.
 */
export async function getDexscreenerPoolsStats(
  addresses: readonly string[],
  ratesOrOptions?: Readonly<Record<string, number>> | DexscreenerPoolsStatsOptions,
  maybeOptions: DexscreenerPoolsStatsOptions = {},
): Promise<ReadonlyMap<string, DexscreenerPoolStats>> {
  const options = normalizeDexscreenerBatchOptions(ratesOrOptions, maybeOptions);
  const rates = options.baseFeeRates ?? {};
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const effectiveBase = resolveDexBaseUrl(options.baseUrl, process.env.DEXSCREENER_API_URL);
  const unique = [...new Set(addresses)];
  const result = new Map<string, DexscreenerPoolStats>();
  for (let start = 0; start < unique.length; start += PAIRS_PER_REQUEST) {
    const chunk = unique.slice(start, start + PAIRS_PER_REQUEST);
    const parsed = await fetchDexscreenerPoolsChunk(chunk, {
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
// Thin live layer so program.ts consumes DexScreener through the
// DexScreenerService Context.Tag (symmetric with GeckoTerminalLive). The module
// functions, injectable FetchLike and pacing stay exactly as they are.

export const DexScreenerLive = Layer.effect(
  DexScreenerService,
  Effect.gen(function* () {
    // Config-first: the layered AppConfig value (env/.env via loadConfig)
    // wins; the module functions keep their process.env fallback for
    // standalone callers when the field is undefined.
    const config = yield* ConfigService;
    const baseUrl = config.dexscreenerApiUrl;
    return {
      getPoolStats: (poolAddress: string, baseFeeRate: number) =>
        failOpenPromise(
          "dexscreener.pool-stats",
          () => getDexscreenerPoolStats(poolAddress, { baseFeeRate, baseUrl }),
          () => null,
        ),
      getPoolsStats: (
        addresses: readonly string[],
        baseFeeRates?: Readonly<Record<string, number>>,
      ) =>
        failOpenPromise(
          "dexscreener.pools-stats",
          () => getDexscreenerPoolsStats(addresses, { baseFeeRates: baseFeeRates ?? {}, baseUrl }),
          () => new Map(),
        ),
    };
  }),
);
