import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ConfigService } from "./config-service.js";
import {
  MeteoraDatapiService,
  type DiscoveredPool,
  type JsonValue,
  type MeteoraDatapiApi,
  type MeteoraDatapiObservation,
  type MeteoraPoolStats,
  type TokenMetadataHint,
} from "./services.js";
import { positivePriceOrNull, type PoolState } from "./types.js";
import { usdToMicroUsdField } from "./fixed-usd.js";
import { createLogger } from "./logger.js";
import { retryEffectWithBackoff } from "./adapter-retry.js";
import { NegativeTtlCache } from "./rpc-scale-resilience.js";
import { isMintPrefixSymbol } from "./token-metadata-cache.js";

const logger = createLogger("meteora-datapi");

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 2;
const BATCH_POOLS_PER_REQUEST = 100;

/**
 * Per-pool detail-row cache TTL. One cached row is ONE Data API print, so this
 * is also the cadence of distinct detail prints: confirmation rings use it as
 * the expected gap between real observations (never the scan interval, and
 * never the much longer universe refresh interval).
 */
export const DATAPI_POOL_STATS_CACHE_TTL_MS = 30_000;

// ─── Response validation ─────────────────────────────────────────────────────

interface RawWindowMap {
  readonly "24h": unknown;
  readonly "12h": unknown;
  readonly "4h": unknown;
  readonly "2h": unknown;
  readonly "1h": unknown;
  readonly "30m": unknown;
}

interface RawDatapiToken {
  readonly address: unknown;
  readonly freeze_authority_disabled: unknown;
  readonly is_verified: unknown;
  readonly symbol: unknown;
  readonly decimals: unknown;
  readonly price: unknown;
  readonly market_cap: unknown;
}

interface RawDatapiPoolConfig {
  readonly base_fee_pct: unknown;
}

interface RawDatapiPool {
  readonly address: unknown;
  readonly name: unknown;
  readonly tvl: unknown;
  readonly volume: RawWindowMap;
  readonly fees: RawWindowMap;
  readonly apr: unknown;
  readonly apy: unknown;
  readonly current_price: unknown;
  readonly fee_tvl_ratio: RawWindowMap;
  readonly dynamic_fee_pct: unknown;
  readonly pool_config: unknown;
  readonly has_farm: unknown;
  readonly farm_apr: unknown;
  readonly farm_apy: unknown;
  readonly is_blacklisted: unknown;
  readonly token_x: unknown;
  readonly token_y: unknown;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

function readString<T>(value: T): string | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

function readNumber<T>(value: T): number | null {
  // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
  return Object.prototype.toString.call(value) === "[object Number]" &&
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    Number.isFinite(value as number)
    ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      (value as number)
    : null;
}

function readBoolean<T>(value: T): boolean | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object Boolean]" ? (value as boolean) : null;
}

function readWindow(
  obj: RawWindowMap | null | undefined,
  window: keyof RawWindowMap,
): number | null {
  return readNumber(obj?.[window]);
}

/** Read a non-empty pool address, or null when it is missing. */
function readDatapiAddress(report: RawDatapiPool): string | null {
  const address = readString(report.address);
  if (address === null || address.length === 0) return null;
  return address;
}

/** Required numeric core of a pool payload. */
interface DatapiCoreMetrics {
  readonly tvl: number;
  readonly volume24h: number;
  readonly fees24h: number;
  readonly apr: number;
}

/** Read the required numeric core; null when any leg is missing. */
function readDatapiCoreMetrics(report: RawDatapiPool): DatapiCoreMetrics | null {
  const tvl = readNumber(report.tvl);
  const volume24h = readWindow(report.volume, "24h");
  const fees24h = readWindow(report.fees, "24h");
  const apr = readNumber(report.apr);
  if (tvl === null || volume24h === null || fees24h === null || apr === null) return null;
  return { tvl, volume24h, fees24h, apr };
}

/** Read a nested token object (`token_x` / `token_y`), or null when absent. */
function readDatapiToken(report: RawDatapiPool, key: "token_x" | "token_y"): RawDatapiToken | null {
  const token = report[key];
  if (!isNonNullObject(token)) return null;
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return token as RawDatapiToken;
}

/** Read the base fee pct out of the nested pool config, or null when absent. */
function readDatapiBaseFeePct(report: RawDatapiPool): number | null {
  const config = report.pool_config;
  if (!isNonNullObject(config)) return null;
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return readNumber((config as RawDatapiPoolConfig).base_fee_pct);
}

/** Read a token symbol (trimmed), or null when absent/empty/whitespace-only. */
function readTokenSymbol(token: RawDatapiToken | null): string | null {
  if (token === null) return null;
  const trimmed = (readString(token.symbol) ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Read a token mint address (trimmed), or null when absent/empty. */
function readTokenMint(token: RawDatapiToken | null): string | null {
  if (token === null) return null;
  const trimmed = (readString(token.address) ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Read a token decimals integer in [0, 255], else null (unknown/invalid). */
export function readTokenDecimals<T>(value: T): number | null {
  const decimals = readNumber(value);
  return decimals !== null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 255
    ? decimals
    : null;
}

function readTokenDecimalsField(token: RawDatapiToken | null): number | null {
  return token === null ? null : readTokenDecimals(token.decimals);
}

/** Read a token USD price (#325): finite-positive number only, else null. */
function readTokenPrice(token: RawDatapiToken | null): number | null {
  if (token === null) return null;
  return positivePriceOrNull(readNumber(token.price));
}

/** Per-token market cap (USD), or null when the token/payload omits it. */
function readTokenMarketCap(token: RawDatapiToken | null): number | null {
  if (token === null) return null;
  return positivePriceOrNull(readNumber(token.market_cap));
}

/** Read one boolean token flag, or null when the token (or flag) is absent. */
function readTokenFlag(
  token: RawDatapiToken | null,
  key: "freeze_authority_disabled" | "is_verified",
): boolean | null {
  if (token === null) return null;
  return readBoolean(token[key]);
}

/**
 * Parse one pool object from the Data API. Returns null when required numeric
 * fields are missing (likely an upstream schema change) so the caller falls
 * back to heuristic metrics instead of consuming garbage.
 */
export function parseMeteoraPoolStats<T>(raw: T): MeteoraPoolStats | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const report = raw as RawDatapiPool;
  const address = readDatapiAddress(report);
  if (address === null) return null;
  const core = readDatapiCoreMetrics(report);
  if (core === null) return null;
  const tokenX = readDatapiToken(report, "token_x");
  const tokenY = readDatapiToken(report, "token_y");
  return {
    address,
    name: readString(report.name) ?? "",
    tvlUsd: core.tvl,
    volume24hUsd: core.volume24h,
    fees24hUsd: core.fees24h,
    apr: core.apr,
    apy: readNumber(report.apy) ?? 0,
    currentPrice: readNumber(report.current_price) ?? 0,
    feeTvlRatio24h: readWindow(report.fee_tvl_ratio, "24h"),
    feeTvlRatio12h: readWindow(report.fee_tvl_ratio, "12h"),
    feeTvlRatio4h: readWindow(report.fee_tvl_ratio, "4h"),
    feeTvlRatio2h: readWindow(report.fee_tvl_ratio, "2h"),
    feeTvlRatio1h: readWindow(report.fee_tvl_ratio, "1h"),
    feeTvlRatio30m: readWindow(report.fee_tvl_ratio, "30m"),
    dynamicFeePct: readNumber(report.dynamic_fee_pct),
    baseFeePct: readDatapiBaseFeePct(report),
    hasFarm: readBoolean(report.has_farm),
    farmApr: readNumber(report.farm_apr),
    farmApy: readNumber(report.farm_apy),
    isBlacklisted: readBoolean(report.is_blacklisted),
    tokenXFreezeAuthorityDisabled: readTokenFlag(tokenX, "freeze_authority_disabled"),
    tokenYFreezeAuthorityDisabled: readTokenFlag(tokenY, "freeze_authority_disabled"),
    tokenXVerified: readTokenFlag(tokenX, "is_verified"),
    tokenYVerified: readTokenFlag(tokenY, "is_verified"),
    tokenXSymbol: readTokenSymbol(tokenX),
    tokenYSymbol: readTokenSymbol(tokenY),
    tokenXMint: readTokenMint(tokenX),
    tokenYMint: readTokenMint(tokenY),
    tokenXDecimals: readTokenDecimalsField(tokenX),
    tokenYDecimals: readTokenDecimalsField(tokenY),
    tokenXPriceUsd: readTokenPrice(tokenX),
    tokenYPriceUsd: readTokenPrice(tokenY),
    tokenXMarketCapUsd: readTokenMarketCap(tokenX),
    tokenYMarketCapUsd: readTokenMarketCap(tokenY),
  };
}

/**
 * Extract complete token-metadata hints (`mint`, `symbol`, `decimals`) from
 * already-fetched Data API stats. Partial rows (missing mint/symbol/decimals)
 * are skipped — the adapter then keeps its normal lookup path instead of
 * caching a fabricated or prefix-only name.
 */
export function datapiTokenMetadataHints(
  stats: Pick<
    MeteoraPoolStats,
    | "tokenXMint"
    | "tokenYMint"
    | "tokenXSymbol"
    | "tokenYSymbol"
    | "tokenXDecimals"
    | "tokenYDecimals"
  > | null,
): ReadonlyArray<TokenMetadataHint> {
  if (stats === null) return [];
  const hints: TokenMetadataHint[] = [];
  const add = (mint: string | null, symbol: string | null, decimals: number | null): void => {
    const trimmedSymbol = (symbol ?? "").trim();
    if (mint === null || trimmedSymbol.length === 0) return;
    const validDecimals = readTokenDecimals(decimals);
    if (validDecimals === null) return;
    hints.push({ mint, symbol: trimmedSymbol, decimals: validDecimals });
  };
  add(stats.tokenXMint, stats.tokenXSymbol, stats.tokenXDecimals);
  add(stats.tokenYMint, stats.tokenYSymbol, stats.tokenYDecimals);
  return hints;
}

/**
 * Synthesize detail-shaped stats from a universe LIST row (BR7). The list
 * payload and the detail payload are the same Data API pool object, so the
 * mapped fields are identical; `isBlacklisted` carries the row's actual
 * flag (custom METEORA_POOLS_URL may omit the server-side filter) — the
 * caller MUST still bound reuse by the universe refresh age and must refresh
 * true/unknown flags before a terminal safety verdict (blacklist state can
 * flip between refreshes). A missing flag remains unknown, never clean.
 * `apy`/`currentPrice` are not carried on DiscoveredPool and are unread by
 * enrichPoolWithDatapi, so they stay 0. Absent optional row fields map to
 * null (unknown), exactly like a detail payload that omits them.
 */
export function datapiStatsFromDiscovered(row: DiscoveredPool): MeteoraPoolStats {
  const window = (label: "30m" | "1h" | "2h" | "4h" | "12h" | "24h"): number | null =>
    row.feeYieldWindows?.[label] ?? null;
  const symbols = discoveredSymbols(row);
  return {
    address: row.address,
    name: "",
    tvlUsd: row.tvlUsd,
    volume24hUsd: row.volume24hUsd,
    fees24hUsd: row.fees24hUsd,
    apr: row.apr,
    apy: 0,
    currentPrice: 0,
    feeTvlRatio24h: window("24h"),
    feeTvlRatio12h: window("12h"),
    feeTvlRatio4h: window("4h"),
    feeTvlRatio2h: window("2h"),
    feeTvlRatio1h: window("1h"),
    feeTvlRatio30m: window("30m"),
    dynamicFeePct: row.dynamicFeePct ?? null,
    baseFeePct: row.baseFeePct ?? null,
    hasFarm: row.hasFarm ?? null,
    farmApr: row.farmAprPct ?? null,
    farmApy: null,
    isBlacklisted: row.isBlacklisted ?? null,
    tokenXFreezeAuthorityDisabled: row.tokenXFreezeDisabled ?? null,
    tokenYFreezeAuthorityDisabled: row.tokenYFreezeDisabled ?? null,
    tokenXVerified: row.tokenXVerified ?? null,
    tokenYVerified: row.tokenYVerified ?? null,
    tokenXSymbol: symbols.tokenXSymbol,
    tokenYSymbol: symbols.tokenYSymbol,
    tokenXMint: row.tokenX,
    tokenYMint: row.tokenY,
    tokenXDecimals: readTokenDecimals(row.tokenXDecimals),
    tokenYDecimals: readTokenDecimals(row.tokenYDecimals),
    tokenXPriceUsd: positivePriceOrNull(row.tokenXPriceUsd),
    tokenYPriceUsd: positivePriceOrNull(row.tokenYPriceUsd),
    tokenXMarketCapUsd: positivePriceOrNull(row.tokenXMarketCapUsd),
    tokenYMarketCapUsd: positivePriceOrNull(row.tokenYMarketCapUsd),
  };
}

function discoveredSymbols(row: DiscoveredPool) {
  return {
    tokenXSymbol: row.tokenXSymbol ?? null,
    tokenYSymbol: row.tokenYSymbol ?? null,
  };
}

// ─── Pool enrichment ─────────────────────────────────────────────────────────

/** Prefer the Data API symbol when the adapter's is still the mint-prefix fallback. */
function upgradePrefixSymbol(
  current: string,
  mint: string,
  datapiSymbol: string | null | undefined,
): string {
  // readString establishes the runtime contract: a non-string stats symbol
  // (untyped payloads) is treated as absent instead of throwing on .trim()
  // or leaking verbatim into PoolState.
  const trimmed = (readString(datapiSymbol) ?? "").trim();
  return trimmed.length > 0 && isMintPrefixSymbol(current, mint) ? trimmed : current;
}

/**
 * Replace heuristic tvl/volume/fees with real Data API values. On-chain
 * identity fields (mints, active bin, price, bin step) always come from the
 * adapter and are preserved; symbols are upgraded from the Data API payload
 * only when the adapter's symbol is still the mint-prefix fallback (brand-new
 * tokens whose metadata had not resolved at adapter read time — the FAUCAT
 * class: stored as "AUNQ" forever otherwise). APR is recomputed into the
 * engine's annualized-percent convention (the API's `apr` is a daily
 * fee/TVL rate).
 */
export function enrichPoolWithDatapi(pool: PoolState, stats: MeteoraPoolStats): PoolState {
  const aprAnnualizedPct =
    stats.tvlUsd > 0 && stats.fees24hUsd > 0
      ? ((stats.fees24hUsd * 365) / stats.tvlUsd) * 100
      : pool.apr;
  const tvlUsd = stats.tvlUsd > 0 ? stats.tvlUsd : pool.tvlUsd;
  return {
    ...pool,
    tokenXSymbol: upgradePrefixSymbol(pool.tokenXSymbol, pool.tokenX, stats.tokenXSymbol),
    tokenYSymbol: upgradePrefixSymbol(pool.tokenYSymbol, pool.tokenY, stats.tokenYSymbol),
    tvlUsd,
    tvlUsdMicro: usdToMicroUsdField(tvlUsd),
    volume24hUsd: stats.volume24hUsd,
    fees24hUsd: stats.fees24hUsd,
    apr: aprAnnualizedPct,
    hasFarm: stats.hasFarm,
    // farm_apr is already annualized percent (unlike the API's daily `apr`),
    // so it lands on the pool state without rescaling. A farm pool with an
    // unknown APR keeps null here — computeMetrics reports 0 for it.
    farmAprPct: stats.hasFarm === true ? stats.farmApr : null,
    statsSource: "datapi",
    // Per-pool base fee + fee/TVL windows ride the enriched state so
    // capture persists them (schema v30) and replay ticks restore them —
    // the generic binStep fee model overstates per-pool base fees ~4x.
    baseFeePct: stats.baseFeePct ?? null,
    // Variable-fee component (R28) rides the enriched state next to the base
    // fee so the dynamic-fee regime gate reads the same datapi print.
    dynamicFeePct: stats.dynamicFeePct ?? null,
    feeYieldWindows: feeYieldWindowsFromStats(stats),
    // Token USD prices (#325): datapi wins; a null datapi price keeps any
    // price already on the pool (secondary enrichment upstream), else null.
    tokenXPriceUsd:
      positivePriceOrNull(stats.tokenXPriceUsd) ?? positivePriceOrNull(pool.tokenXPriceUsd),
    tokenYPriceUsd:
      positivePriceOrNull(stats.tokenYPriceUsd) ?? positivePriceOrNull(pool.tokenYPriceUsd),
  };
}

/** Fee/TVL window map from Data-API ratios; only present windows included. */
function feeYieldWindowsFromStats(stats: MeteoraPoolStats) {
  const windows: Record<string, number> = {};
  if (stats.feeTvlRatio30m != null) windows["30m"] = stats.feeTvlRatio30m;
  if (stats.feeTvlRatio1h != null) windows["1h"] = stats.feeTvlRatio1h;
  if (stats.feeTvlRatio2h != null) windows["2h"] = stats.feeTvlRatio2h;
  if (stats.feeTvlRatio4h != null) windows["4h"] = stats.feeTvlRatio4h;
  if (stats.feeTvlRatio12h != null) windows["12h"] = stats.feeTvlRatio12h;
  if (stats.feeTvlRatio24h != null) windows["24h"] = stats.feeTvlRatio24h;
  return windows;
}

// ─── Live layer ──────────────────────────────────────────────────────────────

export const MeteoraDatapiLive = Layer.effect(
  MeteoraDatapiService,
  Effect.gen(function* () {
    const config = yield* ConfigService;
    const baseUrl = config.meteoraDatapiBaseUrl.replace(/\/+$/, "");

    // Response-level dedup: the same pool's detail is fetched once per cycle
    // (and shared across the scan loop + screening + signal paths). The Data
    // API is keyless and effectively unlimited, but the pool's TVL/volume/fees
    // only move on swap cadence — a short TTL collapses the within-cycle
    // duplicates without going stale across cycles. A failed fetch is NOT
    // cached (fail-open retries next read), and the map is opportunistically
    // pruned on insert so dropped pools don't accumulate.
    const POOL_STATS_CACHE_TTL_MS = DATAPI_POOL_STATS_CACHE_TTL_MS;
    const poolStatsCache = new Map<string, { stats: MeteoraPoolStats; fetchedAt: number }>();
    function prunePoolStatsCache(): void {
      const now = Date.now();
      for (const [addr, entry] of poolStatsCache) {
        if (now - entry.fetchedAt >= POOL_STATS_CACHE_TTL_MS) poolStatsCache.delete(addr);
      }
    }

    // AX-PERF: outage breaker (mirrors the DexScreener client). Without it,
    // a Data API outage made EVERY pool pay a 10 s-timeout fetch with 2
    // retries, serialized into the scan cycle (minutes of pure waiting per
    // cycle at 30 pools). After 3 consecutive failures the breaker opens
    // for 30 s: calls fail through to the next stats source immediately.
    // The counter is NOT reset on open (review M2): after expiry a single
    // trial failure reopens immediately, instead of re-paying a full
    // 3-failure stall sequence every cycle during a sustained outage.
    // Only a success resets it. Per-pool HTTP 404s (delisted pool, not a
    // provider outage) never count toward the breaker.
    const BREAKER_FAILURE_THRESHOLD = 3;
    const BREAKER_OPEN_MS = 30_000;
    const BATCH_FILTER_REJECTION_OPEN_MS = 5 * 60_000;
    let consecutiveFailures = 0;
    let breakerOpenUntilMs = 0;
    // The batch endpoint has its own breaker: a filter rejection (HTTP 400/422)
    // must not open the single-pool breaker and disable individual fallbacks.
    let batchConsecutiveFailures = 0;
    let batchBreakerOpenUntilMs = 0;

    class MeteoraDatapiHttpError extends Error {
      readonly status: number;
      readonly headers: Headers | undefined;
      constructor(message: string, status: number, headers?: Headers) {
        super(message);
        this.status = status;
        if (headers !== undefined) this.headers = headers;
      }
    }

    // Persistent per-pool 403/404 stays negatively cached (bounded TTL);
    // concurrent identical single-pool reads share one in-flight fetch.
    const poolNegativeCache = new NegativeTtlCache(512);
    const poolFetchesInFlight = new Map<string, Promise<MeteoraPoolStats | null>>();

    function markBatchSuccess(): void {
      consecutiveFailures = 0;
      breakerOpenUntilMs = 0;
      batchConsecutiveFailures = 0;
      batchBreakerOpenUntilMs = 0;
    }

    function markBatchFailure(err: Error): void {
      if (err instanceof MeteoraDatapiHttpError && (err.status === 400 || err.status === 422)) {
        batchBreakerOpenUntilMs = Date.now() + BATCH_FILTER_REJECTION_OPEN_MS;
        return;
      }
      batchConsecutiveFailures++;
      if (batchConsecutiveFailures >= BREAKER_FAILURE_THRESHOLD) {
        batchBreakerOpenUntilMs = Date.now() + BREAKER_OPEN_MS;
      }
    }

    interface RawPoolsEnvelope {
      readonly data?: JsonValue;
    }

    function readPoolsEnvelopeRows<T>(json: T): ReadonlyArray<JsonValue> | null {
      if (!isNonNullObject(json)) return null;
      // SAFETY: the non-null object guard above establishes the envelope record shape.
      const data = (json as RawPoolsEnvelope).data;
      if (!Array.isArray(data)) return null;
      // SAFETY: the Array check above establishes a JsonValue-array payload.
      return data as ReadonlyArray<JsonValue>;
    }

    function buildBatchPoolsUrl(chunk: ReadonlyArray<string>): string {
      // Commas are REQUIRED by filter_by `pool_address=[...]` (a pipe-delimited
      // list is silently ignored upstream). Base58 addresses need no escaping.
      return `${baseUrl}/pools?page=1&page_size=${BATCH_POOLS_PER_REQUEST}&filter_by=pool_address=[${chunk.join(",")}]`;
    }

    const fetchPoolsBatchChunk = (
      chunk: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyMap<string, MeteoraPoolStats> | null, never> => {
      const url = buildBatchPoolsUrl(chunk);
      const fetchJson = retryEffectWithBackoff(
        Effect.tryPromise({
          try: () => fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }).pipe(
          Effect.flatMap((res) =>
            res.ok
              ? Effect.tryPromise({
                  // SAFETY: the surrounding runtime boundary establishes the asserted JSON payload contract.
                  try: () => res.json() as Promise<unknown>,
                  catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
                })
              : Effect.fail(
                  new MeteoraDatapiHttpError(
                    `Meteora Data API HTTP ${res.status} for ${url}`,
                    res.status,
                    res.headers,
                  ),
                ),
          ),
        ),
        { maxRetries: MAX_RETRIES },
      );
      return fetchJson.pipe(
        Effect.flatMap((json) => {
          const rows = readPoolsEnvelopeRows(json);
          if (rows === null) {
            return Effect.fail(
              new Error(`Meteora Data API returned an invalid pools payload for ${url}`),
            );
          }
          const requested = new Set(chunk);
          const result = new Map<string, MeteoraPoolStats>();
          for (const row of rows) {
            const parsed = parseMeteoraPoolStats(row);
            if (parsed !== null && requested.has(parsed.address)) {
              result.set(parsed.address, parsed);
            }
          }
          markBatchSuccess();
          for (const stats of result.values()) {
            poolStatsCache.set(stats.address, { stats, fetchedAt: Date.now() });
          }
          return Effect.succeed(result);
        }),
        Effect.catch((err) =>
          Effect.sync(() => {
            markBatchFailure(err);
            logger.warn("Meteora Data API batch unavailable — falling back to per-pool fetches", {
              pools: chunk.length,
              error: String(err),
            });
            return null;
          }),
        ),
      );
    };

    interface CachedPoolsPartition {
      readonly result: Map<string, MeteoraPoolStats>;
      readonly needFetch: string[];
    }

    function partitionCachedPools(addresses: readonly string[]): CachedPoolsPartition {
      prunePoolStatsCache();
      const result = new Map<string, MeteoraPoolStats>();
      const needFetch: string[] = [];
      const now = Date.now();
      for (const address of new Set(addresses)) {
        const cached = poolStatsCache.get(address);
        if (cached && now - cached.fetchedAt < POOL_STATS_CACHE_TTL_MS) {
          result.set(address, cached.stats);
        } else {
          needFetch.push(address);
        }
      }
      return { result, needFetch };
    }

    // The fallback path runs when the batch endpoint is rejected/open. A
    // chunk is up to 100 pools, and serial detail fetches turned one failed
    // batch into 100 sequential round-trips (measured: 50 pools at 50 ms RTT
    // = 2.7s). Bounded fan-out keeps the per-host request rate sane while
    // collapsing the wall time; results are still applied in address order.
    const FALLBACK_CONCURRENCY = 16;

    const addSinglePoolFallbacks = (
      addresses: readonly string[],
      result: Map<string, MeteoraPoolStats>,
    ): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        const fetched = yield* Effect.forEach(addresses, (address) => getPoolData(address), {
          concurrency: FALLBACK_CONCURRENCY,
        });
        for (let i = 0; i < addresses.length; i += 1) {
          const single = fetched[i];
          if (single !== null && single !== undefined) result.set(addresses[i]!, single);
        }
      });

    const getPoolsData = (
      addresses: readonly string[],
    ): Effect.Effect<ReadonlyMap<string, MeteoraPoolStats>, never> =>
      Effect.gen(function* () {
        const { result, needFetch } = partitionCachedPools(addresses);
        if (needFetch.length === 0) return result;
        if (Date.now() < breakerOpenUntilMs) {
          yield* addSinglePoolFallbacks(needFetch, result);
          return result;
        }
        for (let start = 0; start < needFetch.length; start += BATCH_POOLS_PER_REQUEST) {
          // Re-check the single-pool breaker before every chunk so a breaker
          // opened by an earlier chunk's fallback stops remaining chunks.
          if (Date.now() < breakerOpenUntilMs) break;
          const chunk = needFetch.slice(start, start + BATCH_POOLS_PER_REQUEST);
          const batch =
            Date.now() < batchBreakerOpenUntilMs ? null : yield* fetchPoolsBatchChunk(chunk);
          if (batch !== null) {
            for (const [address, stats] of batch) result.set(address, stats);
            continue;
          }
          // Missing addresses in a successful batch are NOT breaker failures
          // and simply stay absent; only a failed/rejected batch falls back to
          // the single-pool endpoint (which preserves 404/per-pool semantics).
          yield* addSinglePoolFallbacks(chunk, result);
        }
        return result;
      });

    const fetchSinglePool = (
      poolAddress: string,
    ): Effect.Effect<MeteoraPoolStats | null, never> => {
      const url = `${baseUrl}/pools/${poolAddress}`;
      const fetchJson = retryEffectWithBackoff(
        Effect.tryPromise({
          try: () => fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }).pipe(
          Effect.flatMap((res) =>
            res.ok
              ? Effect.tryPromise({
                  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                  try: () => res.json() as Promise<unknown>,
                  catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
                })
              : Effect.fail(
                  new MeteoraDatapiHttpError(
                    `Meteora Data API HTTP ${res.status} for ${url}`,
                    res.status,
                    res.headers,
                  ),
                ),
          ),
        ),
        { maxRetries: MAX_RETRIES },
      );

      return fetchJson.pipe(
        Effect.flatMap((json) => {
          const parsed = parseMeteoraPoolStats(json);
          return parsed === null
            ? Effect.fail(new Error(`Meteora Data API returned an invalid pool payload for ${url}`))
            : Effect.succeed(parsed);
        }),
        Effect.tap((stats) =>
          Effect.sync(() => {
            consecutiveFailures = 0;
            breakerOpenUntilMs = 0;
            poolStatsCache.set(poolAddress, { stats, fetchedAt: Date.now() });
          }),
        ),
        Effect.catch((err) =>
          Effect.sync(() => {
            const status =
              err instanceof MeteoraDatapiHttpError
                ? err.status
                : err instanceof Error && err.message.includes("HTTP 404")
                  ? 404
                  : null;
            const isPoolNotFound = status === 404 || status === 410;
            if (status !== null) poolNegativeCache.remember(poolAddress, status);
            if (!isPoolNotFound) {
              consecutiveFailures++;
              if (consecutiveFailures >= BREAKER_FAILURE_THRESHOLD) {
                breakerOpenUntilMs = Date.now() + BREAKER_OPEN_MS;
              }
            }
            logger.warn("Meteora Data API unavailable — falling back to heuristic pool stats", {
              pool: poolAddress,
              error: String(err),
            });
            return null;
          }),
        ),
      );
    };

    const getPoolData = (poolAddress: string): Effect.Effect<MeteoraPoolStats | null, never> => {
      prunePoolStatsCache();
      const cached = poolStatsCache.get(poolAddress);
      if (cached && Date.now() - cached.fetchedAt < POOL_STATS_CACHE_TTL_MS) {
        return Effect.succeed(cached.stats);
      }
      if (poolNegativeCache.isBlocked(poolAddress)) {
        return Effect.succeed(null);
      }
      if (Date.now() < breakerOpenUntilMs) {
        return Effect.succeed(null);
      }
      const existing = poolFetchesInFlight.get(poolAddress);
      if (existing !== undefined) {
        return Effect.tryPromise(() => existing).pipe(Effect.catch(() => Effect.succeed(null)));
      }
      const pending = Effect.runPromise(fetchSinglePool(poolAddress)).finally(() => {
        if (poolFetchesInFlight.get(poolAddress) === pending) {
          poolFetchesInFlight.delete(poolAddress);
        }
      });
      poolFetchesInFlight.set(poolAddress, pending);
      return Effect.tryPromise(() => pending).pipe(Effect.catch(() => Effect.succeed(null)));
    };

    /**
     * Print-identity variant of `getPoolData`: a cache hit re-serves the row
     * with the FETCH TIME of that print, so a confirmation ring can tell three
     * 10s scans of one 30s-cached print from three real prints. A fresh fetch
     * reports null (`observedAtMs`) — "fetched just now" is a new print.
     *
     * Identity is the cached stats object itself: `getPoolData` returns
     * `cached.stats` on a hit and a newly parsed object on a fetch, so
     * comparing the pre-read cache entry's object is exact.
     */
    const getPoolDataObservation = (
      poolAddress: string,
    ): Effect.Effect<MeteoraDatapiObservation | null, never> => {
      const prior = poolStatsCache.get(poolAddress);
      return getPoolData(poolAddress).pipe(
        Effect.map((stats) =>
          stats === null
            ? null
            : {
                stats,
                observedAtMs: prior !== undefined && prior.stats === stats ? prior.fetchedAt : null,
              },
        ),
      );
    };

    const peekPoolData = (poolAddress: string): MeteoraPoolStats | null => {
      prunePoolStatsCache();
      const cached = poolStatsCache.get(poolAddress);
      if (cached && Date.now() - cached.fetchedAt < POOL_STATS_CACHE_TTL_MS) {
        return cached.stats;
      }
      return null;
    };

    const api: MeteoraDatapiApi = {
      getPoolData,
      getPoolDataObservation,
      getPoolsData,
      peekPoolData,
    };
    return api;
  }),
);
