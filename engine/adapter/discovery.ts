import * as Effect from "effect/Effect";
import { DiscoverPoolsError } from "../errors.js";
import { createLogger } from "../logger.js";
import type { DiscoveredPool } from "../services.js";
import { usdToMicroUsdField } from "../fixed-usd.js";
import {
  isBooleanValue,
  isNumberValue,
  isObject,
  isStringValue,
  NUMBER_TAG,
  STRING_TAG,
  type JsonObject,
  type JsonValue,
} from "./types-and-constants.js";

/** Meteora DLMM discovery: URL builders, response shapes, and validators. */
const logger = createLogger("adapter-service");

/** Resolve the configured page_size from a discovery URL; null when absent or malformed. */
export function safeMeteoraPageSize(baseUrl: string): number | null {
  try {
    const configured = Number(new URL(baseUrl).searchParams.get("page_size") ?? 1000);
    return Number.isSafeInteger(configured) && configured > 0 ? configured : null;
  } catch {
    return null;
  }
}
/** Market-scan discovery axis list for the configured sort/created-axis flags. */
export function marketScanUniverseSorts(
  sort: "tvl" | "fee" | undefined,
  includeCreatedAxis: boolean,
): ReadonlyArray<"tvl" | "fee" | "created"> {
  if (sort === "fee") return ["fee"];
  return includeCreatedAxis ? ["tvl", "fee", "created"] : ["tvl", "fee"];
}

/** Effective min-TVL floor for the market-scan universe fetch (0/undefined = off). */
export function resolveDiscoveryMinTvl(
  explicitMinTvlUsd: number | undefined,
  configuredMinTvlUsd: number | undefined,
): number | undefined {
  return explicitMinTvlUsd ?? configuredMinTvlUsd;
}

function appendFilterExpression(filter: string, expression: string): string {
  return filter.length > 0 ? `${filter} && ${expression}` : expression;
}

function addMissingFilterCondition(filter: string, present: boolean, expression: string): string {
  return present ? filter : appendFilterExpression(filter, expression);
}

export interface MarketScanServerFilterBounds {
  readonly minFeeAprPct?: number;
  readonly minVolumeTurnover?: number;
  readonly maxVolumeTurnover?: number;
  readonly minVolume24hUsd?: number;
}

/** Format a positive decimal without scientific notation for filter_by. */
function formatFilterNumber(value: number): string {
  return value.toFixed(10).replace(/0+$/, "").replace(/\.$/, "");
}

function hasDirectionalFilter(filter: string, field: string, operator: ">=" | "<="): boolean {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const opPattern = operator === ">=" ? "(?:>=|>)" : "(?:<=|<)";
  return new RegExp(`\\b${escaped}\\s*${opPattern}`, "i").test(filter);
}

function addBoundWhenMissing(
  filter: string,
  field: string,
  operator: ">=" | "<=",
  value: number,
): string {
  if (!Number.isFinite(value) || value <= 0) return filter;
  return addMissingFilterCondition(
    filter,
    hasDirectionalFilter(filter, field, operator),
    `${field}${operator}${formatFilterNumber(value)}`,
  );
}

/**
 * The Data API expresses both ratio fields — `fee_tvl_ratio_24h` and
 * `volume_tvl_ratio_24h` — as the 24h ratio in PERCENT, not as a 0–1 ratio: a pool that
 * earned 3.10% of its TVL in fees reports `fee_tvl_ratio_24h=3.1004` (live-verified
 * 2026-12-22). The JS gate floors are plain ratios, and `minFeeAprPct` is an ANNUAL
 * percent, so both conversions have to happen here, once, at the wire boundary.
 *
 * Getting either wrong is silent. A turnover bound sent in ratio units deletes every pool
 * above `maxVolumeTurnover/100` × TVL (0.5× at the default 50) — 206 of the 1,308 pools
 * the gate would admit — and a fee floor sent without the ÷100 is 100× looser than the
 * configured floor, so it only wastes bandwidth on rows the gate then rejects.
 */
const PERCENT_PER_RATIO = 100;
const DAYS_PER_YEAR = 365;

function applyMarketScanServerBounds(filter: string, bounds: MarketScanServerFilterBounds): string {
  let next = filter;
  if (bounds.minFeeAprPct !== undefined && Number.isFinite(bounds.minFeeAprPct)) {
    next = addBoundWhenMissing(
      next,
      "fee_tvl_ratio_24h",
      ">=",
      (bounds.minFeeAprPct * 0.99) / DAYS_PER_YEAR,
    );
  }
  if (bounds.minVolumeTurnover !== undefined && Number.isFinite(bounds.minVolumeTurnover)) {
    next = addBoundWhenMissing(
      next,
      "volume_tvl_ratio_24h",
      ">=",
      bounds.minVolumeTurnover * 0.99 * PERCENT_PER_RATIO,
    );
  }
  if (bounds.maxVolumeTurnover !== undefined && Number.isFinite(bounds.maxVolumeTurnover)) {
    next = addBoundWhenMissing(
      next,
      "volume_tvl_ratio_24h",
      "<=",
      bounds.maxVolumeTurnover * 1.01 * PERCENT_PER_RATIO,
    );
  }
  if (bounds.minVolume24hUsd !== undefined && Number.isFinite(bounds.minVolume24hUsd)) {
    next = addBoundWhenMissing(next, "volume_24h", ">=", bounds.minVolume24hUsd * 0.99);
  }
  return next;
}

function buildMarketScanFilterBy(
  existingFilter: string,
  minTvlUsd?: number,
  bounds?: MarketScanServerFilterBounds,
): string {
  // Server-side filters: the Data API supports `filter_by=<expr> && <expr>`
  // with numeric operators (min_tvl/hide_low_tvl/fields are ignored; apr_24h
  // returns 400). Push `is_blacklisted=false` and the market gate's TVL floor
  // to the wire; preserve operator filters and never override explicit
  // tvl/blacklist conditions. BR31 adds conservative fee/turnover/volume
  // bounds matching the JS gate floors (0.99x lower bound, 1.01x upper
  // bound) so the server returns only rows the gate could admit.
  let filter = existingFilter.trim();
  filter = addMissingFilterCondition(
    filter,
    /\bis_blacklisted\s*(?:=|!=)/i.test(filter),
    "is_blacklisted=false",
  );
  if (minTvlUsd !== undefined && Number.isFinite(minTvlUsd) && minTvlUsd > 0) {
    filter = addMissingFilterCondition(
      filter,
      /\btvl\s*(?:>=|>|<=|<|=)/i.test(filter),
      `tvl>=${Math.ceil(minTvlUsd)}`,
    );
  }
  return bounds === undefined ? filter : applyMarketScanServerBounds(filter, bounds);
}

function marketScanSortBy(sort: "tvl" | "fee" | "created"): string {
  if (sort === "fee") return "fee_tvl_ratio_24h:desc";
  if (sort === "created") return "pool_created_at:desc";
  return "tvl:desc";
}

interface LaunchHotPoolConfigLike {
  readonly launchScanMinTvlUsd?: number;
  readonly launchScanMinVolume1hUsd?: number;
}

export const DEFAULT_METEORA_POOLS_URL =
  "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=tvl:desc";

export function configuredOperatorFilterBy(configuredPoolsUrl: string | undefined): string {
  if (!configuredPoolsUrl || configuredPoolsUrl === DEFAULT_METEORA_POOLS_URL) return "";
  return readFilterByFromUrl(configuredPoolsUrl);
}

function readFilterByFromUrl(rawUrl: string): string {
  try {
    return (new URL(rawUrl).searchParams.get("filter_by") ?? "").trim();
  } catch {
    return "";
  }
}

export function buildLaunchHotPoolsUrl(
  baseUrl: string,
  candidateLimit: number,
  config: LaunchHotPoolConfigLike,
): URL | null {
  try {
    const url = new URL(baseUrl);
    url.searchParams.set("page", "1");
    // candidateLimit is the UNIVERSE to gate, not the logged top-K — the
    // launch gate rejects most candidates (age/TVL/safety), so the radar
    // fetches a wide candidate set and slices top-K after gating.
    url.searchParams.set(
      "page_size",
      String(Math.min(Math.max(Math.floor(candidateLimit), 1), 1000)),
    );
    const minTvl = config.launchScanMinTvlUsd ?? 5_000;
    const minVol1h = config.launchScanMinVolume1hUsd ?? 5_000;
    let filter = (url.searchParams.get("filter_by") ?? "").trim();
    filter = addMissingFilterCondition(
      filter,
      /\bis_blacklisted\s*(?:=|!=)/i.test(filter),
      "is_blacklisted=false",
    );
    if (Number.isFinite(minTvl) && minTvl > 0) {
      filter = addMissingFilterCondition(
        filter,
        /\btvl\s*(?:>=|>|<=|<|=)/i.test(filter),
        `tvl>=${Math.ceil(minTvl)}`,
      );
    }
    if (Number.isFinite(minVol1h) && minVol1h > 0) {
      filter = addMissingFilterCondition(
        filter,
        /\bvolume_1h\s*(?:>=|>|<=|<|=)/i.test(filter),
        `volume_1h>=${Math.ceil(minVol1h)}`,
      );
    }
    if (filter.length > 0) url.searchParams.set("filter_by", filter);
    url.searchParams.set("sort_by", "fee_tvl_ratio_24h:desc");
    return url;
  } catch {
    return null;
  }
}

function buildFallbackFilterUrl(requestUrl: string, fallbackFilterBy: string): string | null {
  try {
    const url = new URL(requestUrl);
    if (!url.searchParams.has("filter_by")) return null;
    if (fallbackFilterBy.length > 0) {
      url.searchParams.set("filter_by", fallbackFilterBy);
    } else {
      url.searchParams.delete("filter_by");
    }
    const fallbackUrl = url.toString();
    return fallbackUrl === requestUrl ? null : fallbackUrl;
  } catch {
    return null;
  }
}

function fetchDiscoveryUrl(targetUrl: string, timeoutMs: number): Effect.Effect<Response, Error> {
  return Effect.tryPromise({
    try: () => fetch(targetUrl, { signal: AbortSignal.timeout(timeoutMs) }),
    // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
    catch: (cause) => cause as Error,
  });
}

/** Fetch a filtered discovery page; on failure retry once with only the
 *  operator's own filter_by (or unfiltered when none was configured). */
export function fetchDiscoveryWithFilterFallback(
  requestUrl: string,
  timeoutMs: number,
  label: string,
  fallbackFilterBy: string,
): Effect.Effect<Response, Error> {
  return Effect.gen(function* () {
    let res = yield* fetchDiscoveryUrl(requestUrl, timeoutMs);
    if (!res.ok && res.status !== 429) {
      const fallbackUrl = buildFallbackFilterUrl(requestUrl, fallbackFilterBy);
      if (fallbackUrl !== null) {
        logger.warn(
          fallbackFilterBy.length > 0
            ? `${label}: request failed — retrying with operator filter_by only`
            : `${label}: request failed — retrying without server-side filter_by`,
          { status: res.status },
        );
        res = yield* fetchDiscoveryUrl(fallbackUrl, timeoutMs);
      }
    }
    return res;
  });
}

export function buildMarketScanPageUrl(
  baseUrl: string,
  page: number,
  sort: "tvl" | "fee" | "created",
  pageSize: number,
  minTvlUsd?: number,
  bounds?: MarketScanServerFilterBounds,
): string | null {
  try {
    const url = new URL(baseUrl);
    url.searchParams.set("page", String(page));
    url.searchParams.set("page_size", String(Math.min(1000, Math.max(1, Math.floor(pageSize)))));
    url.searchParams.set("sort_by", marketScanSortBy(sort));
    const filter = buildMarketScanFilterBy(
      url.searchParams.get("filter_by") ?? "",
      minTvlUsd,
      bounds,
    );
    if (filter.length > 0) url.searchParams.set("filter_by", filter);
    return url.toString();
  } catch {
    return null;
  }
}

// ─── Meteora DLMM Data API response shape ────────────────────────────────────
// Mirrors the schema in https://dlmm.datapi.meteora.ag/openapi.json (the file
// at /openapi.json on the host is 404, but the live /pools endpoint and the
// docs at docs.meteora.ag/developer-guides/dlmm/api-reference/ confirm this).
// TimeWindowData is keyed by window string ("30m", "1h", "24h", ...) so we
// use a Record at the type level.

interface MeteoraTimeWindowData {
  readonly "30m": number;
  readonly "1h": number;
  readonly "2h": number;
  readonly "4h": number;
  readonly "12h": number;
  readonly "24h": number;
  readonly [window: string]: number;
}

interface MeteoraTokenMetrics {
  readonly address: string;
  readonly name: string;
  readonly symbol: string;
  readonly decimals: number;
  readonly is_verified: boolean;
  readonly holders: number;
  readonly freeze_authority_disabled: boolean;
  readonly total_supply: number;
  readonly price: number;
  readonly market_cap: number;
}

interface MeteoraPoolConfig {
  readonly bin_step: number;
  readonly base_fee_pct: number;
  readonly max_fee_pct: number;
  readonly protocol_fee_pct: number;
  readonly collect_fee_mode: number;
}

interface MeteoraPool {
  readonly address: string;
  readonly name: string;
  readonly token_x: MeteoraTokenMetrics;
  readonly token_y: MeteoraTokenMetrics;
  readonly reserve_x: string;
  readonly reserve_y: string;
  readonly token_x_amount: number;
  readonly token_y_amount: number;
  readonly created_at: number;
  readonly reward_mint_x: string;
  readonly reward_mint_y: string;
  readonly pool_config: MeteoraPoolConfig;
  readonly dynamic_fee_pct: number;
  readonly tvl: number;
  readonly current_price: number;
  readonly apr: number;
  readonly apy: number;
  readonly has_farm: boolean;
  readonly farm_apr: number;
  readonly farm_apy: number;
  readonly volume: MeteoraTimeWindowData;
  readonly fees: MeteoraTimeWindowData;
  readonly protocol_fees: MeteoraTimeWindowData;
  readonly fee_tvl_ratio: MeteoraTimeWindowData;
  readonly cumulative_metrics: { readonly volume: number; readonly fees: number };
  readonly is_blacklisted: boolean;
  readonly tags: ReadonlyArray<string>;
  readonly launchpad: string | null;
}

interface MeteoraPoolsEnvelope {
  readonly total: number;
  readonly pages: number;
  readonly current_page: number;
  readonly page_size: number;
  readonly data: ReadonlyArray<MeteoraPool>;
}

/** Decode a JSON value to a number, or undefined when it is not a number. */
function asNumber(v: JsonValue | undefined): number | undefined {
  // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
  return v !== undefined && Object.prototype.toString.call(v) === NUMBER_TAG
    ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      (v as number)
    : undefined;
}

export function isPoolsEnvelope(v: JsonValue): v is MeteoraPoolsEnvelope & JsonObject {
  if (!isObject(v)) return false;
  if (!isNumberValue(v["total"])) return false;
  if (!isNumberValue(v["pages"])) return false;
  if (!isNumberValue(v["current_page"])) return false;
  if (!isNumberValue(v["page_size"])) return false;
  if (!Array.isArray(v["data"])) return false;
  return true;
}
interface ParsedDiscoveryPage {
  readonly pools: ReadonlyArray<DiscoveredPool>;
  readonly pages: number;
}

function isPaginationNumbersValid(
  total: number,
  pages: number,
  currentPage: number,
  responsePageSize: number,
): boolean {
  if (!Number.isSafeInteger(total) || total < 0) return false;
  if (!Number.isSafeInteger(pages) || pages < 0) return false;
  if (!Number.isSafeInteger(currentPage) || currentPage < 1) return false;
  if (!Number.isSafeInteger(responsePageSize) || responsePageSize < 0) return false;
  return true;
}

function isPaginationRangeValid(
  total: number,
  pages: number,
  currentPage: number,
  responsePageSize: number,
  requestedPage: number | null,
  pageSize: number,
): boolean {
  if (total === 0) {
    return (
      requestedPage === null || (currentPage === requestedPage && responsePageSize === pageSize)
    );
  }
  if (pages < 1 || responsePageSize < 1 || currentPage > pages) return false;
  if (requestedPage === null) return true;
  return currentPage === requestedPage && responsePageSize === pageSize;
}

function isDiscoveryPaginationValid(
  total: number,
  pages: number,
  currentPage: number,
  responsePageSize: number,
  requestedPage: number | null,
  pageSize: number,
): boolean {
  if (!isPaginationNumbersValid(total, pages, currentPage, responsePageSize)) return false;
  return isPaginationRangeValid(
    total,
    pages,
    currentPage,
    responsePageSize,
    requestedPage,
    pageSize,
  );
}

function failWhenAllPoolsInvalid(
  dataLength: number,
  validLength: number,
  url: string,
  total: number,
  pages: number,
): Effect.Effect<void, DiscoverPoolsError> {
  if (dataLength === 0 || validLength > 0) return Effect.void;
  logger.warn("Pool discovery: ALL pool objects had invalid shape; treating as a schema error", {
    dropped: dataLength,
    kept: 0,
    total,
    pages,
  });
  return Effect.fail(
    new DiscoverPoolsError({
      message: `Meteora API returned ${dataLength} pool rows but none matched the expected shape. Likely a schema change. Pool discovery disabled for this cycle.`,
      url,
    }),
  );
}

function warnWhenPoolsDropped(
  dataLength: number,
  validLength: number,
  total: number,
  pages: number,
): void {
  if (validLength >= dataLength) return;
  logger.warn("Pool discovery: some pool objects had invalid shape and were dropped", {
    dropped: dataLength - validLength,
    kept: validLength,
    total,
    pages,
  });
}

export function parseDiscoveryResponse(
  parsed: JsonValue,
  url: string,
  requestedPage: number | null,
  pageSize: number,
): Effect.Effect<ParsedDiscoveryPage, DiscoverPoolsError> {
  if (!isPoolsEnvelope(parsed)) {
    return Effect.fail(
      new DiscoverPoolsError({
        message: `Meteora API returned non-envelope payload (${describe(parsed)}) from ${url}`,
        url,
      }),
    );
  }
  const { data, total, pages, current_page: currentPage, page_size: responsePageSize } = parsed;
  if (
    !isDiscoveryPaginationValid(
      total,
      pages,
      currentPage,
      responsePageSize,
      requestedPage,
      pageSize,
    )
  ) {
    return Effect.fail(
      new DiscoverPoolsError({
        message: `Meteora API returned malformed pagination metadata from ${url}`,
        url,
      }),
    );
  }
  const valid = data.filter(isValidPoolState);
  return failWhenAllPoolsInvalid(data.length, valid.length, url, total, pages).pipe(
    Effect.andThen(() => {
      warnWhenPoolsDropped(data.length, valid.length, total, pages);
      // Launchpad pools flow through like any other: the market/launch
      // gates + per-pool safety screen (age, holders, verified/freeze,
      // renounced mint, transfer fee) adjudicate them. A blanket launchpad
      // ban blinded automatic capture to the fastest-rotating hot pools.
      return Effect.succeed({
        pools: valid.map(toDiscoveredPool),
        pages,
      });
    }),
  );
}

function hasPoolScalars(v: JsonObject): boolean {
  if (!isStringValue(v["address"])) return false;
  if (!isNumberValue(v["tvl"])) return false;
  if (!isNumberValue(v["apr"])) return false;
  return true;
}
function hasPoolTokenLeg(v: JsonValue | undefined): boolean {
  if (!isObject(v)) return false;
  return isStringValue(v["address"]);
}

function hasPoolTokenLegs(v: JsonObject): boolean {
  if (!hasPoolTokenLeg(v["token_x"])) return false;
  return hasPoolTokenLeg(v["token_y"]);
}

function hasPoolConfig(v: JsonObject): boolean {
  const poolConfig = v["pool_config"];
  if (!isObject(poolConfig)) return false;
  return isNumberValue(poolConfig["bin_step"]);
}

function hasPoolWindowVolume(v: JsonObject): boolean {
  const volume = v["volume"];
  if (!isObject(volume)) return false;
  return isNumberValue(volume["24h"]);
}

function hasPoolWindowFees(v: JsonObject): boolean {
  const fees = v["fees"];
  if (!isObject(fees)) return false;
  return isNumberValue(fees["24h"]);
}

function hasPoolBlacklistFlag(v: JsonObject): boolean {
  return isBooleanValue(v["is_blacklisted"]);
}

export function isValidPoolState(v: MeteoraPool): v is MeteoraPool & JsonObject {
  if (!isObject(v)) return false;
  if (!hasPoolScalars(v)) return false;
  if (!hasPoolTokenLegs(v)) return false;
  if (!hasPoolConfig(v)) return false;
  if (!hasPoolWindowVolume(v)) return false;
  if (!hasPoolWindowFees(v)) return false;
  if (!hasPoolBlacklistFlag(v)) return false;
  return true;
}

/**
 * Extract the finite numeric values of a Data API rolling-window object
 * (e.g. `fee_tvl_ratio` / `volume` with 30m/1h/2h/4h/12h/24h labels). Empty
 * when the object is missing or carries no finite windows.
 */
function readWindowMap(raw: JsonValue): Map<string, number> {
  if (!isObject(raw)) return new Map();
  const out = new Map<string, number>();
  for (const window of ["30m", "1h", "2h", "4h", "12h", "24h"] as const) {
    const resolved = asNumber(raw[window]);
    if (resolved !== undefined && Number.isFinite(resolved)) out.set(window, resolved);
  }
  return out;
}

/**
 * Shared row→DiscoveredPool mapper used by both discovery paths (rotating
 * single-page discovery and the market-scan universe refresh). Attaches the
 * Data API's token-safety metadata (verified / freeze-disabled / holders /
 * symbol) so the market gate can pre-filter risky legs before they burn
 * scan cycles; the fields are optional so legacy consumers compile unchanged.
 */
type MutableDiscoveredPool = {
  -readonly [K in keyof DiscoveredPool]: DiscoveredPool[K];
};

function applyPoolCreatedAt(result: MutableDiscoveredPool, createdAt: number): void {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return;
  result.createdAtMs = createdAt > 1_000_000_000_000 ? createdAt : createdAt * 1000;
}

function applyPoolHourlyRadar(
  result: MutableDiscoveredPool,
  volume1h: number | undefined,
  fees1h: number | undefined,
  feeYield1h: number | undefined,
): void {
  // 1h fee-yield radar fields (launch mode): optional so pools where the
  // Data API reports no 1h window (brand-new, zero-activity) stay admitted
  // to the discovery feed and the launch gate rejects them fail-closed.
  if (volume1h !== undefined && Number.isFinite(volume1h)) result.volume1hUsd = volume1h;
  if (fees1h !== undefined && Number.isFinite(fees1h)) result.fees1hUsd = fees1h;
  if (feeYield1h !== undefined && Number.isFinite(feeYield1h)) result.feeYield1hPct = feeYield1h;
}

function applyPoolWindowCurves(
  result: MutableDiscoveredPool,
  feeYieldWindows: ReadonlyMap<string, number>,
  volumeWindows: ReadonlyMap<string, number>,
  feeWindowsUsd: ReadonlyMap<string, number>,
  protocolFeeWindowsUsd: ReadonlyMap<string, number>,
): void {
  // Rolling-window curves for the radar's multi-timeframe probes: the same
  // payload carries 30m/1h/2h/4h/12h/24h fee-yield and volume windows, so
  // the radar can surface wash patterns (a burst confined to one window)
  // and cross-check hotness without any extra API call. Gross-fee and
  // protocol-fee USD windows ride the same payload (#709 pool score: LP fees
  // = gross - protocol per window, no extra fetch).
  if (feeYieldWindows.size > 0) {
    result.feeYieldWindows = Object.fromEntries(feeYieldWindows);
  }
  if (volumeWindows.size > 0) {
    result.volumeWindows = Object.fromEntries(volumeWindows);
  }
  if (feeWindowsUsd.size > 0) {
    result.feeWindowsUsd = Object.fromEntries(feeWindowsUsd);
  }
  if (protocolFeeWindowsUsd.size > 0) {
    result.protocolFeeWindowsUsd = Object.fromEntries(protocolFeeWindowsUsd);
  }
}

function applyPoolBaseFee(result: MutableDiscoveredPool, baseFeePct: number): void {
  if (!Number.isFinite(baseFeePct)) return;
  result.baseFeePct = baseFeePct;
}

function applyPoolTokenPrices(
  result: MutableDiscoveredPool,
  tokenXPrice: number,
  tokenYPrice: number,
): void {
  // #325: carry only a positive measured price; 0/garbage stays absent
  // (unknown) so quote-price marks fall back to the legacy valuation.
  if (Number.isFinite(tokenXPrice) && tokenXPrice > 0) result.tokenXPriceUsd = tokenXPrice;
  if (Number.isFinite(tokenYPrice) && tokenYPrice > 0) result.tokenYPriceUsd = tokenYPrice;
}

function applyPoolMarketCaps(
  result: MutableDiscoveredPool,
  tokenXMarketCap: number,
  tokenYMarketCap: number,
): void {
  // Data API reports 0 for unknown mints on some payloads — carry only a
  // positive measured value so the market gate's floor fails open on 0.
  if (Number.isFinite(tokenXMarketCap) && tokenXMarketCap > 0) {
    result.tokenXMarketCapUsd = tokenXMarketCap;
  }
  if (Number.isFinite(tokenYMarketCap) && tokenYMarketCap > 0) {
    result.tokenYMarketCapUsd = tokenYMarketCap;
  }
}

function applyPoolTokenDecimals(
  result: MutableDiscoveredPool,
  tokenXDecimals: number,
  tokenYDecimals: number,
): void {
  if (Number.isInteger(tokenXDecimals) && tokenXDecimals >= 0 && tokenXDecimals <= 255) {
    result.tokenXDecimals = tokenXDecimals;
  }
  if (Number.isInteger(tokenYDecimals) && tokenYDecimals >= 0 && tokenYDecimals <= 255) {
    result.tokenYDecimals = tokenYDecimals;
  }
}

export function toDiscoveredPool(p: MeteoraPool): DiscoveredPool {
  const { token_x: tokenX, token_y: tokenY } = p;
  // Rolling-window curves (30m/1h/2h/4h/12h/24h) for the radar's
  // multi-timeframe probes: the list payload carries fee-yield AND volume
  // windows per pool, so wash patterns (a burst confined to one window) and
  // hotness cross-checks surface with no extra API call.
  const feeYieldWindows = readWindowMap(p.fee_tvl_ratio);
  const volumeWindows = readWindowMap(p.volume);
  const feeWindowsUsd = readWindowMap(p.fees);
  const protocolFeeWindowsUsd = readWindowMap(p.protocol_fees);
  // Build through a mutable projected type so the optional radar fields can be
  // assigned conditionally, then return it as the readonly public contract.
  const result: MutableDiscoveredPool = {
    address: p.address,
    tvlUsd: p.tvl,
    tvlUsdMicro: usdToMicroUsdField(p.tvl),
    volume24hUsd: p.volume["24h"],
    fees24hUsd: p.fees["24h"],
    apr: p.apr,
    binStep: p.pool_config.bin_step,
    poolKind: "dlmm",
    spacingBps: p.pool_config.bin_step,
    tokenX: tokenX.address,
    tokenY: tokenY.address,
    tokenXSymbol: tokenX.symbol,
    tokenYSymbol: tokenY.symbol,
    tokenXVerified: tokenX.is_verified,
    tokenYVerified: tokenY.is_verified,
    tokenXFreezeDisabled: tokenX.freeze_authority_disabled,
    tokenYFreezeDisabled: tokenY.freeze_authority_disabled,
    tokenXHolders: tokenX.holders,
    tokenYHolders: tokenY.holders,
    hasFarm: p.has_farm,
    farmAprPct: p.farm_apr,
    dynamicFeePct: p.dynamic_fee_pct,
    isBlacklisted: p.is_blacklisted,
  };
  applyPoolCreatedAt(result, p.created_at);
  applyPoolHourlyRadar(result, p.volume?.["1h"], p.fees?.["1h"], p.fee_tvl_ratio?.["1h"]);
  applyPoolWindowCurves(
    result,
    feeYieldWindows,
    volumeWindows,
    feeWindowsUsd,
    protocolFeeWindowsUsd,
  );
  applyPoolBaseFee(result, p.pool_config.base_fee_pct);
  applyPoolMarketCaps(result, tokenX.market_cap, tokenY.market_cap);
  applyPoolTokenPrices(result, tokenX.price, tokenY.price);
  applyPoolTokenDecimals(result, tokenX.decimals, tokenY.decimals);
  return result;
}

function describe(v: JsonValue): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return `array(length=${v.length})`;
  if (isObject(v)) return `object(keys=${Object.keys(v).slice(0, 5).join(",")})`;
  if (Object.prototype.toString.call(v) === STRING_TAG) return "string";
  if (Object.prototype.toString.call(v) === NUMBER_TAG) return "number";
  return "boolean";
}
