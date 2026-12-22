import { createLogger } from "../logger.js";
import { venueByProgramId, type VenueCapabilities, type VenueId } from "../venue.js";
import type {
  VenueLiquidityState,
  VenuePoolSafety,
  VenuePoolSnapshot,
  VenuePoolToken,
} from "../venue-model.js";
import {
  fetchReadonlyJson,
  isNonNullObject,
  readDecimals,
  readInteger,
  readNonNegativeNumber,
  readPositiveNumber,
  readString,
  resolveBaseUrl,
  type ReadonlyRequestOptions,
} from "./readonly-http.js";

/**
 * Read-only Raydium API v3 client (M1).
 *
 * Live-verified contract on 2026-12-15:
 *   - GET /pools/info/ids?ids=<poolId> returns `{ success, data: [pool] }`.
 *   - GET /pools/info/list-v2?sortField=liquidity&sortType=desc&size=<n>
 *     returns `{ success, data: { data: [...], nextPageId } }`.
 *   - `poolType=all` is REJECTED by list-v2; omitting `poolType` returns all
 *     types (matching the official SDK), while `Standard` / `Concentrated` are
 *     accepted enum values.
 *   - Both AMM v4 and CPMM rows have `type: "Standard"` and are distinguished
 *     by `programId`; CLMM rows have `type: "Concentrated"`. Venue identity is
 *     resolved from `programId` through `venueByProgramId` (unknown -> null).
 *   - Token ordering: `mintA` -> tokenX, `mintB` -> tokenY (docs describe the
 *     list-v2 fields as `mint1`/`mint2`; both shapes are accepted, A first).
 *   - Top-level `price` is the tokenA-in-tokenB exchange rate, NOT a USD token
 *     price, so `priceUsd` is only read from an explicit per-mint `price` field.
 *   - `feeRate` is a decimal fraction (0.0025 = 0.25% = 2500 ppm); when absent
 *     the CLMM/CPMM config `tradeFeeRate` is already integer ppm.
 *   - `day.volume` / `day.volumeFee` are USD; `day.feeApr` / `day.apr` are
 *     annualized fee APR percentages.
 *   - The API exposes no atomic reserves/lp_supply for constant-product pools
 *     and no current tick/sqrtPrice for CLMM, so `liquidity` is `unknown` with
 *     a reason pointing at the required on-chain read. No safety metadata is
 *     carried, so every safety field stays null.
 */

const logger = createLogger("venues/raydium-readonly");
const DEFAULT_BASE_URL = "https://api-v3.raydium.io";
const RAYDIUM_VENUE_IDS: ReadonlySet<VenueId> = new Set<VenueId>([
  "raydium-amm-v4",
  "raydium-cpmm",
  "raydium-clmm",
]);

interface RaydiumRequestOptions extends ReadonlyRequestOptions {
  readonly baseUrl?: string;
}

interface RawRaydiumToken {
  readonly address?: unknown;
  readonly mint?: unknown;
  readonly symbol?: unknown;
  readonly decimals?: unknown;
  readonly price?: unknown;
}

interface RawRaydiumDay {
  readonly volume?: unknown;
  readonly volumeFee?: unknown;
  readonly fees?: unknown;
  readonly apr?: unknown;
  readonly feeApr?: unknown;
}

interface RawRaydiumConfig {
  readonly tickSpacing?: unknown;
  readonly tradeFeeRate?: unknown;
}

interface RawRaydiumPoolRow {
  readonly id?: unknown;
  readonly programId?: unknown;
  readonly mintA?: unknown;
  readonly mintB?: unknown;
  readonly mint1?: unknown;
  readonly mint2?: unknown;
  readonly tvl?: unknown;
  readonly feeRate?: unknown;
  readonly day?: unknown;
  readonly config?: unknown;
  readonly apr24h?: unknown;
}

interface RawRaydiumEnvelope {
  readonly success?: unknown;
  readonly msg?: unknown;
  readonly data?: unknown;
}

interface RaydiumIdentity {
  readonly poolAddress: string;
  readonly venue: VenueCapabilities;
}

interface RaydiumTokenPair {
  readonly tokenX: VenuePoolToken;
  readonly tokenY: VenuePoolToken;
}

interface RaydiumDayMetrics {
  readonly volume24hUsd: number | null;
  readonly fees24hUsd: number | null;
  readonly aprPct: number | null;
}

interface RaydiumSuccessData {
  readonly data: unknown;
}

const UNKNOWN_SAFETY: VenuePoolSafety = {
  blacklisted: null,
  verifiedX: null,
  verifiedY: null,
  freezeDisabledX: null,
  freezeDisabledY: null,
  hasWarning: null,
};

function parseRaydiumToken<T>(raw: T): VenuePoolToken | null {
  if (Object.prototype.toString.call(raw) === "[object String]") {
    const mint = readString(raw);
    return mint === null ? null : { mint, symbol: null, decimals: null, priceUsd: null };
  }
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the token object shape before field reads.
  const token = raw as RawRaydiumToken;
  const mint = readString(token.address) ?? readString(token.mint);
  if (mint === null) return null;
  return {
    mint,
    symbol: readString(token.symbol),
    decimals: readDecimals(token.decimals),
    priceUsd: readPositiveNumber(token.price),
  };
}

function readRaydiumIdentity(row: RawRaydiumPoolRow): RaydiumIdentity | null {
  const poolAddress = readString(row.id);
  const programId = readString(row.programId);
  if (poolAddress === null || programId === null) return null;
  const venue = venueByProgramId(programId);
  if (venue === null || !RAYDIUM_VENUE_IDS.has(venue.id)) return null;
  return { poolAddress, venue };
}

function readRaydiumTokens(row: RawRaydiumPoolRow): RaydiumTokenPair | null {
  const tokenX = parseRaydiumToken(row.mintA) ?? parseRaydiumToken(row.mint1);
  const tokenY = parseRaydiumToken(row.mintB) ?? parseRaydiumToken(row.mint2);
  if (tokenX === null || tokenY === null) return null;
  return { tokenX, tokenY };
}

function readRaydiumFeePpm(row: RawRaydiumPoolRow): number | null {
  const feeRate = readNonNegativeNumber(row.feeRate);
  if (feeRate !== null) {
    if (feeRate > 1) return null;
    return Math.round(feeRate * 1_000_000);
  }
  if (!isNonNullObject(row.config)) return null;
  // SAFETY: The object guard above establishes the config object shape before field reads.
  const config = row.config as RawRaydiumConfig;
  const tradeFeeRate = readNonNegativeNumber(config.tradeFeeRate);
  return tradeFeeRate === null || tradeFeeRate > 1_000_000 ? null : Math.round(tradeFeeRate);
}

function readRaydiumDay(row: RawRaydiumPoolRow): RaydiumDayMetrics {
  if (!isNonNullObject(row.day)) {
    return {
      volume24hUsd: null,
      fees24hUsd: null,
      aprPct: readNonNegativeNumber(row.apr24h),
    };
  }
  // SAFETY: The object guard above establishes the day metrics shape before field reads.
  const day = row.day as RawRaydiumDay;
  return {
    volume24hUsd: readNonNegativeNumber(day.volume),
    fees24hUsd: readNonNegativeNumber(day.volumeFee) ?? readNonNegativeNumber(day.fees),
    aprPct:
      readNonNegativeNumber(day.feeApr) ??
      readNonNegativeNumber(day.apr) ??
      readNonNegativeNumber(row.apr24h),
  };
}

function buildRaydiumLiquidity(
  venue: VenueCapabilities,
  row: RawRaydiumPoolRow,
): VenueLiquidityState {
  if (venue.id !== "raydium-clmm") {
    return {
      kind: "unknown",
      reason:
        "raydium-api-v3 exposes no atomic reserves/lp_supply for constant-product pools; on-chain read required",
    };
  }
  if (!isNonNullObject(row.config)) {
    return {
      kind: "unknown",
      reason: "raydium-api-v3 exposes no CLMM currentTick/sqrtPrice; on-chain read required",
    };
  }
  // SAFETY: The object guard above establishes the config object shape before field reads.
  const config = row.config as RawRaydiumConfig;
  const tickSpacing = readInteger(config.tickSpacing);
  return {
    kind: "unknown",
    reason:
      tickSpacing !== null
        ? `raydium-api-v3 exposes no CLMM currentTick/sqrtPrice (config.tickSpacing=${tickSpacing}); on-chain read required`
        : "raydium-api-v3 exposes no CLMM currentTick/sqrtPrice; on-chain read required",
  };
}

/**
 * Normalize one Raydium API v3 pool row. Returns null for malformed rows or
 * unknown program IDs (fail-closed).
 */
export function parseRaydiumPool<T>(
  raw: T,
  source: string = "raydium-api-v3",
): VenuePoolSnapshot | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the pool row shape before field reads.
  const row = raw as RawRaydiumPoolRow;
  const identity = readRaydiumIdentity(row);
  if (identity === null) return null;
  const tokens = readRaydiumTokens(row);
  if (tokens === null) return null;
  const day = readRaydiumDay(row);
  return {
    venue: identity.venue.id,
    poolAddress: identity.poolAddress,
    programId: identity.venue.programId,
    tokenX: tokens.tokenX,
    tokenY: tokens.tokenY,
    tvlUsd: readNonNegativeNumber(row.tvl),
    volume24hUsd: day.volume24hUsd,
    fees24hUsd: day.fees24hUsd,
    aprPct: day.aprPct,
    feeRatePpm: readRaydiumFeePpm(row),
    statsSource: "raydium-api-v3",
    safety: UNKNOWN_SAFETY,
    liquidity: buildRaydiumLiquidity(identity.venue, row),
    warnings: [],
    observedAt: Date.now(),
    source,
  };
}

function readRaydiumSuccessData<T>(body: T, pool: string, url: string): RaydiumSuccessData | null {
  if (!isNonNullObject(body)) {
    logger.warn("Raydium API returned a malformed envelope", { pool, url });
    return null;
  }
  // SAFETY: The object guard above establishes the envelope shape before field reads.
  const envelope = body as RawRaydiumEnvelope;
  if (envelope.success !== true) {
    logger.warn("Raydium API returned an unsuccessful envelope", {
      pool,
      url,
      msg: readString(envelope.msg) ?? "unknown",
    });
    return null;
  }
  return { data: envelope.data };
}

function findRaydiumRow<T>(rows: ReadonlyArray<T>, address: string): RawRaydiumPoolRow | null {
  for (const entry of rows) {
    if (!isNonNullObject(entry)) continue;
    // SAFETY: The object guard above establishes a candidate pool row before field reads.
    const row = entry as RawRaydiumPoolRow;
    if (readString(row.id) === address) return row;
  }
  return null;
}

/** Fetch one Raydium pool by its pool state address. Never throws; null on failure. */
export async function getRaydiumPool(
  poolAddress: string,
  options?: RaydiumRequestOptions,
): Promise<VenuePoolSnapshot | null> {
  const address = readString(poolAddress);
  if (address === null) {
    logger.warn("Raydium pool lookup skipped — invalid pool address");
    return null;
  }
  const baseUrl = resolveBaseUrl(options?.baseUrl, DEFAULT_BASE_URL);
  let url = baseUrl;
  try {
    url = `${baseUrl}/pools/info/ids?ids=${encodeURIComponent(address)}`;
    const result = await fetchReadonlyJson(url, options);
    if (!result.ok) {
      logger.warn("Raydium API request failed", { pool: address, url, error: result.error });
      return null;
    }
    const successData = readRaydiumSuccessData(result.body, address, url);
    if (successData === null) return null;
    const data = successData.data;
    if (!Array.isArray(data)) {
      logger.warn("Raydium API returned a malformed data payload", { pool: address, url });
      return null;
    }
    const rows: ReadonlyArray<unknown> = data;
    const row = findRaydiumRow(rows, address);
    if (row === null) {
      logger.warn("Raydium API returned no matching pool", { pool: address, url });
      return null;
    }
    const snapshot = parseRaydiumPool(row, url);
    if (snapshot === null) {
      logger.warn("Raydium API returned an unparseable pool payload", { pool: address, url });
      return null;
    }
    return snapshot;
  } catch (error) {
    logger.warn("Raydium pool fetch failed", {
      pool: address,
      url,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
