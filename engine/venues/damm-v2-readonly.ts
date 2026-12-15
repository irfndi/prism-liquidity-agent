import { createLogger } from "../logger.js";
import { venueById, venueByProgramId, type VenueCapabilities } from "../venue.js";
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
 * Read-only Meteora DAMM v2 Data API client (M1).
 *
 * Live-verified contract on 2026-12-15:
 *   - GET /pools?page=<n>&page_size=<n> returns
 *     `{ total, pages, current_page, page_size, data: [pool] }`.
 *   - GET /pools/<poolAddress> returns the pool object directly (no envelope);
 *     unknown addresses return HTTP 404 `{ message: "Pool not found: ..." }`.
 *   - Token ordering: `token_x` -> tokenX, `token_y` -> tokenY, with
 *     symbol/decimals/price and explicit `is_verified` /
 *     `freeze_authority_disabled` flags. `is_blacklisted` sits on the pool.
 *   - `tvl`, `volume["24h"]`, `fees["24h"]` are USD. `aprPct` is annualized
 *     from measured 24h fees / TVL; null when inputs are missing or TVL is 0.
 *   - `pool_config.base_fee_pct` is a percentage (0.01 = 0.01% = 1 bps =
 *     100 ppm); dynamic fee state is not folded into `feeRatePpm`.
 *   - The API has no atomic reserve or lp_supply fields (only UI-unit
 *     `token_x_amount`/`token_y_amount`), so `liquidity` is constant-product
 *     with reserves/lpSupply null and explicit warnings; `status`/`locked`
 *     are pool-level unknowns (position lock/vesting lives on position state).
 *   - `statsSource` is `"meteora-datapi"` (never the engine's `"datapi"` tag).
 */

const logger = createLogger("venues/damm-v2-readonly");
const DEFAULT_BASE_URL = "https://damm-v2.datapi.meteora.ag";
const DAMM_V2_PROGRAM_ID = venueById("meteora-damm-v2").programId;

export interface DammV2RequestOptions extends ReadonlyRequestOptions {
  readonly baseUrl?: string;
}

export interface ListDammV2PoolsOptions extends DammV2RequestOptions {
  readonly page?: number;
  readonly pageSize?: number;
}

export interface DammV2PoolListPage {
  readonly pools: ReadonlyArray<VenuePoolSnapshot>;
  readonly nextPage: number | null;
}

interface RawDammV2Token {
  readonly address?: unknown;
  readonly symbol?: unknown;
  readonly decimals?: unknown;
  readonly price?: unknown;
  readonly is_verified?: unknown;
  readonly freeze_authority_disabled?: unknown;
}

interface RawDammV2PoolConfig {
  readonly base_fee_pct?: unknown;
}

interface RawDammV2WindowMap {
  readonly "24h"?: unknown;
}

interface RawDammV2Pool {
  readonly address?: unknown;
  readonly programId?: unknown;
  readonly token_x?: unknown;
  readonly token_y?: unknown;
  readonly tvl?: unknown;
  readonly volume?: unknown;
  readonly fees?: unknown;
  readonly is_blacklisted?: unknown;
  readonly pool_config?: unknown;
}

interface RawDammV2ListEnvelope {
  readonly data?: unknown;
  readonly current_page?: unknown;
  readonly pages?: unknown;
}

interface DammV2Identity {
  readonly venue: VenueCapabilities;
  readonly poolAddress: string;
}

interface DammV2FeeConfig {
  readonly feeBps: number | null;
  readonly feePpm: number | null;
}

interface DammV2ListEnvelope {
  readonly rows: ReadonlyArray<unknown>;
  readonly nextPage: number | null;
}

interface DammV2ListRequest {
  readonly url: string;
}

const DAMM_RESERVE_WARNINGS: ReadonlyArray<string> = [
  "meteora-datapi exposes token_x_amount/token_y_amount in UI units only; atomic reserves left null",
  "meteora-datapi exposes no lp supply; lpSupplyAtomic left null",
];

function parseDammV2Token<T>(raw: T): VenuePoolToken | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the token object shape before field reads.
  const token = raw as RawDammV2Token;
  const mint = readString(token.address);
  if (mint === null) return null;
  return {
    mint,
    symbol: readString(token.symbol),
    decimals: readDecimals(token.decimals),
    priceUsd: readPositiveNumber(token.price),
  };
}

function readTokenFlag<T>(
  token: T,
  key: "is_verified" | "freeze_authority_disabled",
): boolean | null {
  if (!isNonNullObject(token)) return null;
  // SAFETY: The object guard above establishes the token object shape before field reads.
  const parsed = token as RawDammV2Token;
  return readBoolean(parsed[key]);
}

function readDammV2FeeConfig(row: RawDammV2Pool): DammV2FeeConfig {
  if (!isNonNullObject(row.pool_config)) return { feeBps: null, feePpm: null };
  // SAFETY: The object guard above establishes the pool_config shape before field reads.
  const config = row.pool_config as RawDammV2PoolConfig;
  const baseFeePct = readNonNegativeNumber(config.base_fee_pct);
  if (baseFeePct === null || baseFeePct > 100) return { feeBps: null, feePpm: null };
  return {
    feeBps: baseFeePct * 100,
    feePpm: Math.round(baseFeePct * 10_000),
  };
}

function readDammV2Window<T>(raw: T, window: "24h"): number | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the window-map shape before field reads.
  const windowMap = raw as RawDammV2WindowMap;
  return readNonNegativeNumber(windowMap[window]);
}

function buildDammV2Liquidity(feeConfig: DammV2FeeConfig): VenueLiquidityState {
  return {
    kind: "constant-product",
    reserveXAtomic: null,
    reserveYAtomic: null,
    lpSupplyAtomic: null,
    feeBps: feeConfig.feeBps,
    status: null,
    locked: null,
  };
}

function readDammV2Identity(row: RawDammV2Pool): DammV2Identity | null {
  const venue = venueByProgramId(DAMM_V2_PROGRAM_ID);
  if (venue === null || venue.id !== "meteora-damm-v2") return null;
  if (row.programId !== undefined) {
    if (readString(row.programId) !== DAMM_V2_PROGRAM_ID) return null;
  }
  const poolAddress = readString(row.address);
  if (poolAddress === null) return null;
  return { venue, poolAddress };
}

function readDammV2Safety(row: RawDammV2Pool): VenuePoolSafety {
  return {
    blacklisted: readBoolean(row.is_blacklisted),
    verifiedX: readTokenFlag(row.token_x, "is_verified"),
    verifiedY: readTokenFlag(row.token_y, "is_verified"),
    freezeDisabledX: readTokenFlag(row.token_x, "freeze_authority_disabled"),
    freezeDisabledY: readTokenFlag(row.token_y, "freeze_authority_disabled"),
    hasWarning: null,
  };
}

/**
 * Normalize one DAMM v2 Data API pool object. Returns null for malformed
 * payloads or a non-canonical programId.
 */
export function parseDammV2Pool<T>(
  raw: T,
  source: string = "meteora-datapi",
): VenuePoolSnapshot | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The object guard above establishes the pool shape before field reads.
  const row = raw as RawDammV2Pool;
  const identity = readDammV2Identity(row);
  if (identity === null) return null;
  const tokenX = parseDammV2Token(row.token_x);
  const tokenY = parseDammV2Token(row.token_y);
  if (tokenX === null || tokenY === null) return null;

  const tvlUsd = readNonNegativeNumber(row.tvl);
  const volume24hUsd = readDammV2Window(row.volume, "24h");
  const fees24hUsd = readDammV2Window(row.fees, "24h");
  const feeConfig = readDammV2FeeConfig(row);
  return {
    venue: "meteora-damm-v2",
    poolAddress: identity.poolAddress,
    programId: identity.venue.programId,
    tokenX,
    tokenY,
    tvlUsd,
    volume24hUsd,
    fees24hUsd,
    aprPct: feeAprPctFrom24h(fees24hUsd, tvlUsd),
    feeRatePpm: feeConfig.feePpm,
    statsSource: "meteora-datapi",
    safety: readDammV2Safety(row),
    liquidity: buildDammV2Liquidity(feeConfig),
    warnings: DAMM_RESERVE_WARNINGS,
    observedAt: Date.now(),
    source,
  };
}

/** Fetch one DAMM v2 pool by pool address. Never throws; null on failure. */
export async function getDammV2Pool(
  poolAddress: string,
  options?: DammV2RequestOptions,
): Promise<VenuePoolSnapshot | null> {
  const address = readString(poolAddress);
  if (address === null) {
    logger.warn("DAMM v2 pool lookup skipped — invalid pool address");
    return null;
  }
  const baseUrl = resolveBaseUrl(options?.baseUrl, DEFAULT_BASE_URL);
  let url = baseUrl;
  try {
    url = `${baseUrl}/pools/${encodeURIComponent(address)}`;
    const result = await fetchReadonlyJson(url, options);
    if (!result.ok) {
      logger.warn("DAMM v2 API request failed", { pool: address, url, error: result.error });
      return null;
    }
    if (!isNonNullObject(result.body)) {
      logger.warn("DAMM v2 API returned a malformed pool payload", { pool: address, url });
      return null;
    }
    // SAFETY: The object guard above establishes the pool shape before field reads.
    const body = result.body as RawDammV2Pool;
    if (readString(body.address) !== address) {
      logger.warn("DAMM v2 API returned a mismatched pool payload", { pool: address, url });
      return null;
    }
    const snapshot = parseDammV2Pool(body, url);
    if (snapshot === null) {
      logger.warn("DAMM v2 API returned an unparseable pool payload", { pool: address, url });
      return null;
    }
    return snapshot;
  } catch (error) {
    logger.warn("DAMM v2 pool fetch failed", {
      pool: address,
      url,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function isValidPageNumber(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function resolveDammV2ListRequest(options: ListDammV2PoolsOptions): DammV2ListRequest | null {
  const page = options.page ?? 1;
  const pageSize = options.pageSize ?? 20;
  if (!isValidPageNumber(page) || !isValidPageNumber(pageSize)) {
    logger.warn("DAMM v2 pool list skipped — invalid pagination", {
      page: String(page),
      pageSize: String(pageSize),
    });
    return null;
  }
  const baseUrl = resolveBaseUrl(options.baseUrl, DEFAULT_BASE_URL);
  return { url: `${baseUrl}/pools?page=${String(page)}&page_size=${String(pageSize)}` };
}

function nextDammV2Page<T, U>(currentPageRaw: T, pagesRaw: U): number | null {
  const currentPage = readInteger(currentPageRaw);
  const pages = readInteger(pagesRaw);
  if (currentPage === null || pages === null) return null;
  return currentPage >= 1 && currentPage < pages ? currentPage + 1 : null;
}

function readDammV2ListEnvelope<T>(body: T, url: string): DammV2ListEnvelope | null {
  if (!isNonNullObject(body)) {
    logger.warn("DAMM v2 pool list returned a malformed envelope", { url });
    return null;
  }
  // SAFETY: The object guard above establishes the envelope shape before field reads.
  const envelope = body as RawDammV2ListEnvelope;
  if (!Array.isArray(envelope.data)) {
    logger.warn("DAMM v2 pool list returned a malformed data array", { url });
    return null;
  }
  return {
    rows: envelope.data,
    nextPage: nextDammV2Page(envelope.current_page, envelope.pages),
  };
}

function parseDammV2ListRows(
  rows: ReadonlyArray<unknown>,
  url: string,
): VenuePoolSnapshot[] | null {
  const pools: VenuePoolSnapshot[] = [];
  let malformedRows = 0;
  for (const row of rows) {
    const snapshot = parseDammV2Pool(row, url);
    if (snapshot === null) {
      malformedRows += 1;
      continue;
    }
    pools.push(snapshot);
  }
  if (malformedRows > 0) {
    logger.warn("DAMM v2 pool list contained unparseable rows", {
      url,
      malformedRows,
      kept: pools.length,
    });
  }
  if (rows.length > 0 && pools.length === 0) {
    logger.warn("DAMM v2 pool list returned no parseable pools", { url });
    return null;
  }
  return pools;
}

/**
 * Fetch one page from the DAMM v2 Data API list endpoint. Returns null on
 * request/envelope failure; malformed rows are skipped and logged.
 */
export async function listDammV2Pools(
  options: ListDammV2PoolsOptions = {},
): Promise<DammV2PoolListPage | null> {
  const request = resolveDammV2ListRequest(options);
  if (request === null) return null;
  const { url } = request;
  try {
    const result = await fetchReadonlyJson(url, options);
    if (!result.ok) {
      logger.warn("DAMM v2 pool list request failed", { url, error: result.error });
      return null;
    }
    const envelope = readDammV2ListEnvelope(result.body, url);
    if (envelope === null) return null;
    const pools = parseDammV2ListRows(envelope.rows, url);
    if (pools === null) return null;
    return { pools, nextPage: envelope.nextPage };
  } catch (error) {
    logger.warn("DAMM v2 pool list fetch failed", {
      url,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
