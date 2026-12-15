import { createLogger } from "../logger.js";
import { venueById, venueByProgramId } from "../venue.js";
import type {
  VenueLiquidityState,
  VenuePoolSafety,
  VenuePoolSnapshot,
  VenuePoolToken,
} from "../venue-model.js";
import {
  feeAprPctFrom24h,
  fetchReadonlyJson,
  isNonNullObject,
  readAtomicString,
  readBoolean,
  readDecimals,
  readInteger,
  readNonNegativeNumber,
  readPositiveNumber,
  readString,
  resolveBaseUrl,
  type ReadonlyRequestOptions,
} from "./readonly-http.js";

/**
 * Read-only Orca Whirlpool API v2 client (M1).
 *
 * Live-verified contract on 2026-12-15:
 *   - GET /v2/solana/pools?addresses=<poolId>&stats=24h,7d returns
 *     `{ data: [PublicWhirlpool], meta }`; a missing/unknown pool yields an
 *     empty `data` array (fail-closed -> null).
 *   - Token ordering: `tokenMintA`/`tokenA` -> tokenX, `tokenMintB`/`tokenB` ->
 *     tokenY. Top-level `price` is tokenB per tokenA (not a USD token price).
 *   - `feeRate` is hundredths of a basis point (1e-6 fraction), i.e. already
 *     parts-per-million: Orca's docs state feeRate 100 = 0.01% (1 bps) and
 *     feeRate 3000 = 0.30%. It maps directly to `feeRatePpm`.
 *   - `sqrtPrice` is a Q64.64 decimal string and `liquidity` is the active
 *     in-range liquidity decimal string; `tickSpacing` and `tickCurrentIndex`
 *     are required for `kind: "ticks"`.
 *   - `tvlUsdc` and 24h `stats.24h.volume`/`fees` are numeric strings in USD.
 *     `aprPct` is annualized from measured 24h fees / TVL; null if unavailable.
 *   - `hasWarning` maps to `safety.hasWarning`. `blocked` (when present) is
 *     surfaced only as a warning string — it is not treated as a Meteora
 *     blacklist/verified/freeze verdict. All other safety fields stay null.
 */

const logger = createLogger("venues/orca-readonly");
const DEFAULT_BASE_URL = "https://api.orca.so";
const ORCA_WHIRLPOOL_PROGRAM_ID = venueById("orca-whirlpool").programId;

export interface OrcaRequestOptions extends ReadonlyRequestOptions {
  readonly baseUrl?: string;
}

interface RawOrcaToken {
  readonly address?: unknown;
  readonly symbol?: unknown;
  readonly decimals?: unknown;
  readonly price?: unknown;
}

interface RawOrcaStatsWindow {
  readonly volume?: unknown;
  readonly fees?: unknown;
}

interface RawOrcaStats {
  readonly "24h"?: unknown;
}

interface RawOrcaPool {
  readonly address?: unknown;
  readonly tokenMintA?: unknown;
  readonly tokenMintB?: unknown;
  readonly tokenA?: unknown;
  readonly tokenB?: unknown;
  readonly tvlUsdc?: unknown;
  readonly feeRate?: unknown;
  readonly tickSpacing?: unknown;
  readonly tickCurrentIndex?: unknown;
  readonly sqrtPrice?: unknown;
  readonly liquidity?: unknown;
  readonly hasWarning?: unknown;
  readonly blocked?: unknown;
  readonly adaptiveFeeEnabled?: unknown;
  readonly stats?: unknown;
}

interface RawOrcaEnvelope {
  readonly data?: unknown;
}

interface OrcaIdentity {
  readonly poolAddress: string;
  readonly mintA: string;
  readonly mintB: string;
}

interface OrcaStats {
  readonly volume24hUsd: number | null;
  readonly fees24hUsd: number | null;
}

const UNKNOWN_TOKEN_FIELDS: Omit<VenuePoolToken, "mint"> = {
  symbol: null,
  decimals: null,
  priceUsd: null,
};

function parseTokenFields<T>(mint: string, raw: T): VenuePoolToken {
  if (!isNonNullObject(raw)) return { mint, ...UNKNOWN_TOKEN_FIELDS };
  // SAFETY: The object guard above establishes the token object shape before field reads.
  const token = raw as RawOrcaToken;
  const tokenAddress = readString(token.address);
  if (tokenAddress !== null && tokenAddress !== mint) {
    return { mint, ...UNKNOWN_TOKEN_FIELDS };
  }
  return {
    mint,
    symbol: readString(token.symbol),
    decimals: readDecimals(token.decimals),
    priceUsd: readPositiveNumber(token.price),
  };
}

function readOrcaStats(row: RawOrcaPool): OrcaStats {
  if (!isNonNullObject(row.stats)) return { volume24hUsd: null, fees24hUsd: null };
  // SAFETY: The object guard above establishes the stats object shape before field reads.
  const stats = row.stats as RawOrcaStats;
  if (!isNonNullObject(stats["24h"])) return { volume24hUsd: null, fees24hUsd: null };
  // SAFETY: The object guard above establishes the 24h stats shape before field reads.
  const day = stats["24h"] as RawOrcaStatsWindow;
  return {
    volume24hUsd: readNonNegativeNumber(day.volume),
    fees24hUsd: readNonNegativeNumber(day.fees),
  };
}

function parseOrcaLiquidity(row: RawOrcaPool, feeTierPpm: number | null): VenueLiquidityState {
  const tickSpacing = readInteger(row.tickSpacing);
  const currentTick = readInteger(row.tickCurrentIndex);
  if (tickSpacing === null || tickSpacing <= 0 || currentTick === null) {
    return {
      kind: "unknown",
      reason: "orca-api-v2 payload missing valid tickSpacing/tickCurrentIndex",
    };
  }
  return {
    kind: "ticks",
    currentTick,
    tickSpacing,
    sqrtPriceX64: readAtomicString(row.sqrtPrice),
    activeLiquidity: readAtomicString(row.liquidity),
    feeTierPpm,
    adaptiveFee: readBoolean(row.adaptiveFeeEnabled),
  };
}

function readOrcaIdentity(row: RawOrcaPool): OrcaIdentity | null {
  const venue = venueByProgramId(ORCA_WHIRLPOOL_PROGRAM_ID);
  if (venue === null || venue.id !== "orca-whirlpool") return null;
  const poolAddress = readString(row.address);
  const mintA = readString(row.tokenMintA);
  const mintB = readString(row.tokenMintB);
  if (poolAddress === null || mintA === null || mintB === null) return null;
  return { poolAddress, mintA, mintB };
}

function readOrcaFeeTier(row: RawOrcaPool): number | null {
  const rawFeeRate = readInteger(row.feeRate);
  return rawFeeRate !== null && rawFeeRate >= 0 && rawFeeRate <= 1_000_000 ? rawFeeRate : null;
}

function readOrcaSafety(row: RawOrcaPool): VenuePoolSafety {
  return {
    blacklisted: null,
    verifiedX: null,
    verifiedY: null,
    freezeDisabledX: null,
    freezeDisabledY: null,
    hasWarning: readBoolean(row.hasWarning),
  };
}

function readOrcaWarnings(row: RawOrcaPool): ReadonlyArray<string> {
  return readBoolean(row.blocked) === true ? ["orca-api-v2 reports blocked=true"] : [];
}

/**
 * Normalize one Orca PublicWhirlpool object. Returns null when identity
 * (address/mints) is missing or malformed.
 */
export function parseOrcaPool<T>(raw: T, source: string = "orca-api-v2"): VenuePoolSnapshot | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the pool shape before field reads.
  const row = raw as RawOrcaPool;
  const identity = readOrcaIdentity(row);
  if (identity === null) return null;

  const venue = venueByProgramId(ORCA_WHIRLPOOL_PROGRAM_ID);
  if (venue === null) return null;
  const stats = readOrcaStats(row);
  const tvlUsd = readNonNegativeNumber(row.tvlUsdc);
  const feeTierPpm = readOrcaFeeTier(row);
  return {
    venue: "orca-whirlpool",
    poolAddress: identity.poolAddress,
    programId: venue.programId,
    tokenX: parseTokenFields(identity.mintA, row.tokenA),
    tokenY: parseTokenFields(identity.mintB, row.tokenB),
    tvlUsd,
    volume24hUsd: stats.volume24hUsd,
    fees24hUsd: stats.fees24hUsd,
    aprPct: feeAprPctFrom24h(stats.fees24hUsd, tvlUsd),
    feeRatePpm: feeTierPpm,
    statsSource: "orca-api-v2",
    safety: readOrcaSafety(row),
    liquidity: parseOrcaLiquidity(row, feeTierPpm),
    warnings: readOrcaWarnings(row),
    observedAt: Date.now(),
    source,
  };
}

function readOrcaRow<T>(body: T, pool: string, url: string): RawOrcaPool | null {
  if (!isNonNullObject(body)) {
    logger.warn("Orca API returned a malformed envelope", { pool, url });
    return null;
  }
  // SAFETY: The object guard above establishes the envelope shape before field reads.
  const envelope = body as RawOrcaEnvelope;
  if (!Array.isArray(envelope.data)) {
    logger.warn("Orca API returned a malformed data array", { pool, url });
    return null;
  }
  const rows: ReadonlyArray<unknown> = envelope.data;
  for (const entry of rows) {
    if (!isNonNullObject(entry)) continue;
    // SAFETY: The object guard above establishes a candidate pool row before field reads.
    const row = entry as RawOrcaPool;
    if (readString(row.address) === pool) return row;
  }
  logger.warn("Orca API returned no matching pool", { pool, url });
  return null;
}

/**
 * Parse a pool-list response (`{ data: [PublicWhirlpool, ...] }`). Malformed
 * rows are dropped individually; a malformed envelope returns null so the
 * caller fails open to []. Each row is normalized by `parseOrcaPool`.
 */
export function parseOrcaPoolListResponse<T>(
  raw: T,
  source: string = "orca-api-v2",
): ReadonlyArray<VenuePoolSnapshot> | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the envelope shape before field reads.
  const envelope = raw as RawOrcaEnvelope;
  if (!Array.isArray(envelope.data)) return null;
  const rows: ReadonlyArray<unknown> = envelope.data;
  const pools: VenuePoolSnapshot[] = [];
  for (const entry of rows) {
    const parsed = parseOrcaPool(entry, source);
    if (parsed !== null) pools.push(parsed);
  }
  return pools;
}

/**
 * Fetch Orca Whirlpools from the list endpoint (no `addresses` filter).
 * Never throws; [] on any failure. The list contract is best-effort: the
 * paper lane also supports explicit configured pools via `getOrcaPool`, and
 * an unparseable list response simply yields no candidates (fail-open).
 */
export async function getOrcaTopPools(
  limit: number,
  options?: OrcaRequestOptions,
): Promise<ReadonlyArray<VenuePoolSnapshot>> {
  const bounded = Math.min(Math.max(Math.trunc(limit), 1), 1_000);
  const baseUrl = resolveBaseUrl(options?.baseUrl, DEFAULT_BASE_URL);
  try {
    const url = `${baseUrl}/v2/solana/pools?stats=24h,7d`;
    const result = await fetchReadonlyJson(url, options);
    if (!result.ok) {
      logger.warn("Orca list request failed", { url, error: result.error });
      return [];
    }
    const pools = parseOrcaPoolListResponse(result.body, url);
    if (pools === null) {
      logger.warn("Orca API returned a malformed list payload", { url });
      return [];
    }
    return pools.slice(0, bounded);
  } catch (error) {
    logger.warn("Orca top-pools fetch failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/** Fetch one Orca Whirlpool by pool address. Never throws; null on failure. */
export async function getOrcaPool(
  poolAddress: string,
  options?: OrcaRequestOptions,
): Promise<VenuePoolSnapshot | null> {
  const address = readString(poolAddress);
  if (address === null) {
    logger.warn("Orca pool lookup skipped — invalid pool address");
    return null;
  }
  const baseUrl = resolveBaseUrl(options?.baseUrl, DEFAULT_BASE_URL);
  let url = baseUrl;
  try {
    url = `${baseUrl}/v2/solana/pools?addresses=${encodeURIComponent(address)}&stats=24h,7d`;
    const result = await fetchReadonlyJson(url, options);
    if (!result.ok) {
      logger.warn("Orca API request failed", { pool: address, url, error: result.error });
      return null;
    }
    const row = readOrcaRow(result.body, address, url);
    if (row === null) return null;
    const snapshot = parseOrcaPool(row, url);
    if (snapshot === null) {
      logger.warn("Orca API returned an unparseable pool payload", { pool: address, url });
      return null;
    }
    return snapshot;
  } catch (error) {
    logger.warn("Orca pool fetch failed", {
      pool: address,
      url,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
