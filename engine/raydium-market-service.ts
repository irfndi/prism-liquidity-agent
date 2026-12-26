import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ConfigService } from "./contracts/core.js";
import { failOpenPromise } from "./promise-seam.js";
import {
  RaydiumMarketService,
  type RaydiumPoolObservation,
  type RaydiumPoolTypeFilter,
  type RaydiumTokenInfo,
} from "./contracts/market-and-external.js";
import { createLogger } from "./logger.js";
import { BoundedTtlCache, PublicProviderBreaker, RequestPacer } from "./public-data-client.js";
import { type RaydiumPoolSnapshot, type RaydiumSnapshotToken, type RaydiumVenue } from "./types.js";

export type {
  RaydiumPoolObservation,
  RaydiumPoolTypeFilter,
  RaydiumTokenInfo,
} from "./contracts/market-and-external.js";

/**
 * Read-only Raydium market-data provider (Raydium API v3, keyless).
 *
 * Scope: discovery + normalized pool observations for the observability /
 * radar surface ONLY. Nothing here can place orders, touch a wallet, or enter
 * the Meteora DLMM scan set. `venue` is derived from the on-chain program id
 * and unknown Raydium programs are rejected so a future venue is never
 * mislabeled.
 *
 * LIVE-VERIFIED contract (2026-12-15, api-v3.raydium.io):
 *   GET /pools/info/list?poolType=all|concentrated|standard&
 *       poolSortField=liquidity|volume24h|fee24h|apr24h|default&
 *       sortType=desc&pageSize=N&page=1
 *     -> { success: true, data: { count, hasNextPage, data: [pool...] } }
 *   GET /pools/info/ids?ids=<comma-joined pool addresses>
 *     -> { success: true, data: [pool...] }
 *   Invalid/unknown ids return HTTP 500 with `{ success: false, msg }`; a
 *   malformed envelope is treated as a failed fetch (null -> fail-open).
 *
 * Pool fields used: id, type, programId, pooltype, mintA/mintB (address,
 * symbol, name, decimals, programId, tags), tvl, day.{volume,volumeFee,apr,
 * feeApr,rewardApr}, feeRate, price, openTime, config.{id,protocolFeeRate,
 * tradeFeeRate,fundFeeRate,tickSpacing}, hasDynamicFee, feeOn, marketId.
 *
 * Pool age: Standard/CPMM pools expose openTime (seconds; 0 = unknown) while
 * live CLMM pools return "0". Missing age is enriched from DexScreener's
 * keyless pair endpoint in batches of 30 (`pairCreatedAt`, base `priceUsd` /
 * `priceNative`), which also fills token USD prices when the pair's token
 * ordering matches the Raydium mints. Age enrichment is best-effort: a
 * DexScreener failure never drops the Raydium observation.
 *
 * Trust posture: every fetched response is cached in a bounded TTL cache,
 * concurrent identical reads are coalesced, requests are paced, and repeated
 * provider failures open a breaker that fails through to null/[] (fail-open,
 * never throws, no API keys or secrets).
 */

const logger = createLogger("raydium-market");

const DEFAULT_API_BASE_URL = "https://api-v3.raydium.io";
const DEFAULT_DEX_BASE_URL = "https://api.dexscreener.com/latest/dex";
const REQUEST_TIMEOUT_MS = 10_000;
// Raydium's public quota is generous but undocumented; 1 req/s is deliberately
// conservative for a read-only observability loop that refreshes every 5 min.
const DEFAULT_REQUEST_INTERVAL_MS = 1_000;
const DEX_REQUEST_INTERVAL_MS = 250;
const OBSERVATION_CACHE_TTL_MS = 60_000;
const REQUEST_CACHE_TTL_MS = 10_000;
const MAX_OBSERVATION_CACHE_ENTRIES = 500;
const MAX_LIST_CACHE_ENTRIES = 50;
const DEXSCREENER_BATCH_SIZE = 30;
const RAYDIUM_BREAKER_FAILURE_THRESHOLD = 3;
const RAYDIUM_BREAKER_OPEN_MS = 30_000;
const DEXSCREENER_BREAKER_FAILURE_THRESHOLD = 3;
const DEXSCREENER_BREAKER_OPEN_MS = 60_000;

const RAYDIUM_PROGRAM_IDS = {
  ammV4: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
  clmm: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  cpmm: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
} as const;

export type RaydiumSortField = "default" | "liquidity" | "volume24h" | "fee24h" | "apr24h";

const VENUE_BY_PROGRAM_ID = new Map<string, RaydiumVenue>([
  [RAYDIUM_PROGRAM_IDS.ammV4, "raydium-amm-v4"],
  [RAYDIUM_PROGRAM_IDS.clmm, "raydium-clmm"],
  [RAYDIUM_PROGRAM_IDS.cpmm, "raydium-cpmm"],
]);

/** Bare fetch signature so global fetch, Bun fetch, and test fakes all fit. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface RaydiumFetchOptions {
  readonly baseUrl?: string | undefined;
  readonly dexBaseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly observedAtMs?: number | undefined;
}

interface RaydiumTopPoolsOptions extends RaydiumFetchOptions {
  readonly poolType?: RaydiumPoolTypeFilter | undefined;
  readonly sortField?: RaydiumSortField | undefined;
}

/**
 * Raw Raydium v3 pool payload. Every field is `unknown` because this is the
 * external JSON boundary; parsers validate each field before use.
 */
interface RawRaydiumToken {
  readonly address: unknown;
  readonly programId: unknown;
  readonly symbol: unknown;
  readonly name: unknown;
  readonly decimals: unknown;
  readonly tags: unknown;
}

interface RawRaydiumConfig {
  readonly id: unknown;
  readonly protocolFeeRate: unknown;
  readonly tradeFeeRate: unknown;
  readonly fundFeeRate: unknown;
  readonly tickSpacing: unknown;
}

interface RawRaydiumDay {
  readonly volume: unknown;
  readonly volumeFee: unknown;
  readonly apr: unknown;
  readonly feeApr: unknown;
  readonly rewardApr: unknown;
}

interface RawRaydiumPool {
  readonly id: unknown;
  readonly type: unknown;
  readonly programId: unknown;
  readonly pooltype: unknown;
  readonly mintA: unknown;
  readonly mintB: unknown;
  readonly tvl: unknown;
  readonly feeRate: unknown;
  readonly price: unknown;
  readonly openTime: unknown;
  readonly day: unknown;
  readonly config: unknown;
  readonly hasDynamicFee: unknown;
  readonly feeOn: unknown;
  readonly marketId: unknown;
}

interface RawRaydiumEnvelope {
  readonly success: unknown;
  readonly data: unknown;
}

interface RawRaydiumListData {
  readonly data: unknown;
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

interface DexTokenRef {
  readonly address: unknown;
}

interface ParsedPoolConfig {
  readonly configId: string | null;
  readonly protocolFeeRate: number | null;
  readonly tradeFeeRate: number | null;
  readonly fundFeeRate: number | null;
  readonly tickSpacing: number | null;
}

interface ParsedRaydiumDay {
  readonly volume24hUsd: number;
  readonly fees24hUsd: number;
  readonly aprPct: number | null;
  readonly feeAprPct: number | null;
  readonly rewardAprPct: number | null;
}

interface PoolIdentity {
  readonly poolAddress: string;
  readonly programId: string;
  readonly venue: RaydiumVenue;
}

interface PoolCore {
  readonly tokenA: RaydiumTokenInfo;
  readonly tokenB: RaydiumTokenInfo;
  readonly tvlUsd: number;
  readonly day: ParsedRaydiumDay;
  readonly config: ParsedPoolConfig;
}

interface TokenUsdPrices {
  readonly tokenAPriceUsd: number | null;
  readonly tokenBPriceUsd: number | null;
}

interface DexscreenerPairMetadata {
  readonly poolAddress: string;
  readonly pairCreatedAtMs: number | null;
  readonly priceUsd: number | null;
  readonly priceNative: number | null;
  readonly baseMint: string | null;
  readonly quoteMint: string | null;
}

// ─── Runtime readers ─────────────────────────────────────────────────────────

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

function readString<T>(value: T): string | null {
  // SAFETY: the runtime tag check below establishes a string primitive.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

function readFiniteNumber<T>(value: T): number | null {
  // SAFETY: the runtime tag check below establishes a number primitive.
  return Object.prototype.toString.call(value) === "[object Number]" &&
    // SAFETY: the number tag check above establishes a number primitive.
    Number.isFinite(value as number)
    ? // SAFETY: the number tag check above establishes a number primitive.
      (value as number)
    : null;
}

function readNonNegativeNumber<T>(value: T): number | null {
  const parsed = readFiniteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function readPositiveNumber<T>(value: T): number | null {
  const parsed = readFiniteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

/** DexScreener publishes numeric values as decimal STRINGS; accept both. */
function readNumericInput<T>(value: T): number | null {
  const numberValue = readFiniteNumber(value);
  if (numberValue !== null) return numberValue;
  const text = readString(value);
  if (text === null || text.trim().length === 0) return null;
  const parsed = Number(text.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function readPositiveNumericInput<T>(value: T): number | null {
  const parsed = readNumericInput(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function readNonNegativeInteger<T>(value: T): number | null {
  const parsed = readFiniteNumber(value);
  if (parsed === null || parsed < 0 || !Number.isInteger(parsed)) return null;
  return parsed;
}

function readBoolean<T>(value: T): boolean | null {
  // SAFETY: the runtime tag check below establishes a boolean primitive.
  return Object.prototype.toString.call(value) === "[object Boolean]" ? (value as boolean) : null;
}

function readStringArray<T>(value: T): ReadonlyArray<string> {
  if (!Array.isArray(value)) return [];
  const strings: string[] = [];
  for (const entry of value) {
    const text = readString(entry);
    if (text !== null && text.length > 0) strings.push(text);
  }
  return strings;
}

function readNonEmptyString(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// ─── Parser helpers ──────────────────────────────────────────────────────────

function venueForProgramId(programId: string): RaydiumVenue | null {
  return VENUE_BY_PROGRAM_ID.get(programId) ?? null;
}

function parseToken<T>(raw: T): RaydiumTokenInfo | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: isNonNullObject established a record-shaped external token object.
  const token = raw as RawRaydiumToken;
  const mint = readNonEmptyString(readString(token.address));
  if (mint === null) return null;
  const decimals = readNonNegativeInteger(token.decimals);
  if (decimals === null || decimals > 255) return null;
  const symbol = readNonEmptyString(readString(token.symbol)) ?? mint.slice(0, 4);
  return {
    mint,
    symbol,
    name: readString(token.name)?.trim() ?? "",
    decimals,
    tokenProgram: readNonEmptyString(readString(token.programId)),
    tags: readStringArray(token.tags),
  };
}

function emptyConfig(): ParsedPoolConfig {
  return {
    configId: null,
    protocolFeeRate: null,
    tradeFeeRate: null,
    fundFeeRate: null,
    tickSpacing: null,
  };
}

function parseConfig<T>(raw: T): ParsedPoolConfig {
  if (!isNonNullObject(raw)) return emptyConfig();
  // SAFETY: isNonNullObject established a record-shaped external config object.
  const config = raw as RawRaydiumConfig;
  return {
    configId: readNonEmptyString(readString(config.id)),
    protocolFeeRate: readNonNegativeNumber(config.protocolFeeRate),
    tradeFeeRate: readNonNegativeNumber(config.tradeFeeRate),
    fundFeeRate: readNonNegativeNumber(config.fundFeeRate),
    tickSpacing: readNonNegativeInteger(config.tickSpacing),
  };
}

function parseDay<T>(raw: T): ParsedRaydiumDay | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: isNonNullObject established a record-shaped external day object.
  const day = raw as RawRaydiumDay;
  const volume = readNonNegativeNumber(day.volume);
  const fees = readNonNegativeNumber(day.volumeFee);
  if (volume === null || fees === null) return null;
  return {
    volume24hUsd: volume,
    fees24hUsd: fees,
    aprPct: readFiniteNumber(day.apr),
    feeAprPct: readFiniteNumber(day.feeApr),
    rewardAprPct: sumRewardApr(day.rewardApr),
  };
}

function sumRewardApr<T>(value: T): number | null {
  if (!Array.isArray(value)) return null;
  let total = 0;
  let seen = false;
  for (const entry of value) {
    const apr = readNonNegativeNumber(entry);
    if (apr === null) continue;
    total += apr;
    seen = true;
  }
  return seen ? total : value.length === 0 ? 0 : null;
}

function parseOpenTimeMs<T>(value: T): number | null {
  const asString = readString(value);
  const parsed = asString !== null ? Number(asString.trim()) : readFiniteNumber(value);
  if (parsed === null || !Number.isFinite(parsed) || parsed <= 0) return null;
  const ms = parsed * 1_000;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function computePoolAgeHours(observedAtMs: number, poolCreatedAtMs: number | null): number | null {
  if (poolCreatedAtMs === null || !Number.isFinite(observedAtMs)) return null;
  return Math.max(0, (observedAtMs - poolCreatedAtMs) / 3_600_000);
}

function readDerivedFeeRate<T>(rawFeeRate: T, tradeFeeRate: number | null): number | null {
  const feeRate = readNonNegativeNumber(rawFeeRate);
  if (feeRate !== null) return feeRate;
  return tradeFeeRate !== null ? tradeFeeRate / 1_000_000 : null;
}

function parsePoolIdentity(pool: RawRaydiumPool): PoolIdentity | null {
  const poolAddress = readNonEmptyString(readString(pool.id));
  const programId = readNonEmptyString(readString(pool.programId));
  if (poolAddress === null || programId === null) return null;
  const venue = venueForProgramId(programId);
  if (venue === null) return null;
  return { poolAddress, programId, venue };
}

function parsePoolCore(pool: RawRaydiumPool): PoolCore | null {
  const tokenA = parseToken(pool.mintA);
  const tokenB = parseToken(pool.mintB);
  const tvlUsd = readNonNegativeNumber(pool.tvl);
  const day = parseDay(pool.day);
  if (tokenA === null || tokenB === null || tvlUsd === null || day === null) return null;
  return { tokenA, tokenB, tvlUsd, day, config: parseConfig(pool.config) };
}

/**
 * Parse one Raydium v3 pool object into a normalized observation. Returns
 * null when identity/venue/token/core metrics are missing or malformed so
 * callers never publish a partially-invented pool. `observedAtMs` anchors
 * age computation and is injectable for deterministic tests.
 */
export function parseRaydiumPool<T>(
  raw: T,
  observedAtMs: number = Date.now(),
): RaydiumPoolObservation | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: isNonNullObject established a record-shaped external pool payload.
  const pool = raw as RawRaydiumPool;
  const identity = parsePoolIdentity(pool);
  const core = parsePoolCore(pool);
  if (identity === null || core === null) return null;
  const openTimeMs = parseOpenTimeMs(pool.openTime);
  const { tokenA, tokenB, day, config } = core;
  return {
    protocol: "raydium",
    venue: identity.venue,
    poolAddress: identity.poolAddress,
    poolType: readNonEmptyString(readString(pool.type)) ?? "",
    programId: identity.programId,
    poolTypes: readStringArray(pool.pooltype),
    pairName: `${tokenA.symbol}/${tokenB.symbol}`,
    tokenA,
    tokenB,
    tvlUsd: core.tvlUsd,
    volume24hUsd: day.volume24hUsd,
    fees24hUsd: day.fees24hUsd,
    feeAprPct: day.feeAprPct,
    aprPct: day.aprPct,
    rewardAprPct: day.rewardAprPct,
    feeRate: readDerivedFeeRate(pool.feeRate, config.tradeFeeRate),
    tradeFeeRate: config.tradeFeeRate,
    protocolFeeRate: config.protocolFeeRate,
    fundFeeRate: config.fundFeeRate,
    tickSpacing: config.tickSpacing,
    configId: config.configId,
    hasDynamicFee: readBoolean(pool.hasDynamicFee),
    feeOn: readNonEmptyString(readString(pool.feeOn)),
    marketId: readNonEmptyString(readString(pool.marketId)),
    priceNative: readPositiveNumber(pool.price),
    tokenAPriceUsd: null,
    tokenBPriceUsd: null,
    poolCreatedAtMs: openTimeMs,
    poolAgeHours: computePoolAgeHours(observedAtMs, openTimeMs),
    poolAgeSource: openTimeMs === null ? null : "raydium-open-time",
    observedAt: observedAtMs,
    statsSource: "raydium-api-v3",
  };
}

function parseRaydiumEnvelope<T>(raw: T): RawRaydiumEnvelope | null {
  if (!isNonNullObject(raw)) {
    logger.warn("Raydium response envelope dropped: payload is not an object");
    return null;
  }
  // SAFETY: isNonNullObject established a record-shaped external envelope.
  const envelope = raw as RawRaydiumEnvelope;
  const success = readBoolean(envelope.success);
  if (success !== true) {
    logger.warn("Raydium response envelope dropped: success is not true");
    return null;
  }
  return envelope;
}

/**
 * Parse a `/pools/info/ids` response. Returns null for a failed/malformed
 * envelope (`success !== true`, missing data array) so the fetch layer can
 * treat it as a provider miss; a valid empty array returns [].
 */
export function parseRaydiumPoolIdsResponse<T>(
  raw: T,
  observedAtMs: number = Date.now(),
): ReadonlyArray<RaydiumPoolObservation> | null {
  const envelope = parseRaydiumEnvelope(raw);
  if (envelope === null) return null;
  return parsePoolArrayAt(envelope.data, observedAtMs, "ids");
}

/**
 * Parse a `/pools/info/list` response (`data.data` array; also accepts the
 * list-v2 cursor shape `{ data, nextPageId }`). Returns null for a failed or
 * malformed envelope.
 */
export function parseRaydiumPoolListResponse<T>(
  raw: T,
  observedAtMs: number = Date.now(),
): ReadonlyArray<RaydiumPoolObservation> | null {
  const envelope = parseRaydiumEnvelope(raw);
  if (envelope === null) return null;
  if (!isNonNullObject(envelope.data)) {
    logger.warn("Raydium list response dropped: data is not an object");
    return null;
  }
  // SAFETY: isNonNullObject established the list data object; `data` is the
  // only field needed and is shape-checked by parsePoolArrayAt.
  const listData = envelope.data as RawRaydiumListData;
  return parsePoolArrayAt(listData.data, observedAtMs, "list");
}

function parsePoolArrayAt<T>(
  raw: T,
  observedAtMs: number,
  source: "ids" | "list",
): ReadonlyArray<RaydiumPoolObservation> | null {
  if (!Array.isArray(raw)) {
    logger.warn("Raydium response dropped: data rows are not an array", { source });
    return null;
  }
  const pools: RaydiumPoolObservation[] = [];
  let dropped = 0;
  for (const entry of raw) {
    const parsed = parseRaydiumPool(entry, observedAtMs);
    if (parsed === null) {
      dropped += 1;
    } else {
      pools.push(parsed);
    }
  }
  if (dropped > 0) {
    logger.warn("Raydium response dropped malformed pool rows", {
      source,
      dropped,
      total: raw.length,
    });
  }
  return pools;
}

// ─── DexScreener metadata (pool age + token USD prices) ─────────────────────

function readDexTokenMint<T>(raw: T): string | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: isNonNullObject established a record-shaped DexScreener token.
  const token = raw as DexTokenRef;
  return readNonEmptyString(readString(token.address));
}

function parseDexPair<T>(raw: T): DexscreenerPairMetadata | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: isNonNullObject established a record-shaped DexScreener pair.
  const pair = raw as RawDexPair;
  if (readString(pair.chainId) !== "solana") return null;
  const poolAddress = readNonEmptyString(readString(pair.pairAddress));
  if (poolAddress === null) return null;
  const createdAt = readNumericInput(pair.pairCreatedAt);
  return {
    poolAddress,
    pairCreatedAtMs: createdAt !== null && createdAt > 0 ? createdAt : null,
    priceUsd: readPositiveNumericInput(pair.priceUsd),
    priceNative: readPositiveNumericInput(pair.priceNative),
    baseMint: readDexTokenMint(pair.baseToken),
    quoteMint: readDexTokenMint(pair.quoteToken),
  };
}

/**
 * Parse a DexScreener `/pairs/solana/{a,b,...}` response into a map keyed by
 * pair/pool address. Malformed pairs are skipped individually; a malformed
 * envelope returns an empty map.
 */
export function parseDexscreenerPairsMetadata<T>(
  raw: T,
): ReadonlyMap<string, DexscreenerPairMetadata> {
  const result = new Map<string, DexscreenerPairMetadata>();
  if (!isNonNullObject(raw)) {
    logger.warn("DexScreener metadata dropped: payload is not an object");
    return result;
  }
  // SAFETY: isNonNullObject established a record-shaped DexScreener response.
  const response = raw as RawDexResponse;
  if (!Array.isArray(response.pairs)) {
    logger.warn("DexScreener metadata dropped: pairs is not an array");
    return result;
  }
  let dropped = 0;
  for (const entry of response.pairs) {
    const parsed = parseDexPair(entry);
    if (parsed !== null) {
      result.set(parsed.poolAddress, parsed);
    } else {
      dropped += 1;
    }
  }
  if (dropped > 0) {
    logger.warn("DexScreener metadata dropped malformed pairs", {
      dropped,
      total: response.pairs.length,
    });
  }
  return result;
}

function tokenUsdPrices(
  observation: RaydiumPoolObservation,
  meta: DexscreenerPairMetadata,
): TokenUsdPrices {
  if (meta.priceUsd === null) return { tokenAPriceUsd: null, tokenBPriceUsd: null };
  const derivedQuote = meta.priceNative !== null ? meta.priceUsd / meta.priceNative : null;
  if (meta.baseMint === observation.tokenA.mint && meta.quoteMint === observation.tokenB.mint) {
    return { tokenAPriceUsd: meta.priceUsd, tokenBPriceUsd: derivedQuote };
  }
  if (meta.baseMint === observation.tokenB.mint && meta.quoteMint === observation.tokenA.mint) {
    return { tokenBPriceUsd: meta.priceUsd, tokenAPriceUsd: derivedQuote };
  }
  return { tokenAPriceUsd: null, tokenBPriceUsd: null };
}

/**
 * Apply DexScreener metadata to a Raydium observation. Raydium's own openTime
 * always wins when present; DexScreener fills pool age only when Raydium
 * reports none (live CLMM pools return openTime "0"). Token USD prices are
 * filled when base/quote mint ordering matches the Raydium pair.
 */
export function applyDexscreenerMetadata(
  observation: RaydiumPoolObservation,
  meta: DexscreenerPairMetadata,
): RaydiumPoolObservation {
  const createdAtMs = observation.poolCreatedAtMs ?? meta.pairCreatedAtMs;
  const ageSource =
    observation.poolAgeSource ??
    (meta.pairCreatedAtMs === null ? null : "dexscreener-pair-created-at");
  const prices = tokenUsdPrices(observation, meta);
  return {
    ...observation,
    tokenAPriceUsd: prices.tokenAPriceUsd,
    tokenBPriceUsd: prices.tokenBPriceUsd,
    poolCreatedAtMs: createdAtMs,
    poolAgeHours: computePoolAgeHours(observation.observedAt, createdAtMs),
    poolAgeSource: ageSource,
  };
}

// ─── Normalized snapshot mapping ─────────────────────────────────────────────

/** Project an observation onto the flat snapshot persisted by the radar. */
export function toRaydiumPoolSnapshot(observation: RaydiumPoolObservation): RaydiumPoolSnapshot {
  return {
    poolAddress: observation.poolAddress,
    timestamp: observation.observedAt,
    protocol: observation.protocol,
    venue: observation.venue,
    programId: observation.programId,
    poolType: observation.poolType,
    pairName: observation.pairName,
    tokenA: snapshotToken(observation.tokenA),
    tokenB: snapshotToken(observation.tokenB),
    tvlUsd: observation.tvlUsd,
    volume24hUsd: observation.volume24hUsd,
    fees24hUsd: observation.fees24hUsd,
    feeAprPct: observation.feeAprPct,
    aprPct: observation.aprPct,
    rewardAprPct: observation.rewardAprPct,
    feeRate: observation.feeRate,
    tradeFeeRate: observation.tradeFeeRate,
    protocolFeeRate: observation.protocolFeeRate,
    fundFeeRate: observation.fundFeeRate,
    tickSpacing: observation.tickSpacing,
    hasDynamicFee: observation.hasDynamicFee,
    feeOn: observation.feeOn,
    marketId: observation.marketId,
    configId: observation.configId,
    priceNative: observation.priceNative,
    tokenAPriceUsd: observation.tokenAPriceUsd,
    tokenBPriceUsd: observation.tokenBPriceUsd,
    poolCreatedAtMs: observation.poolCreatedAtMs,
    poolAgeHours: observation.poolAgeHours,
    poolAgeSource: observation.poolAgeSource,
    statsSource: observation.statsSource,
  };
}

function snapshotToken(token: RaydiumTokenInfo): RaydiumSnapshotToken {
  return { mint: token.mint, symbol: token.symbol, decimals: token.decimals };
}

// ─── Pacing, caching, breakers (process-wide keyless quota) ──────────────────

const raydiumPacer = new RequestPacer(DEFAULT_REQUEST_INTERVAL_MS);
const dexPacer = new RequestPacer(DEX_REQUEST_INTERVAL_MS);
const raydiumBreaker = new PublicProviderBreaker(
  RAYDIUM_BREAKER_FAILURE_THRESHOLD,
  RAYDIUM_BREAKER_OPEN_MS,
);
const dexBreaker = new PublicProviderBreaker(
  DEXSCREENER_BREAKER_FAILURE_THRESHOLD,
  DEXSCREENER_BREAKER_OPEN_MS,
);
const observationCache = new BoundedTtlCache<RaydiumPoolObservation>(MAX_OBSERVATION_CACHE_ENTRIES);
const listCache = new BoundedTtlCache<ReadonlyArray<RaydiumPoolObservation>>(
  MAX_LIST_CACHE_ENTRIES,
);
interface RaydiumRequestOutcome<T> {
  readonly data: T;
  readonly cacheable: boolean;
}

type RaydiumEnvelopeOutcome =
  | { readonly status: "ok"; readonly envelope: RawRaydiumEnvelope }
  | { readonly status: "denied" }
  | { readonly status: "failed" };

interface DexPairsOutcome {
  readonly data: ReadonlyMap<string, DexscreenerPairMetadata>;
  readonly denied: boolean;
}

const poolRequestCache = new BoundedTtlCache<RaydiumRequestOutcome<RaydiumPoolObservation | null>>(
  MAX_OBSERVATION_CACHE_ENTRIES,
);
const listRequestCache = new BoundedTtlCache<
  RaydiumRequestOutcome<ReadonlyArray<RaydiumPoolObservation> | null>
>(MAX_LIST_CACHE_ENTRIES);
const dexRequestCache = new BoundedTtlCache<ReadonlyMap<string, DexscreenerPairMetadata>>(100);

export function clearRaydiumCacheForTest(): void {
  observationCache.clear();
  listCache.clear();
  poolRequestCache.clear();
  listRequestCache.clear();
  dexRequestCache.clear();
  raydiumBreaker.reset();
  dexBreaker.reset();
  raydiumPacer.reset();
  dexPacer.reset();
}

export function setRaydiumRequestIntervalMsForTest(ms: number): void {
  raydiumPacer.intervalMs = ms;
  raydiumPacer.reset();
}

export function setRaydiumDexRequestIntervalMsForTest(ms: number): void {
  dexPacer.intervalMs = ms;
  dexPacer.reset();
}

function resolveApiBaseUrl(configured: string | undefined): string {
  const base = (configured ?? process.env.RAYDIUM_API_URL ?? DEFAULT_API_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  return base.length > 0 ? base : DEFAULT_API_BASE_URL;
}

function resolveDexBaseUrl(configured: string | undefined): string {
  const base = (configured ?? process.env.DEXSCREENER_API_URL ?? DEFAULT_DEX_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  return base.length > 0 ? base : DEFAULT_DEX_BASE_URL;
}

// ─── Fetch layer (fail-open) ─────────────────────────────────────────────────

function sanitizeProviderOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "unknown-provider";
  }
}

function sanitizeErrorForLog<T>(err: T): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/(\/\/)[^/@\s]+@/g, "$1").slice(0, 300);
}

function hasDexPairsArray<T>(raw: T): boolean {
  if (!isNonNullObject(raw)) return false;
  // SAFETY: isNonNullObject established a record-shaped DexScreener payload.
  const response = raw as RawDexResponse;
  return Array.isArray(response.pairs);
}

async function requestRaydiumEnvelope(
  url: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<RaydiumEnvelopeOutcome> {
  if (!raydiumBreaker.canTry()) return { status: "denied" };
  const origin = sanitizeProviderOrigin(url);
  try {
    await raydiumPacer.wait();
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      raydiumBreaker.recordFailure();
      logger.warn("Raydium API unavailable — returning no market data", {
        origin,
        status: response.status,
      });
      return { status: "failed" };
    }
    const body: unknown = await response.json();
    if (!isNonNullObject(body)) {
      raydiumBreaker.recordFailure();
      logger.warn("Raydium API returned a non-object payload", { origin });
      return { status: "failed" };
    }
    // SAFETY: the non-null object check above establishes the envelope shape;
    // the caller validates success/data and records breaker success/failure.
    return { status: "ok", envelope: body as RawRaydiumEnvelope };
  } catch (err) {
    raydiumBreaker.recordFailure();
    logger.warn("Raydium API request failed — returning no market data", {
      origin,
      error: sanitizeErrorForLog(err),
    });
    return { status: "failed" };
  }
}

async function requestDexPairs(
  url: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<DexPairsOutcome> {
  if (!dexBreaker.canTry()) return { data: new Map(), denied: true };
  try {
    await dexPacer.wait();
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      dexBreaker.recordFailure();
      logger.warn("DexScreener metadata unavailable — keeping Raydium-only fields", {
        status: response.status,
      });
      return { data: new Map(), denied: false };
    }
    const body: unknown = await response.json();
    if (!hasDexPairsArray(body)) {
      dexBreaker.recordFailure();
      logger.warn(
        "DexScreener metadata returned a malformed payload — keeping Raydium-only fields",
      );
      return { data: new Map(), denied: false };
    }
    dexBreaker.recordSuccess();
    return { data: parseDexscreenerPairsMetadata(body), denied: false };
  } catch (err) {
    dexBreaker.recordFailure();
    logger.warn("DexScreener metadata request failed — keeping Raydium-only fields", {
      error: sanitizeErrorForLog(err),
    });
    return { data: new Map(), denied: false };
  }
}

function chunkAddresses(addresses: ReadonlyArray<string>): string[][] {
  const chunks: string[][] = [];
  for (let start = 0; start < addresses.length; start += DEXSCREENER_BATCH_SIZE) {
    chunks.push(addresses.slice(start, start + DEXSCREENER_BATCH_SIZE));
  }
  return chunks;
}

async function fetchDexMetadata(
  poolAddresses: ReadonlyArray<string>,
  options: RaydiumFetchOptions,
): Promise<ReadonlyMap<string, DexscreenerPairMetadata>> {
  const unique = [...new Set(poolAddresses)].filter((address) => address.length > 0);
  if (unique.length === 0) return new Map();
  const dexBaseUrl = resolveDexBaseUrl(options.dexBaseUrl);
  const cacheKey = `${dexBaseUrl}|${unique.slice().sort().join(",")}`;
  const cached = dexRequestCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const result = new Map<string, DexscreenerPairMetadata>();
  let denied = false;
  for (const chunk of chunkAddresses(unique)) {
    const url = `${dexBaseUrl}/pairs/solana/${chunk.map((a) => encodeURIComponent(a)).join(",")}`;
    const parsed = await requestDexPairs(url, timeoutMs, fetchImpl);
    if (parsed.denied) denied = true;
    for (const [address, meta] of parsed.data) result.set(address, meta);
  }
  // A breaker denial is not a provider result: do not cache the (partial)
  // map it produced or recovery stays shadowed for the request-cache TTL.
  if (!denied) dexRequestCache.set(cacheKey, result, REQUEST_CACHE_TTL_MS);
  return result;
}

async function enrichObservations(
  observations: ReadonlyArray<RaydiumPoolObservation>,
  options: RaydiumFetchOptions,
): Promise<ReadonlyArray<RaydiumPoolObservation>> {
  const metadata = await fetchDexMetadata(
    observations.map((observation) => observation.poolAddress),
    options,
  );
  return observations.map((observation) => {
    const meta = metadata.get(observation.poolAddress);
    return meta === undefined ? observation : applyDexscreenerMetadata(observation, meta);
  });
}

// ─── Public read API ─────────────────────────────────────────────────────────

/**
 * Fetch one Raydium pool by address (read-only). Never throws: an unknown
 * pool, HTTP/parse failure, timeout, or open breaker returns null.
 */
export async function getRaydiumPool(
  poolAddress: string,
  options: RaydiumFetchOptions = {},
): Promise<RaydiumPoolObservation | null> {
  const address = poolAddress.trim();
  if (address.length === 0) return null;
  const apiBaseUrl = resolveApiBaseUrl(options.baseUrl);
  const dexBaseUrl = resolveDexBaseUrl(options.dexBaseUrl);
  const cacheKey = `${apiBaseUrl}|${dexBaseUrl}|${address}`;
  const cached = observationCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const outcome = await poolRequestCache.getOrFetch(
    cacheKey,
    REQUEST_CACHE_TTL_MS,
    async () => {
      const observedAtMs = options.observedAtMs ?? Date.now();
      const url = `${apiBaseUrl}/pools/info/ids?ids=${encodeURIComponent(address)}`;
      const result = await requestRaydiumEnvelope(
        url,
        options.timeoutMs ?? REQUEST_TIMEOUT_MS,
        options.fetchImpl ?? fetch,
      );
      // A breaker denial is not a provider result: never cache it, or a
      // cooldown another request just closed still serves this stale denial.
      if (result.status === "denied") return { data: null, cacheable: false };
      if (result.status === "failed") return { data: null, cacheable: true };
      const parsed = parseRaydiumPoolIdsResponse(result.envelope, observedAtMs);
      if (parsed === null) {
        raydiumBreaker.recordFailure();
        return { data: null, cacheable: true };
      }
      raydiumBreaker.recordSuccess();
      const pool = parsed[0] ?? null;
      if (pool === null) return { data: null, cacheable: true };
      const [enriched] = await enrichObservations([pool], options);
      if (enriched === undefined) return { data: null, cacheable: true };
      observationCache.set(cacheKey, enriched, OBSERVATION_CACHE_TTL_MS);
      return { data: enriched, cacheable: true };
    },
    Date.now(),
    (value) => value.cacheable,
  );
  return outcome.data;
}

/**
 * Fetch the top Raydium pools for the read-only radar/CLI surface. Never
 * throws: any provider failure returns []. Results are cached for 60s and
 * concurrent identical reads are coalesced.
 */
export async function getRaydiumTopPools(
  limit: number,
  options: RaydiumTopPoolsOptions = {},
): Promise<ReadonlyArray<RaydiumPoolObservation>> {
  const pageSize = Math.min(Math.max(Math.trunc(limit), 1), 1_000);
  const poolType = options.poolType ?? "all";
  const sortField = options.sortField ?? "default";
  const apiBaseUrl = resolveApiBaseUrl(options.baseUrl);
  const dexBaseUrl = resolveDexBaseUrl(options.dexBaseUrl);
  const cacheKey = `${apiBaseUrl}|${dexBaseUrl}|${poolType}|${sortField}|${pageSize}`;
  const cached = listCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const outcome = await listRequestCache.getOrFetch(
    cacheKey,
    REQUEST_CACHE_TTL_MS,
    async () => {
      const observedAtMs = options.observedAtMs ?? Date.now();
      const url =
        `${apiBaseUrl}/pools/info/list?poolType=${poolType}&poolSortField=${sortField}` +
        `&sortType=desc&pageSize=${pageSize}&page=1`;
      const result = await requestRaydiumEnvelope(
        url,
        options.timeoutMs ?? REQUEST_TIMEOUT_MS,
        options.fetchImpl ?? fetch,
      );
      if (result.status === "denied") return { data: null, cacheable: false };
      if (result.status === "failed") return { data: null, cacheable: true };
      const parsed = parseRaydiumPoolListResponse(result.envelope, observedAtMs);
      if (parsed === null) {
        raydiumBreaker.recordFailure();
        return { data: null, cacheable: true };
      }
      raydiumBreaker.recordSuccess();
      const enriched = await enrichObservations(parsed, options);
      listCache.set(cacheKey, enriched, OBSERVATION_CACHE_TTL_MS);
      return { data: enriched, cacheable: true };
    },
    Date.now(),
    (value) => value.cacheable,
  );
  return outcome.data ?? [];
}

// ─── Effect service wiring ───────────────────────────────────────────────────

/**
 * Thin live layer for program.ts, symmetric with the other HTTP-backed data
 * services. The module functions, injectable fetch, pacing, cache and breaker
 * live above; this layer only adapts them to the Effect service tag.
 */
export const RaydiumMarketLive = Layer.effect(
  RaydiumMarketService,
  Effect.gen(function* () {
    const config = yield* ConfigService;
    const baseUrl = config.raydiumApiUrl;
    const dexBaseUrl = config.dexscreenerApiUrl;
    return {
      getPool: (poolAddress: string) =>
        failOpenPromise(
          "raydium.pool",
          () => getRaydiumPool(poolAddress, { baseUrl, dexBaseUrl }),
          () => null,
        ),
      getTopPools: (limit: number, poolType?: RaydiumPoolTypeFilter) =>
        failOpenPromise<ReadonlyArray<RaydiumPoolObservation>>(
          "raydium.top-pools",
          () => getRaydiumTopPools(limit, { poolType, baseUrl, dexBaseUrl }),
          () => [],
        ),
    };
  }),
);
