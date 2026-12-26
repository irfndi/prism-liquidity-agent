import * as Effect from "effect/Effect";
import { stringifySafe, parseBigIntSafe } from "./bigint-json.js";

/**
 * Persistent token-metadata cache.
 *
 * The engine resolves token decimals/symbol via keyless standard RPC first and
 * Helius DAS `getAsset` last. The Helius path is the only keyed call and should
 * be hit at most ~once per token per day. This module provides a restart-surviving
 * cache on top of the SQLite `metadata` table so that keyed metadata lookups are
 * not repeated after an engine restart.
 *
 * This is a leaf module: it performs no network calls and wires nothing into the
 * engine layer. Consumers own the policy of when to refresh (via
 * {@link shouldRefresh} / {@link isStale}) and when to persist (via
 * {@link savePersistedCache}).
 */

/** Shape of the cached token metadata (bigint-free, JSON-safe). */
export interface TokenMeta {
  symbol: string;
  decimals: number;
  priceUsd?: number;
  priceFetchedAt?: number;
}

/** A cache entry: the metadata plus the wall-clock time it was fetched at. */
export interface CacheEntry {
  meta: TokenMeta;
  fetchedAt: number;
}

/** Hard TTL: past this age a cached entry is unconditionally stale. */
export const TOKEN_META_HARD_TTL_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * Soft refresh threshold: past this age an entry is a candidate for refresh,
 * but a stale value is still usable until the hard TTL is reached.
 */
export const TOKEN_META_SOFT_REFRESH_MS = 60 * 60 * 1000; // 1h

/** Minimal structural shape of the SQLite-backed metadata store we persist to. */
export interface TokenMetadataDb {
  getMetadata: (key: string) => Effect.Effect<string | null, Error>;
  setMetadata: (key: string, value: string) => Effect.Effect<void, Error>;
}

/** True when the entry is older than the soft-refresh threshold. A timestamp
 *  in the future (clock rollback / corrupt persisted cache) is treated as
 *  refreshable rather than trusted indefinitely. */
export function shouldRefresh(fetchedAt: number, now: number): boolean {
  if (!Number.isFinite(fetchedAt) || !Number.isFinite(now)) return true;
  if (fetchedAt > now) return true;
  return now - fetchedAt > TOKEN_META_SOFT_REFRESH_MS;
}

/** True when the entry is older than the hard TTL and unfit for reuse. A
 *  future timestamp fails closed (stale) so a clock rollback or corrupt cache
 *  cannot extend the TTL indefinitely. */
export function isStale(fetchedAt: number, now: number): boolean {
  if (!Number.isFinite(fetchedAt) || !Number.isFinite(now)) return true;
  if (fetchedAt > now) return true;
  return now - fetchedAt > TOKEN_META_HARD_TTL_MS;
}

/**
 * Cache namespace the adapter persists resolved token metadata under.
 * Single source of truth so read-side consumers (CLI enrichment) load the
 * same persisted copy the engine writes.
 */
export const TOKEN_META_CACHE_NAMESPACE = "adapter";

/**
 * True when `symbol` is the mint-prefix fallback (`mint.slice(0, 4)`) rather
 * than a real token symbol. A real symbol that coincidentally equals the
 * mint prefix is indistinguishable from the fallback — treating it as a
 * fallback only costs a periodic re-probe, never a wrong display.
 */
export function isMintPrefixSymbol(symbol: string, mint: string): boolean {
  return symbol.length > 0 && symbol === mint.slice(0, 4);
}

/** Persistent SQLite metadata key for a cache namespace. */
export function metaCacheKey(namespace: string): string {
  return `token_meta_cache:${namespace}`;
}

interface RawTokenMeta {
  readonly symbol: unknown;
  readonly decimals: unknown;
  readonly priceUsd?: unknown;
  readonly priceFetchedAt?: unknown;
}

interface RawCacheEntry {
  readonly fetchedAt: unknown;
  readonly meta: unknown;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

function readString<T>(value: T): string | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

function readNumber<T>(value: T): number | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object Number]" &&
    Number.isFinite(value as number)
    ? (value as number)
    : null;
}

function readNonNegativeFiniteNumber<T>(value: T): number | null {
  const num = readNumber(value);
  return num !== null && num >= 0 ? num : null;
}

function applyOptionalPriceFields(record: RawTokenMeta, meta: TokenMeta): TokenMeta | null {
  if (record.priceUsd !== undefined) {
    const priceUsd = readNonNegativeFiniteNumber(record.priceUsd);
    if (priceUsd === null) return null;
    meta.priceUsd = priceUsd;
  }
  if (record.priceFetchedAt !== undefined) {
    const priceFetchedAt = readNonNegativeFiniteNumber(record.priceFetchedAt);
    if (priceFetchedAt === null) return null;
    meta.priceFetchedAt = priceFetchedAt;
  }
  return meta;
}

function parseTokenMeta<T>(value: T): TokenMeta | null {
  if (!isNonNullObject(value)) return null;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const record = value as RawTokenMeta;
  const symbol = readString(record.symbol);
  if (symbol === null) return null;
  const decimals = readNumber(record.decimals);
  if (decimals === null || !Number.isInteger(decimals) || decimals < 0) return null;
  return applyOptionalPriceFields(record, { symbol, decimals });
}

function parseCacheEntry<T>(value: T): CacheEntry | null {
  if (!isNonNullObject(value)) return null;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const record = value as RawCacheEntry;
  const fetchedAt = readNonNegativeFiniteNumber(record.fetchedAt);
  if (fetchedAt === null) return null;
  const meta = parseTokenMeta(record.meta);
  if (meta === null) return null;
  return { meta, fetchedAt };
}

/**
 * Serialize a map of cache entries into a JSON string. The data is bigint-free,
 * but `stringifySafe` keeps the serialize path safe regardless. Returns the JSON
 * string (never throws).
 */
export function serializeCache(map: Map<string, CacheEntry>): string {
  return stringifySafe(Array.from(map.entries()));
}

/**
 * Parse a JSON string produced by {@link serializeCache} back into a Map.
 * Tolerant of malformed/partial input: invalid entries are skipped and parse
 * failures return an empty Map (never throws).
 */
export function deserializeCache(json: string): Map<string, CacheEntry> {
  const result = new Map<string, CacheEntry>();
  let raw: unknown;
  try {
    raw = parseBigIntSafe<unknown>(json);
  } catch {
    return result;
  }
  if (!Array.isArray(raw)) return result;
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const mint = readString(item[0]);
    if (mint === null) continue;
    const entry = parseCacheEntry(item[1]);
    if (entry === null) continue;
    result.set(mint, entry);
  }
  return result;
}

/**
 * Load a persisted cache from the SQLite `metadata` table. Fail-open: a missing
 * row or a read/parse error yields an empty Map (never throws).
 */
export function loadPersistedCache(
  db: TokenMetadataDb,
  namespace: string,
): Effect.Effect<Map<string, CacheEntry>, never> {
  return Effect.gen(function* () {
    const raw = yield* db.getMetadata(metaCacheKey(namespace));
    return raw === null ? new Map<string, CacheEntry>() : deserializeCache(raw);
  }).pipe(
    // Fail-open: swallow both typed failures and defects thrown inside the
    // underlying Effect.sync (how DbLive.getMetadata is implemented).
    Effect.catchCause(() => Effect.succeed(new Map<string, CacheEntry>())),
  );
}

/**
 * Persist a cache to the SQLite `metadata` table. Fail-open: a write error is
 * swallowed so persistence problems never break a scan cycle.
 */
export function savePersistedCache(
  db: TokenMetadataDb,
  namespace: string,
  map: Map<string, CacheEntry>,
): Effect.Effect<void, never> {
  return Effect.suspend(() => db.setMetadata(metaCacheKey(namespace), serializeCache(map))).pipe(
    Effect.asVoid,
    // Fail-open: swallow both typed failures and defects (see loadPersistedCache).
    Effect.catchCause(() => Effect.void),
  );
}
