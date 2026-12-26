import { createLogger } from "./logger.js";
import { waitForGeckoRequestSlot } from "./gecko-pacer.js";
export { setGeckoRequestIntervalMsForTest } from "./gecko-pacer.js";

/**
 * GeckoTerminal OHLCV fetcher for fallen-angel mode (Wave 19).
 *
 * Supplies the deep-drawdown + volatility-baseline signals the pool_snapshots
 * table can't: the engine only keeps 14 days of per-cycle snapshots, but a
 * "fallen angel" is defined by a multi-week/multi-month drawdown from its
 * all-time high. GeckoTerminal's keyless public pool OHLCV endpoint gives a
 * long daily series (default 180 candles) from real on-chain data.
 *
 * Module-function design (clone of `gecko-terminal-service.ts` and
 * `token-risk-service.ts`): plain exported functions with an injectable
 * `fetchImpl`, NOT an Effect Context.Tag, so adding it does not ripple through
 * the test layers. All network failure paths return null (fail-open) — a
 * missing OHLCV means "drawdown unknown", which the caller treats as
 * "not a fallen angel" (fail-closed for the positive gate).
 *
 * LIVE-VERIFIED contract (2026-08-05):
 *   GET {base}/networks/solana/pools/{addr}/ohlcv/day?limit=N  (keyless)
 *   → { "data": { "attributes": { "ohlcv_list": [
 *        [ unixSeconds, open, high, low, close, volume ], …
 *      ] } } }
 *   Timestamps are UNIX SECONDS (not ms). volume is in the quote token.
 *   Unknown pool → HTTP 404 {"errors":[...]}. 429 → rate limited.
 */

const logger = createLogger("gecko-ohlcv");

const DEFAULT_BASE_URL = "https://api.geckoterminal.com/api/v2";
const REQUEST_TIMEOUT_MS = 10_000;
/** Default window of daily candles (raw limit, not a calendar span). */
export const DEFAULT_OHLCV_LIMIT = 180;
/**
 * Intraday limits sized to the Supertrend support lanes (BR25b):
 * - hour: 2h aggregation needs >= 11 bars (11 × 2h = 22h); 36 gives up to 18
 *   2h buckets plus 36 1h bars — plenty of warm-up margin at 40% of 60.
 * - minute: 15m aggregation needs >= 11 bars (11 × 15m = 165m); 180 gives
 *   12 15m buckets (+1 margin) at 36% of the old 500-bar fetch.
 */
export const DEFAULT_HOURLY_OHLCV_LIMIT = 36;
export const DEFAULT_MINUTE_OHLCV_LIMIT = 180;
/**
 * Native-aggregate intraday default: GeckoTerminal serves pre-aggregated
 * 15-minute bars directly (`minute?aggregate=15`), avoiding 180 raw 1m bars
 * per fetch. Two-hour bars are derived locally from the hourly series because
 * GeckoTerminal's hourly aggregate endpoint only allows 1/4/12. Limits keep
 * the Supertrend (>=11) and TA-exhaustion/RSI (>=35) warm-up windows intact.
 */
export const DEFAULT_FIFTEEN_MIN_OHLCV_AGGREGATE = 15;
export const DEFAULT_FIFTEEN_MIN_OHLCV_LIMIT = 36;
/** GeckoTerminal OHLCV timeframe path segment. */
type OhlcvTimeframe = "day" | "hour" | "minute";

/** Default bar count for a timeframe when the caller omits `limit`. */
export function defaultOhlcvLimitForTimeframe(timeframe: OhlcvTimeframe): number {
  if (timeframe === "hour") return DEFAULT_HOURLY_OHLCV_LIMIT;
  if (timeframe === "minute") return DEFAULT_MINUTE_OHLCV_LIMIT;
  return DEFAULT_OHLCV_LIMIT;
}
/**
 * How long a last-good OHLCV series is served without re-fetching (#154).
 * Daily candles move at most once a day, so 12h is a safe reuse window and it
 * slashes repeated fetches + failure warnings across discovery cycles.
 * Intraday series (hour/minute) move every bar and use a short reuse window.
 */
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const INTRADAY_CACHE_TTL_MS = 5 * 60 * 1000;
/**
 * Deterministic per-key TTL spread in [0.75, 1.25] of the base TTL: pools
 * fetched in one burst would otherwise expire together in the same later
 * cycle and re-burst the whole set through the 2.1 s pacer. Hashing the cache
 * key spreads expiries across the TTL window while keeping the mean unchanged.
 */
const TTL_JITTER_MIN = 0.75;
const TTL_JITTER_SPAN = 0.5;
/** Exponential backoff for failing pools: base 5 min, cap 1 h. */
const BACKOFF_BASE_MS = 5 * 60 * 1000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;
/**
 * Max age of a cached/backoff entry before it is pruned (24h). Bounds the
 * in-process maps to ~a day of active pools so a long-lived process scanning
 * many/rotating pools does not grow memory without bound.
 */
const MAX_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Hard size cap on both maps as an absolute bound regardless of age. */
const MAX_CACHE_ENTRIES = 1000;
/**
 * Process-wide 429 cooldown: one rate-limited response pauses every OHLCV
 * fetch for a minute so the scan cannot hammer GeckoTerminal pool-by-pool
 * (and starve sibling Gecko clients on the same IP). Fail-open: affected
 * pools fall back to last-good/unknown while the cooldown is open.
 */
const RATE_LIMIT_COOLDOWN_MS = 60_000;
let geckoRateLimitCooldownUntilMs = 0;
/** A single daily OHLCV bar. timestamps are unix seconds. */
export interface GeckoOhlcvBar {
  readonly timestampSec: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volumeQuote: number;
}

/** Derived fallen-angel signals from an OHLCV series. */
export interface GeckoOhlcvSignals {
  readonly bars: ReadonlyArray<GeckoOhlcvBar>;
  /** Highest `high` over the window (all-time high proxy). */
  readonly atlHigh: number;
  /** Latest `close` (current price proxy). */
  readonly latestClose: number;
  /** 1 - latestClose/atlHigh (0..1); 0 when no positive ATH. */
  readonly drawdownFromAth: number;
  /** Sample stddev of daily log-returns over the window (0 when <2 bars). */
  readonly dailyReturnStddev: number;
  /** Sum of quote volume over the window (0 when empty). */
  readonly totalVolumeQuote: number;
  /** Number of usable bars (excludes bars with non-positive close). */
  readonly barCount: number;
  /** Chart base-token mint address from response meta (null when absent). */
  readonly baseTokenAddress?: string | null | undefined;
  /** Chart quote-token mint address from response meta (null when absent). */
  readonly quoteTokenAddress?: string | null | undefined;
}

/** OHLCV price denomination requested from GeckoTerminal. */
type OhlcvPriceCurrency = "usd" | "token";

interface GeckoOhlcvTokenMeta {
  readonly baseTokenAddress: string | null;
  readonly quoteTokenAddress: string | null;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface RawOhlcvAttrs {
  readonly ohlcv_list: unknown;
}

interface RawOhlcvData {
  readonly attributes: RawOhlcvAttrs;
}

interface RawOhlcvTokenMeta {
  readonly address?: string;
}

interface RawOhlcvMeta {
  readonly base?: RawOhlcvTokenMeta | null;
  readonly quote?: RawOhlcvTokenMeta | null;
}

interface RawOhlcvResponse {
  readonly data: RawOhlcvData;
  readonly meta?: RawOhlcvMeta | null;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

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

/** Read the OHLCV attributes envelope, or null when the shape is off. */
function readOhlcvAttributes<T>(raw: T): RawOhlcvAttrs | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const data = (raw as RawOhlcvResponse).data;
  if (!isNonNullObject(data)) return null;
  const attrs = data.attributes;
  if (!isNonNullObject(attrs)) return null;
  return attrs;
}

/** Bundle the five required bar fields; null when any failed to decode. */
function readBarFields(
  timestampSec: number | null,
  open: number | null,
  high: number | null,
  low: number | null,
  close: number | null,
): readonly [number, number, number, number, number] | null {
  if (timestampSec === null || open === null || high === null || low === null || close === null)
    return null;
  return [timestampSec, open, high, low, close];
}

/** Parse one `ohlcv_list` row into a bar; null when malformed or dead. */
function parseOhlcvRow<T>(entry: T): GeckoOhlcvBar | null {
  if (!Array.isArray(entry) || entry.length < 5) return null;
  const fields = readBarFields(
    readFiniteNumber(entry[0]),
    readFiniteNumber(entry[1]),
    readFiniteNumber(entry[2]),
    readFiniteNumber(entry[3]),
    readFiniteNumber(entry[4]),
  );
  if (fields === null) return null;
  const [timestampSec, open, high, low, close] = fields;
  if (close <= 0) return null;
  return {
    timestampSec,
    open,
    high,
    low,
    close,
    volumeQuote: readFiniteNumber(entry[5]) ?? 0,
  };
}

function readTokenAddress(token: RawOhlcvTokenMeta | null | undefined): string | null {
  if (token == null || !isNonNullObject(token)) return null;
  // SAFETY: the non-null-object check above establishes the raw token object contract; address is tag-checked next.
  const address = (token as RawOhlcvTokenMeta).address;
  if (Object.prototype.toString.call(address) !== "[object String]") return null;
  // SAFETY: the String tag check above establishes a runtime string.
  const trimmed = (address as string).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readOhlcvMeta<T>(raw: T): GeckoOhlcvTokenMeta {
  if (!isNonNullObject(raw)) return { baseTokenAddress: null, quoteTokenAddress: null };
  // SAFETY: the non-null-object check above establishes the response envelope; meta is optional and checked below.
  const meta = (raw as RawOhlcvResponse).meta;
  if (meta == null || !isNonNullObject(meta)) {
    return { baseTokenAddress: null, quoteTokenAddress: null };
  }
  // SAFETY: the non-null-object check above establishes the raw meta object contract.
  const typed = meta as RawOhlcvMeta;
  return {
    baseTokenAddress: readTokenAddress(typed.base),
    quoteTokenAddress: readTokenAddress(typed.quote),
  };
}

interface ParsedOhlcvEnvelope {
  readonly bars: ReadonlyArray<GeckoOhlcvBar>;
  readonly meta: GeckoOhlcvTokenMeta;
}

function parseOhlcvEnvelope<T>(raw: T): ParsedOhlcvEnvelope {
  const attrs = readOhlcvAttributes(raw);
  const meta = readOhlcvMeta(raw);
  if (attrs === null) return { bars: [], meta };
  const list = attrs.ohlcv_list;
  if (!Array.isArray(list)) return { bars: [], meta };

  const bars: GeckoOhlcvBar[] = [];
  for (const entry of list) {
    const bar = parseOhlcvRow(entry);
    if (bar === null) continue;
    bars.push(bar);
  }
  return { bars, meta };
}

/**
 * Parse a raw `ohlcv_list` into bars. Returns [] when the payload is not a
 * usable ohlcv_list (malformed, missing, or empty). Bars with a non-positive
 * close are dropped (dead/corrupt candle — a positive close is required to
 * compute log returns and drawdown).
 */
export function parseGeckoOhlcv<T>(raw: T): ReadonlyArray<GeckoOhlcvBar> {
  return parseOhlcvEnvelope(raw).bars;
}

/** Empty-signal shape for a bar-less window. */
function emptyOhlcvSignals(bars: ReadonlyArray<GeckoOhlcvBar>): GeckoOhlcvSignals {
  return {
    bars,
    atlHigh: 0,
    latestClose: 0,
    drawdownFromAth: 0,
    dailyReturnStddev: 0,
    totalVolumeQuote: 0,
    barCount: 0,
  };
}

/** Highest `high` across ascending bars. */
function findAthHigh(ascending: ReadonlyArray<GeckoOhlcvBar>): number {
  let atlHigh = 0;
  for (const bar of ascending) {
    if (bar.high > atlHigh) atlHigh = bar.high;
  }
  return atlHigh;
}

/** Summed quote volume across ascending bars. */
function sumQuoteVolume(ascending: ReadonlyArray<GeckoOhlcvBar>): number {
  let totalVolumeQuote = 0;
  for (const bar of ascending) totalVolumeQuote += bar.volumeQuote;
  return totalVolumeQuote;
}

/** Consecutive log returns over ascending closes (positive pairs only). */
function collectLogReturns(ascending: ReadonlyArray<GeckoOhlcvBar>): number[] {
  const logReturns: number[] = [];
  for (let i = 1; i < ascending.length; i++) {
    const prev = ascending[i - 1]!.close;
    const cur = ascending[i]!.close;
    if (prev > 0 && cur > 0) logReturns.push(Math.log(cur / prev));
  }
  return logReturns;
}

/** Sample stddev of log returns; 0 when fewer than two samples. */
function measureReturnStddev(logReturns: ReadonlyArray<number>): number {
  if (logReturns.length < 2) return 0;
  const mean = logReturns.reduce((s, v) => s + v, 0) / logReturns.length;
  const variance =
    logReturns.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (logReturns.length - 1);
  return Math.sqrt(variance);
}

/**
 * Derive fallen-angel signals from parsed bars.
 * - ATH = highest `high` across the (positive-close) window.
 * - drawdown = 1 - latestClose/ATH (0 when ATH <= 0).
 * - daily stddev = sample stddev of log(clos) consecutive differences.
 *   Skipped when < 2 bars (0).
 */
export function summarizeGeckoOhlcv(bars: ReadonlyArray<GeckoOhlcvBar>): GeckoOhlcvSignals {
  if (bars.length === 0) return emptyOhlcvSignals(bars);

  // GeckoTerminal returns OHLCV newest-FIRST (verified live). Normalize to
  // ascending timestamp so "latest" is always the last bar and consecutive
  // log-returns are computed in chronological order — otherwise drawdown
  // would be measured against the OLDEST close and daily stddev would flip
  // the sign of every return.
  const ascending = [...bars].sort((a, b) => a.timestampSec - b.timestampSec);

  const atlHigh = findAthHigh(ascending);
  const latestClose = ascending[ascending.length - 1]!.close;
  return {
    bars,
    atlHigh,
    latestClose,
    drawdownFromAth: atlHigh > 0 ? Math.max(0, 1 - latestClose / atlHigh) : 0,
    dailyReturnStddev: measureReturnStddev(collectLogReturns(ascending)),
    totalVolumeQuote: sumQuoteVolume(ascending),
    barCount: bars.length,
  };
}

/**
 * Invert one OHLCV bar (price reciprocal): open=1/open, high=1/low,
 * low=1/high, close=1/close. Null when any price is non-positive/non-finite.
 */
function invertOhlcvBar(bar: GeckoOhlcvBar): GeckoOhlcvBar | null {
  const { open, high, low, close } = bar;
  if (
    !Number.isFinite(open) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    !Number.isFinite(close) ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0
  ) {
    return null;
  }
  return {
    timestampSec: bar.timestampSec,
    open: 1 / open,
    high: 1 / low,
    low: 1 / high,
    close: 1 / close,
    volumeQuote: bar.volumeQuote,
  };
}

/**
 * Normalize a token-denominated OHLCV series to the pool's tokenY-per-tokenX
 * price orientation. Both returned meta mint addresses must match the adapter
 * pool tokens:
 * - base=tokenX, quote=tokenY → already quote/base (tokenY per tokenX);
 * - base=tokenY, quote=tokenX → reciprocal bars + swapped meta;
 * - missing/mismatched metadata → null (support is unknown, fail-closed).
 */
function poolPriceTokensValid(poolTokenX: string, poolTokenY: string): boolean {
  if (poolTokenX.length === 0 || poolTokenY.length === 0) return false;
  return poolTokenX !== poolTokenY;
}

function invertedPoolPriceSignals(
  signals: GeckoOhlcvSignals,
  poolTokenX: string,
  poolTokenY: string,
): GeckoOhlcvSignals | null {
  const invertedBars: GeckoOhlcvBar[] = [];
  for (const bar of signals.bars) {
    const inverted = invertOhlcvBar(bar);
    if (inverted === null) return null;
    invertedBars.push(inverted);
  }
  return {
    ...summarizeGeckoOhlcv(invertedBars),
    baseTokenAddress: poolTokenX,
    quoteTokenAddress: poolTokenY,
  };
}

export function normalizeGeckoOhlcvToPoolPrice(
  signals: GeckoOhlcvSignals,
  poolTokenX: string,
  poolTokenY: string,
): GeckoOhlcvSignals | null {
  if (!poolPriceTokensValid(poolTokenX, poolTokenY)) return null;
  const base = signals.baseTokenAddress ?? null;
  const quote = signals.quoteTokenAddress ?? null;
  if (base === null || quote === null) return null;
  if (base === poolTokenX && quote === poolTokenY) return signals;
  if (base !== poolTokenY || quote !== poolTokenX) return null;
  return invertedPoolPriceSignals(signals, poolTokenX, poolTokenY);
}

/**
 * Aggregate ascending OHLCV bars into buckets of `bucketSec` seconds (e.g.
 * 900 = 15m, 7200 = 2h). Open = first open, high = max, low = min, close =
 * last close, volume = summed. Empty/invalid input returns [].
 */
function mergeOhlcvBucket(
  timestampSec: number,
  bucketBars: ReadonlyArray<GeckoOhlcvBar>,
): GeckoOhlcvBar {
  const first = bucketBars[0]!;
  let high = first.high;
  let low = first.low;
  let close = first.close;
  let volumeQuote = 0;
  for (const bar of bucketBars) {
    if (bar.high > high) high = bar.high;
    if (bar.low < low) low = bar.low;
    close = bar.close;
    if (Number.isFinite(bar.volumeQuote)) volumeQuote += bar.volumeQuote;
  }
  return { timestampSec, open: first.open, high, low, close, volumeQuote };
}

export function aggregateGeckoOhlcvBars(
  bars: ReadonlyArray<GeckoOhlcvBar>,
  bucketSec: number,
): GeckoOhlcvBar[] {
  if (!Number.isFinite(bucketSec) || bucketSec <= 0) return [];
  const ascending = [...bars].sort((a, b) => a.timestampSec - b.timestampSec);
  const grouped = new Map<number, GeckoOhlcvBar[]>();
  for (const bar of ascending) {
    if (!Number.isFinite(bar.timestampSec) || bar.close <= 0) continue;
    const bucket = Math.floor(bar.timestampSec / bucketSec) * bucketSec;
    const group = grouped.get(bucket);
    if (group) group.push(bar);
    else grouped.set(bucket, [bar]);
  }
  return [...grouped.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bucketStart, group]) => mergeOhlcvBucket(bucketStart, group));
}

/**
 * Last-good OHLCV per pool (issue #154): a transient GeckoTerminal outage
 * must not re-classify a pool that had data as "unknown". Intraday timeframes
 * use a `:timeframe` suffix so day/hour/minute series never share a slot.
 */
const lastGoodCache = new Map<
  string,
  { readonly signals: GeckoOhlcvSignals; readonly fetchedAt: number }
>();
/** Exponential backoff per failing pool so a dead endpoint is not re-hit every cycle. */
const backoff = new Map<string, { readonly nextAttemptAt: number; readonly failures: number }>();
/**
 * Single-flight per cache key: concurrent requests for the same pool + series
 * share one pacer slot and one fetch instead of queueing a duplicate request
 * behind the pacer (two slots = 2.1 s of extra cycle wait).
 */
const inFlightFetches = new Map<string, Promise<GeckoOhlcvSignals | null>>();

/** Clear the in-process OHLCV cache + backoff state (test helper). */
export function resetGeckoOhlcvCache(): void {
  lastGoodCache.clear();
  backoff.clear();
  inFlightFetches.clear();
  geckoRateLimitCooldownUntilMs = 0;
}

/**
 * Opportunistic eviction (called on every fetch): drop entries older than
 * MAX_RETENTION_MS, then enforce the hard size cap via insertion-order
 * eviction so the maps stay bounded even under sustained pool rotation.
 */
function pruneOhlcvState(nowMs: number): void {
  for (const [pool, entry] of lastGoodCache) {
    if (nowMs - entry.fetchedAt > MAX_RETENTION_MS) lastGoodCache.delete(pool);
  }
  for (const [pool, entry] of backoff) {
    if (nowMs - entry.nextAttemptAt > MAX_RETENTION_MS) backoff.delete(pool);
  }
  while (lastGoodCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = lastGoodCache.keys().next().value;
    if (oldest === undefined) break;
    lastGoodCache.delete(oldest);
  }
  while (backoff.size >= MAX_CACHE_ENTRIES) {
    const oldest = backoff.keys().next().value;
    if (oldest === undefined) break;
    backoff.delete(oldest);
  }
}
/** Resolve an optional base-URL override (env, then default) to a clean endpoint. */
function resolveOhlcvBaseUrl(baseUrl: string | undefined, envUrl: string | undefined): string {
  const base = (baseUrl ?? envUrl ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  return base.length > 0 ? base : DEFAULT_BASE_URL;
}

/** Read a fresh last-good series, or null on miss/expiry. */
function readFreshOhlcvCache(
  cacheKey: string,
  ttlMs: number,
  nowMs: number,
): GeckoOhlcvSignals | null {
  const cached = lastGoodCache.get(cacheKey);
  if (cached !== undefined && nowMs - cached.fetchedAt < ttlMs) return cached.signals;
  return null;
}

/** Read any last-good series regardless of age (backoff/failure cover). */
function readOhlcvFallback(cacheKey: string): GeckoOhlcvSignals | null {
  return lastGoodCache.get(cacheKey)?.signals ?? null;
}

/** True when a failing pool is still inside its backoff window. */
function isOhlcvBackedOff(cacheKey: string, nowMs: number): boolean {
  const pending = backoff.get(cacheKey);
  return pending !== undefined && nowMs < pending.nextAttemptAt;
}

/** Enter/extend backoff, serving the last-good series when one exists. */
function recordOhlcvFailure(cacheKey: string, nowMs: number): GeckoOhlcvSignals | null {
  const failures = (backoff.get(cacheKey)?.failures ?? 0) + 1;
  backoff.set(cacheKey, {
    nextAttemptAt: nowMs + Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS),
    failures,
  });
  const cached = lastGoodCache.get(cacheKey);
  if (cached === undefined) return null;
  logger.debug("GeckoTerminal OHLCV fetch failed — reusing last-good series", {
    pool: cacheKey,
    ageMs: nowMs - cached.fetchedAt,
  });
  return cached.signals;
}

/** Fetch + decode one OHLCV page; null on any HTTP/parse/transport failure. */
async function fetchOhlcvPage(
  fetchImpl: FetchLike,
  url: string,
  timeoutMs: number,
  poolAddress: string,
): Promise<ParsedOhlcvEnvelope | null> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      if (res.status === 429) {
        geckoRateLimitCooldownUntilMs = Math.max(
          geckoRateLimitCooldownUntilMs,
          Date.now() + RATE_LIMIT_COOLDOWN_MS,
        );
      }
      logger.warn("GeckoTerminal OHLCV request failed", { pool: poolAddress, status: res.status });
      return null;
    }
    const body: unknown = await res.json();
    const parsed = parseOhlcvEnvelope(body);
    if (parsed.bars.length === 0) {
      logger.warn("GeckoTerminal OHLCV returned no usable bars", { pool: poolAddress });
      return null;
    }
    return parsed;
  } catch (err) {
    logger.warn("GeckoTerminal OHLCV fetch threw", {
      pool: poolAddress,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Fetch a daily OHLCV series for a pool. NEVER throws and NEVER crashes the
 * scan: 404/429/5xx, timeout, fetch failure, or parse failure all return null
 * so the caller treats the drawdown as unknown (fail-closed for the positive
 * gate).
 *
 * Resilience (#154):
 * - a fresh last-good series is served from cache (daily candles move ~1/day);
 * - a failing pool enters exponential backoff (5 min → 1 h) instead of being
 *   re-fetched + re-warned every cycle;
 * - during a failure or backoff window, the STALE last-good series is reused
 *   (debug) — only a pool with NO history is treated as unknown (warn).
 */
export interface OhlcvRequestOptions {
  readonly limit?: number;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly fetchImpl?: FetchLike;
  /** Candle timeframe path segment; defaults to "day" (legacy shape). */
  readonly timeframe?: OhlcvTimeframe;
  /** Price denomination: "usd" (default, fallen-angel) or "token" (quote token
   *  per base token — pool-price orientation when meta matches adapter mints). */
  readonly currency?: OhlcvPriceCurrency;
  /** Native GeckoTerminal aggregation multiplier (e.g. `minute?aggregate=15`;
   *  hourly supports 1/4/12). Omitted = raw timeframe candles (legacy URLs). */
  readonly aggregate?: number;
}

interface ResolvedOhlcvRequest {
  readonly fetchImpl: FetchLike;
  readonly timeoutMs: number;
  readonly url: string;
  readonly cacheKey: string;
  readonly ttlMs: number;
}

function ohlcvCacheKey(
  poolAddress: string,
  timeframe: OhlcvTimeframe,
  currency: OhlcvPriceCurrency,
  aggregate: number | undefined,
  effectiveBase: string,
): string {
  // The endpoint is part of the key (mirrors gecko-terminal-service): stats
  // fetched from one configured base URL must never be served for another.
  let base = timeframe === "day" ? poolAddress : `${poolAddress}:${timeframe}`;
  if (aggregate !== undefined) base = `${base}:agg${aggregate}`;
  const withCurrency = currency === "token" ? `${base}:token` : base;
  return `${effectiveBase}|${withCurrency}`;
}

function normalizeOhlcvAggregate(aggregate: number | undefined): number | undefined {
  if (aggregate === undefined) return undefined;
  if (!Number.isInteger(aggregate) || aggregate <= 0) return undefined;
  return aggregate;
}

function ohlcvCacheKeyHash(cacheKey: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < cacheKey.length; i++) {
    hash ^= cacheKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function jitteredOhlcvTtlMs(cacheKey: string, baseTtlMs: number): number {
  if (baseTtlMs <= 0) return baseTtlMs;
  const fraction = ohlcvCacheKeyHash(cacheKey) / 0x1_0000_0000;
  return Math.round(baseTtlMs * (TTL_JITTER_MIN + fraction * TTL_JITTER_SPAN));
}

function resolveOhlcvRequest(
  poolAddress: string,
  options: OhlcvRequestOptions,
): ResolvedOhlcvRequest {
  const timeframe = options.timeframe ?? "day";
  const currency = options.currency ?? "usd";
  const effectiveBase = resolveOhlcvBaseUrl(options.baseUrl, process.env.GECKO_TERMINAL_API_URL);
  const limit = options.limit ?? defaultOhlcvLimitForTimeframe(timeframe);
  const aggregate = normalizeOhlcvAggregate(options.aggregate);
  const aggregateParam = aggregate === undefined ? "" : `aggregate=${aggregate}&`;
  const currencyParam = currency === "token" ? "&currency=token" : "";
  const cacheKey = ohlcvCacheKey(poolAddress, timeframe, currency, aggregate, effectiveBase);
  const baseTtlMs =
    options.cacheTtlMs ?? (timeframe === "day" ? CACHE_TTL_MS : INTRADAY_CACHE_TTL_MS);
  return {
    fetchImpl: options.fetchImpl ?? fetch,
    timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
    url: `${effectiveBase}/networks/solana/pools/${poolAddress}/ohlcv/${timeframe}?${aggregateParam}limit=${limit}${currencyParam}`,
    cacheKey,
    ttlMs: jitteredOhlcvTtlMs(cacheKey, baseTtlMs),
  };
}

export async function getGeckoPoolOhlcv(
  poolAddress: string,
  options: OhlcvRequestOptions = {},
): Promise<GeckoOhlcvSignals | null> {
  const request = resolveOhlcvRequest(poolAddress, options);
  const nowMs = Date.now();
  pruneOhlcvState(nowMs);

  const fresh = readFreshOhlcvCache(request.cacheKey, request.ttlMs, nowMs);
  if (fresh !== null) return fresh;
  if (isOhlcvBackedOff(request.cacheKey, nowMs)) return readOhlcvFallback(request.cacheKey);
  if (nowMs < geckoRateLimitCooldownUntilMs) return readOhlcvFallback(request.cacheKey);

  const inFlight = inFlightFetches.get(request.cacheKey);
  if (inFlight !== undefined) return inFlight;
  const pending = fetchAndCacheOhlcv(request, poolAddress);
  inFlightFetches.set(request.cacheKey, pending);
  try {
    return await pending;
  } finally {
    if (inFlightFetches.get(request.cacheKey) === pending) {
      inFlightFetches.delete(request.cacheKey);
    }
  }
}

async function fetchAndCacheOhlcv(
  request: ResolvedOhlcvRequest,
  poolAddress: string,
): Promise<GeckoOhlcvSignals | null> {
  await waitForGeckoRequestSlot();
  // Re-check after the pacing wait: a concurrent request may have populated
  // the cache, hit 429, or entered backoff while this caller waited for a slot.
  const dispatchNowMs = Date.now();
  const freshAfterWait = readFreshOhlcvCache(request.cacheKey, request.ttlMs, dispatchNowMs);
  if (freshAfterWait !== null) return freshAfterWait;
  if (dispatchNowMs < geckoRateLimitCooldownUntilMs) return readOhlcvFallback(request.cacheKey);
  if (isOhlcvBackedOff(request.cacheKey, dispatchNowMs)) {
    return readOhlcvFallback(request.cacheKey);
  }
  const fetched = await fetchOhlcvPage(
    request.fetchImpl,
    request.url,
    request.timeoutMs,
    poolAddress,
  );
  if (fetched === null) return recordOhlcvFailure(request.cacheKey, Date.now());
  const signals: GeckoOhlcvSignals = {
    ...summarizeGeckoOhlcv(fetched.bars),
    baseTokenAddress: fetched.meta.baseTokenAddress,
    quoteTokenAddress: fetched.meta.quoteTokenAddress,
  };
  lastGoodCache.set(request.cacheKey, { signals, fetchedAt: Date.now() });
  backoff.delete(request.cacheKey);
  return signals;
}
