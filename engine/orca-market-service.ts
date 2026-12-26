import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ConfigService } from "./contracts/core.js";
import { failOpenPromise } from "./promise-seam.js";
import { OrcaMarketService, type OrcaPoolObservation } from "./contracts/market-and-external.js";
import { createLogger } from "./logger.js";
import { BoundedTtlCache, PublicProviderBreaker, RequestPacer } from "./public-data-client.js";

export type { OrcaPoolObservation, OrcaPoolTokenInfo } from "./contracts/market-and-external.js";
import type { VenuePoolSnapshot } from "./venue-model.js";
import { priceFromTick } from "./venue-math.js";
import { getOrcaPool, getOrcaTopPools, type OrcaRequestOptions } from "./venues/orca-readonly.js";
import type { FetchLike } from "./venues/readonly-http.js";

/**
 * Read-only Orca Whirlpool market-data provider for the paper-only lane.
 *
 * Scope: normalized observations for `engine/orca-paper-service.ts` ONLY.
 * Nothing here can place orders, touch a wallet, or enter any scan set; the
 * underlying client is the keyless Orca API v2 read-only provider
 * (`engine/venues/orca-readonly.ts`, fail-open null/[]).
 *
 * Native price: derived from the Whirlpool tick, NEVER from token USD
 * prices, so the scale is identical at entry and at every later mark:
 *   priceNative = 1.0001^tick × 10^(decimalsX − decimalsY)
 * (tokenY per tokenX in human units; the atomic tick price is
 * tokenY-atomic per tokenX-atomic). When either decimal is unknown the
 * price is null and the paper lane fails closed — guessing decimals would
 * silently rescale every stored range.
 *
 * Pool age + token USD prices are enriched best-effort from DexScreener
 * pair metadata (same pattern as the Raydium market service): the Orca API
 * does not publish pool age. An enrichment failure never drops the Orca
 * observation; the age simply stays null and the paper admission floor
 * rejects the candidate (fail-closed).
 *
 * Trust posture: paced (~1 req/s), bounded-TTL cached with single-flight
 * coalescing, circuit-broken, and fail-open (null/[]) on every error.
 */

const logger = createLogger("orca-market");

const DEFAULT_DEX_BASE_URL = "https://api.dexscreener.com/latest/dex";
const REQUEST_TIMEOUT_MS = 10_000;
// Orca's public quota is undocumented; 1 req/s is deliberately conservative
// for a read-only loop that refreshes at most every 60s.
const DEFAULT_REQUEST_INTERVAL_MS = 1_000;
const DEX_REQUEST_INTERVAL_MS = 250;
const OBSERVATION_CACHE_TTL_MS = 60_000;
const REQUEST_CACHE_TTL_MS = 10_000;
const MAX_OBSERVATION_CACHE_ENTRIES = 500;
const MAX_LIST_CACHE_ENTRIES = 50;
const DEXSCREENER_BATCH_SIZE = 30;
const ORCA_BREAKER_FAILURE_THRESHOLD = 3;
const ORCA_BREAKER_OPEN_MS = 30_000;
const DEX_BREAKER_FAILURE_THRESHOLD = 3;
const DEX_BREAKER_OPEN_MS = 60_000;

interface OrcaFetchOptions extends Omit<OrcaRequestOptions, "baseUrl"> {
  readonly baseUrl?: string | undefined;
  readonly dexBaseUrl?: string | undefined;
  readonly observedAtMs?: number | undefined;
}

/**
 * Human-unit native price (tokenY per tokenX) from a Whirlpool tick.
 * Null when the tick or either decimal is missing/invalid — never a guess.
 */
export function orcaPriceNativeFromTick(
  tick: number | null,
  decimalsX: number | null,
  decimalsY: number | null,
): number | null {
  if (tick === null || decimalsX === null || decimalsY === null) return null;
  const atomicPrice = priceFromTick(tick);
  if (atomicPrice === null) return null;
  const price = atomicPrice * 10 ** (decimalsX - decimalsY);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function pairNameOf(snapshot: VenuePoolSnapshot): string {
  const x = snapshot.tokenX.symbol ?? snapshot.tokenX.mint.slice(0, 4);
  const y = snapshot.tokenY.symbol ?? snapshot.tokenY.mint.slice(0, 4);
  return `${x}/${y}`;
}

interface TickFields {
  readonly tickSpacing: number | null;
  readonly currentTick: number | null;
  readonly sqrtPriceX64: string | null;
  readonly activeLiquidity: string | null;
  readonly adaptiveFee: boolean | null;
}

function tickFieldsOf(snapshot: VenuePoolSnapshot): TickFields {
  if (snapshot.liquidity.kind !== "ticks") {
    return {
      tickSpacing: null,
      currentTick: null,
      sqrtPriceX64: null,
      activeLiquidity: null,
      adaptiveFee: null,
    };
  }
  return {
    tickSpacing: snapshot.liquidity.tickSpacing,
    currentTick: snapshot.liquidity.currentTick,
    sqrtPriceX64: snapshot.liquidity.sqrtPriceX64,
    activeLiquidity: snapshot.liquidity.activeLiquidity,
    adaptiveFee: snapshot.liquidity.adaptiveFee,
  };
}

/** Normalize one read-only Orca snapshot into a paper-lane observation. */
export function orcaObservationFromSnapshot(
  snapshot: VenuePoolSnapshot,
  observedAtMs: number = snapshot.observedAt,
): OrcaPoolObservation | null {
  if (snapshot.venue !== "orca-whirlpool") return null;
  const ticks = tickFieldsOf(snapshot);
  return {
    protocol: "orca",
    venue: "orca-whirlpool",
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
    tvlUsd: snapshot.tvlUsd,
    volume24hUsd: snapshot.volume24hUsd,
    fees24hUsd: snapshot.fees24hUsd,
    feeAprPct: snapshot.aprPct,
    feeRatePpm: snapshot.feeRatePpm,
    tickSpacing: ticks.tickSpacing,
    currentTick: ticks.currentTick,
    sqrtPriceX64: ticks.sqrtPriceX64,
    activeLiquidity: ticks.activeLiquidity,
    adaptiveFee: ticks.adaptiveFee,
    hasWarning: snapshot.safety.hasWarning,
    warnings: snapshot.warnings,
    priceNative: orcaPriceNativeFromTick(
      ticks.currentTick,
      snapshot.tokenX.decimals,
      snapshot.tokenY.decimals,
    ),
    tokenXPriceUsd: snapshot.tokenX.priceUsd,
    tokenYPriceUsd: snapshot.tokenY.priceUsd,
    poolCreatedAtMs: null,
    poolAgeHours: null,
    observedAt: observedAtMs,
    statsSource: "orca-api-v2",
  };
}

// ─── DexScreener enrichment (pool age + token USD prices) ────────────────────

interface DexPairMeta {
  readonly pairCreatedAtMs: number | null;
  readonly priceUsd: number | null;
  readonly priceNativeDex: number | null;
  readonly baseMint: string | null;
  readonly quoteMint: string | null;
}

interface RawDexTokenRef {
  readonly address: unknown;
}

interface RawDexPair {
  readonly chainId: unknown;
  readonly pairAddress: unknown;
  readonly pairCreatedAt: unknown;
  readonly priceUsd: unknown;
  readonly priceNative: unknown;
  readonly baseToken: unknown;
  readonly quoteToken: unknown;
}

interface RawDexResponse {
  readonly pairs: unknown;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

function readString<T>(value: T): string | null {
  // SAFETY: The tag check below establishes a string primitive before trimming.
  return Object.prototype.toString.call(value) === "[object String]"
    ? // SAFETY: The tag check above establishes a string primitive.
      (value as string).trim() || null
    : null;
}

function readPositiveNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) === "[object Number]") {
    // SAFETY: The tag check above establishes a number primitive.
    const parsed = value as number;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  const text = readString(value);
  if (text === null) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function readDexTokenMint<T>(raw: T): string | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: isNonNullObject established a record-shaped DexScreener token.
  const token = raw as RawDexTokenRef;
  return readString(token.address);
}

function parseDexPair<T>(raw: T): { address: string; meta: DexPairMeta } | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: isNonNullObject established a record-shaped DexScreener pair.
  const row = raw as RawDexPair;
  if (readString(row.chainId) !== "solana") return null;
  const address = readString(row.pairAddress);
  if (address === null) return null;
  return {
    address,
    meta: {
      pairCreatedAtMs: readPositiveNumber(row.pairCreatedAt),
      priceUsd: readPositiveNumber(row.priceUsd),
      priceNativeDex: readPositiveNumber(row.priceNative),
      baseMint: readDexTokenMint(row.baseToken),
      quoteMint: readDexTokenMint(row.quoteToken),
    },
  };
}

/** Parse a DexScreener pairs payload into pool-address-keyed metadata. */
export function parseDexPairsForOrca<T>(raw: T): ReadonlyMap<string, DexPairMeta> {
  const out = new Map<string, DexPairMeta>();
  if (!isNonNullObject(raw)) return out;
  // SAFETY: isNonNullObject established a record-shaped DexScreener response.
  const response = raw as RawDexResponse;
  if (!Array.isArray(response.pairs)) return out;
  const pairs: ReadonlyArray<unknown> = response.pairs;
  for (const entry of pairs) {
    const parsed = parseDexPair(entry);
    if (parsed !== null) out.set(parsed.address, parsed.meta);
  }
  return out;
}

type DexOrientation = "x-is-base" | "y-is-base" | "no-match";

function dexOrientation(observation: OrcaPoolObservation, meta: DexPairMeta): DexOrientation {
  if (meta.baseMint === observation.tokenX.mint && meta.quoteMint === observation.tokenY.mint) {
    return "x-is-base";
  }
  if (meta.baseMint === observation.tokenY.mint && meta.quoteMint === observation.tokenX.mint) {
    return "y-is-base";
  }
  return "no-match";
}

function enrichedTokenPrices(observation: OrcaPoolObservation, meta: DexPairMeta) {
  let tokenXPriceUsd = observation.tokenXPriceUsd;
  let tokenYPriceUsd = observation.tokenYPriceUsd;
  if (meta.priceUsd !== null) {
    const derivedQuote = meta.priceNativeDex !== null ? meta.priceUsd / meta.priceNativeDex : null;
    const orientation = dexOrientation(observation, meta);
    if (orientation === "x-is-base") {
      tokenXPriceUsd ??= meta.priceUsd;
      tokenYPriceUsd ??= derivedQuote;
    } else if (orientation === "y-is-base") {
      tokenYPriceUsd ??= meta.priceUsd;
      tokenXPriceUsd ??= derivedQuote;
    }
  }
  return { tokenXPriceUsd, tokenYPriceUsd };
}

/**
 * Apply DexScreener metadata: fills pool age (Orca publishes none) and token
 * USD prices when base/quote mint ordering matches the Orca pair. Token USD
 * prices already on the observation win; enrichment only fills nulls.
 */
export function applyDexMetaToOrca(
  observation: OrcaPoolObservation,
  meta: DexPairMeta,
): OrcaPoolObservation {
  const createdAtMs = observation.poolCreatedAtMs ?? meta.pairCreatedAtMs;
  const prices = enrichedTokenPrices(observation, meta);
  return {
    ...observation,
    tokenXPriceUsd: prices.tokenXPriceUsd,
    tokenYPriceUsd: prices.tokenYPriceUsd,
    poolCreatedAtMs: createdAtMs,
    poolAgeHours:
      createdAtMs === null ? null : Math.max(0, (observation.observedAt - createdAtMs) / 3_600_000),
  };
}

// ─── Pacing, caching, breakers ───────────────────────────────────────────────

const orcaPacer = new RequestPacer(DEFAULT_REQUEST_INTERVAL_MS);
const dexPacer = new RequestPacer(DEX_REQUEST_INTERVAL_MS);
const orcaBreaker = new PublicProviderBreaker(ORCA_BREAKER_FAILURE_THRESHOLD, ORCA_BREAKER_OPEN_MS);
const dexBreaker = new PublicProviderBreaker(DEX_BREAKER_FAILURE_THRESHOLD, DEX_BREAKER_OPEN_MS);
const observationCache = new BoundedTtlCache<OrcaPoolObservation>(MAX_OBSERVATION_CACHE_ENTRIES);
const listCache = new BoundedTtlCache<ReadonlyArray<OrcaPoolObservation>>(MAX_LIST_CACHE_ENTRIES);
interface OrcaRequestOutcome<T> {
  readonly data: T;
  readonly cacheable: boolean;
}

const poolRequestCache = new BoundedTtlCache<OrcaRequestOutcome<OrcaPoolObservation | null>>(
  MAX_OBSERVATION_CACHE_ENTRIES,
);
const listRequestCache = new BoundedTtlCache<
  OrcaRequestOutcome<ReadonlyArray<OrcaPoolObservation> | null>
>(MAX_LIST_CACHE_ENTRIES);
const dexRequestCache = new BoundedTtlCache<ReadonlyMap<string, DexPairMeta>>(100);

interface MutableOrcaRequestOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/** Project to the readonly client's options without undefined-valued keys. */
function readonlyOpts(options: OrcaFetchOptions): OrcaRequestOptions {
  const projected: MutableOrcaRequestOptions = {};
  if (options.baseUrl !== undefined) projected.baseUrl = options.baseUrl;
  if (options.fetchImpl !== undefined) projected.fetchImpl = options.fetchImpl;
  if (options.timeoutMs !== undefined) projected.timeoutMs = options.timeoutMs;
  return projected;
}

function resolveDexBaseUrl(configured: string | undefined): string {
  const base = (configured ?? process.env.DEXSCREENER_API_URL ?? DEFAULT_DEX_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  return base.length > 0 ? base : DEFAULT_DEX_BASE_URL;
}

/** Fetch one DexScreener metadata chunk; true when the breaker denied it. */
async function fetchDexMetaChunk(
  chunk: ReadonlyArray<string>,
  dexBaseUrl: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
  result: Map<string, DexPairMeta>,
): Promise<boolean> {
  if (!dexBreaker.canTry()) return true;
  try {
    await dexPacer.wait();
    const url = `${dexBaseUrl}/pairs/solana/${chunk.map((a) => encodeURIComponent(a)).join(",")}`;
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      dexBreaker.recordFailure();
      return false;
    }
    const body: unknown = await response.json();
    dexBreaker.recordSuccess();
    for (const [addr, meta] of parseDexPairsForOrca(body)) result.set(addr, meta);
  } catch {
    dexBreaker.recordFailure();
  }
  return false;
}

async function fetchDexMeta(
  poolAddresses: ReadonlyArray<string>,
  options: OrcaFetchOptions,
): Promise<ReadonlyMap<string, DexPairMeta>> {
  const unique = [...new Set(poolAddresses)].filter((a) => a.length > 0);
  if (unique.length === 0) return new Map();
  const dexBaseUrl = resolveDexBaseUrl(options.dexBaseUrl);
  const cacheKey = `${dexBaseUrl}|${unique.slice().sort().join(",")}`;
  const cached = dexRequestCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const result = new Map<string, DexPairMeta>();
  let denied = false;
  for (let start = 0; start < unique.length; start += DEXSCREENER_BATCH_SIZE) {
    const chunk = unique.slice(start, start + DEXSCREENER_BATCH_SIZE);
    denied = await fetchDexMetaChunk(chunk, dexBaseUrl, fetchImpl, timeoutMs, result);
    if (denied) break;
  }
  // A breaker denial is not a provider result: never cache the partial map it
  // produced, or the denial shadows recovery for the request-cache TTL.
  if (!denied) dexRequestCache.set(cacheKey, result, REQUEST_CACHE_TTL_MS);
  return result;
}

async function enrich(
  observations: ReadonlyArray<OrcaPoolObservation>,
  options: OrcaFetchOptions,
): Promise<ReadonlyArray<OrcaPoolObservation>> {
  const meta = await fetchDexMeta(
    observations.map((o) => o.poolAddress),
    options,
  );
  return observations.map((o) => {
    const m = meta.get(o.poolAddress);
    return m === undefined ? o : applyDexMetaToOrca(o, m);
  });
}

function sortObservations(
  observations: ReadonlyArray<OrcaPoolObservation>,
): ReadonlyArray<OrcaPoolObservation> {
  return observations
    .slice()
    .sort(
      (a, b) =>
        (b.feeAprPct ?? -1) - (a.feeAprPct ?? -1) ||
        (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0) ||
        a.poolAddress.localeCompare(b.poolAddress),
    );
}

/** Fetch one Orca Whirlpool observation (read-only). Never throws. */
async function getOrcaObservation(
  poolAddress: string,
  options: OrcaFetchOptions = {},
): Promise<OrcaPoolObservation | null> {
  const address = poolAddress.trim();
  if (address.length === 0) return null;
  const cacheKey = `${options.baseUrl ?? ""}|${address}`;
  const cached = observationCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const outcome = await poolRequestCache.getOrFetch(
    cacheKey,
    REQUEST_CACHE_TTL_MS,
    async () => {
      if (!orcaBreaker.canTry()) return { data: null, cacheable: false };
      let recorded = false;
      try {
        await orcaPacer.wait();
        const snapshot = await getOrcaPool(address, readonlyOpts(options));
        if (snapshot === null) {
          orcaBreaker.recordFailure();
          recorded = true;
          return { data: null, cacheable: true };
        }
        orcaBreaker.recordSuccess();
        recorded = true;
        const observation = orcaObservationFromSnapshot(snapshot, options.observedAtMs);
        if (observation === null) return { data: null, cacheable: true };
        const [enriched] = await enrich([observation], options);
        if (enriched === undefined) return { data: null, cacheable: true };
        observationCache.set(cacheKey, enriched, OBSERVATION_CACHE_TTL_MS);
        return { data: enriched, cacheable: true };
      } catch (error) {
        // Guarantee the half-open trial records an outcome even if the fetch
        // or enrichment throws unexpectedly.
        if (!recorded) orcaBreaker.recordFailure();
        logger.warn("Orca observation fetch failed — returning no market data", {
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
}

/** Fetch top Orca observations sorted by fee APR desc. Never throws. */
async function getOrcaTopObservations(
  limit: number,
  options: OrcaFetchOptions = {},
): Promise<ReadonlyArray<OrcaPoolObservation>> {
  const bounded = Math.min(Math.max(Math.trunc(limit), 1), 1_000);
  const cacheKey = `${options.baseUrl ?? ""}|top|${bounded}`;
  const cached = listCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const outcome = await listRequestCache.getOrFetch(
    cacheKey,
    REQUEST_CACHE_TTL_MS,
    async () => {
      if (!orcaBreaker.canTry()) return { data: null, cacheable: false };
      let recorded = false;
      try {
        await orcaPacer.wait();
        const snapshots = await getOrcaTopPools(bounded, readonlyOpts(options));
        if (snapshots.length === 0) {
          orcaBreaker.recordFailure();
          recorded = true;
          return { data: null, cacheable: true };
        }
        orcaBreaker.recordSuccess();
        recorded = true;
        const observations = snapshots
          .map((s) => orcaObservationFromSnapshot(s, options.observedAtMs))
          .filter((o): o is OrcaPoolObservation => o !== null);
        const enriched = sortObservations(await enrich(observations, options));
        listCache.set(cacheKey, enriched, OBSERVATION_CACHE_TTL_MS);
        return { data: enriched, cacheable: true };
      } catch (error) {
        if (!recorded) orcaBreaker.recordFailure();
        logger.warn("Orca top-pools fetch failed — returning no market data", {
          error: error instanceof Error ? error.message : String(error),
        });
        return { data: null, cacheable: true };
      }
    },
    Date.now(),
    (value) => value.cacheable,
  );
  return outcome.data ?? [];
}

/**
 * Thin live layer for program.ts, symmetric with the Raydium market layer.
 * Only adapts the module functions to the Effect service tag; all pacing,
 * caching, and breaker state lives in this module.
 */
export const OrcaMarketLive = Layer.effect(
  OrcaMarketService,
  Effect.gen(function* () {
    const config = yield* ConfigService;
    const baseUrl = config.orcaApiUrl;
    const dexBaseUrl = config.dexscreenerApiUrl;
    logger.debug("Orca market service ready", { configured: baseUrl !== undefined });
    return {
      getPool: (poolAddress: string) =>
        failOpenPromise(
          "orca.pool",
          () => getOrcaObservation(poolAddress, { baseUrl, dexBaseUrl }),
          () => null,
        ),
      getTopPools: (limit: number) =>
        failOpenPromise<ReadonlyArray<OrcaPoolObservation>>(
          "orca.top-pools",
          () => getOrcaTopObservations(limit, { baseUrl, dexBaseUrl }),
          () => [],
        ),
    };
  }),
);
