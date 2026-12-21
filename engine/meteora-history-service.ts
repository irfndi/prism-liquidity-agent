import { RequestPacer } from "./public-data-client.js";
import type { FetchLike } from "./rugcheck-service.js";
import type { JsonValue } from "./types.js";

/**
 * Keyless read-only client for Meteora's public Data API history endpoints
 * (R24), plus pure capital-time analytics.
 *
 * PROVENANCE CONTRACT — the whole reason this module exists: the Data API's
 * position PnL is the GROSS LP/token-leg figure. It does not know Prism's swap
 * costs, settlement slippage, rent refunds, or transaction fees, so it is NOT
 * comparable to `positions.realized_pnl_usd`. Every record is therefore
 * surfaced as `grossLpPnlUsd` / `grossLpPnlSol` with
 * `provenance: "meteora-datapi-gross"`; there is deliberately no `pnlUsd`
 * alias a caller could mistake for net-after-swap PnL.
 *
 * Transport: GET JSON, 10s timeout, keyless, process-wide TTL cache, and a
 * request pacer so a portfolio crawl cannot burst the public endpoint. Every
 * failure returns null (fail-open) — history is analytics, never an execution
 * input.
 */

const DEFAULT_BASE_URL = "https://dlmm.datapi.meteora.ag";
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_PACING_MS = 200;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1_000;
/** Documented maximum for `/positions/<pool>/pnl` page_size. */
const POSITION_PNL_MAX_PAGE_SIZE = 100;
/** Documented maximum for `/portfolio` page_size. */
const PORTFOLIO_MAX_PAGE_SIZE = 365;
const MAX_HISTORY_POINTS = 5_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Fixed provenance tag: gross token-leg PnL, never net-after-swap PnL. */
export const METEORA_HISTORY_PROVENANCE = "meteora-datapi-gross";

export interface MeteoraHistoryClientOptions {
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: FetchLike;
  /** Injected pacer (tests pass a no-op); defaults to a shared 200ms pacer. */
  readonly pacer?: { wait: () => Promise<void> };
  readonly nowMs?: () => number;
  readonly ttlMs?: number;
  readonly pageSize?: number;
}

interface HistoryCacheEntry {
  readonly value: JsonValue;
  readonly expiresAtMs: number;
}

const MAX_HISTORY_CACHE_ENTRIES = 256;
const historyCache = new Map<string, HistoryCacheEntry>();
const defaultPacer = new RequestPacer(DEFAULT_PACING_MS);

/** Test/maintenance hook; production callers rely on TTL expiry. */
export function clearMeteoraHistoryCache(): void {
  historyCache.clear();
}

// ─── JSON decoding ───────────────────────────────────────────────────────────

function isJsonObject(
  value: JsonValue | undefined,
): value is { readonly [key: string]: JsonValue } {
  return (
    value !== null &&
    value !== undefined &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function isJsonArray(value: JsonValue | undefined): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

function jsonString(value: JsonValue | undefined): string | null {
  if (Object.prototype.toString.call(value) !== "[object String]") return null;
  // SAFETY: the runtime tag guard above proves a string value.
  const text = value as string;
  return text.length > 0 ? text : null;
}

function jsonNumber(value: JsonValue | undefined): number | null {
  if (Object.prototype.toString.call(value) === "[object Number]") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (Object.prototype.toString.call(value) === "[object String]") {
    // SAFETY: the runtime tag guard above proves a string value.
    const text = value as string;
    if (text.trim().length === 0) return null;
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function jsonBoolean(value: JsonValue | undefined): boolean | null {
  if (Object.prototype.toString.call(value) === "[object Boolean]") {
    return value === true;
  }
  return null;
}

function fieldNumber(
  record: { readonly [key: string]: JsonValue },
  keys: ReadonlyArray<string>,
): number | null {
  for (const key of keys) {
    const parsed = jsonNumber(record[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function fieldString(
  record: { readonly [key: string]: JsonValue },
  keys: ReadonlyArray<string>,
): string | null {
  for (const key of keys) {
    const parsed = jsonString(record[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function fieldBoolean(
  record: { readonly [key: string]: JsonValue },
  keys: ReadonlyArray<string>,
): boolean | null {
  for (const key of keys) {
    const parsed = jsonBoolean(record[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** Accept seconds or milliseconds; values below 1e12 are seconds. */
function toEpochMs(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  return value < 1e12 ? value * 1_000 : value;
}

function fieldTimestamp(
  record: { readonly [key: string]: JsonValue },
  keys: ReadonlyArray<string>,
): number | null {
  return toEpochMs(fieldNumber(record, keys));
}

/** Unwrap `{ data: ... }`-style envelopes once; bare arrays/objects pass through. */
function unwrapPayload(value: JsonValue | undefined): JsonValue | undefined {
  if (!isJsonObject(value)) return value;
  const data = value["data"];
  if (isJsonObject(data) || isJsonArray(data)) return data;
  return value;
}

function recordArray(
  value: JsonValue | undefined,
  keys: ReadonlyArray<string>,
): ReadonlyArray<JsonValue> {
  const payload = unwrapPayload(value);
  if (isJsonArray(payload)) return payload;
  if (!isJsonObject(payload)) return [];
  for (const key of keys) {
    const candidate = payload[key];
    if (isJsonArray(candidate)) return candidate;
  }
  return [];
}

// ─── HTTP transport ──────────────────────────────────────────────────────────

function resolveBaseUrl(options: MeteoraHistoryClientOptions): string {
  const base = (options.baseUrl ?? process.env.METEORA_DATA_API_URL ?? DEFAULT_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  return base.length > 0 ? base : DEFAULT_BASE_URL;
}

function historyUrl(
  options: MeteoraHistoryClientOptions,
  path: string,
  query: ReadonlyArray<readonly [string, string]> = [],
): string {
  const params = new URLSearchParams();
  for (const [key, value] of query) params.set(key, value);
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return `${resolveBaseUrl(options)}${path}${suffix}`;
}

async function fetchJson(
  url: string,
  options: MeteoraHistoryClientOptions,
): Promise<JsonValue | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function getCachedJson(
  url: string,
  options: MeteoraHistoryClientOptions,
): Promise<JsonValue | null> {
  const readNow = options.nowMs ?? Date.now;
  const cached = historyCache.get(url);
  if (cached !== undefined) {
    if (cached.expiresAtMs > readNow()) return cached.value;
    historyCache.delete(url);
  }
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_CACHE_TTL_MS);
  const pacer = options.pacer ?? defaultPacer;
  try {
    await pacer.wait();
  } catch {
    // Pacing failure is a transport failure: return the documented null
    // (fail-open) instead of rejecting every history lookup.
    return null;
  }
  const value = await fetchJson(url, options);
  if (value === null) return null;
  // Start the TTL at insertion: a slow pacer/round trip must not consume it.
  historyCache.set(url, { value, expiresAtMs: readNow() + ttlMs });
  while (historyCache.size > MAX_HISTORY_CACHE_ENTRIES) {
    const oldest = historyCache.keys().next().value;
    if (oldest === undefined) break;
    historyCache.delete(oldest);
  }
  return value;
}

async function fetchRecord(
  url: string,
  options: MeteoraHistoryClientOptions,
): Promise<{ readonly [key: string]: JsonValue } | null> {
  const payload = unwrapPayload(await getCachedJson(url, options));
  return isJsonObject(payload) ? payload : null;
}

function clampedPageSize(
  value: number | undefined,
  fallback: number,
  max: number = MAX_PAGE_SIZE,
): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved)) return Math.min(max, fallback);
  return Math.min(max, Math.max(1, Math.floor(resolved)));
}

// ─── Portfolio total ─────────────────────────────────────────────────────────

export interface MeteoraPortfolioTotal {
  readonly wallet: string;
  /** GROSS token-leg PnL as reported; never net of swap costs. */
  readonly grossLpPnlUsd: number | null;
  readonly grossLpPnlSol: number | null;
  /** PnL percent change (USD), as reported (e.g. `"12.4"` = 12.4%). */
  readonly pnlPctChange: number | null;
  /** PnL percent change (SOL), as reported. */
  readonly pnlSolPctChange: number | null;
  readonly provenance: typeof METEORA_HISTORY_PROVENANCE;
  readonly raw: { readonly [key: string]: JsonValue };
}

function parsePortfolioTotal(
  wallet: string,
  record: { readonly [key: string]: JsonValue },
): MeteoraPortfolioTotal {
  return {
    wallet,
    grossLpPnlUsd: fieldNumber(record, ["totalPnlUsd", "total_pnl_usd", "pnl_usd"]),
    grossLpPnlSol: fieldNumber(record, ["totalPnlSol", "total_pnl_sol", "pnl_sol"]),
    pnlPctChange: fieldNumber(record, ["totalPnlPctChange", "total_pnl_pct_change"]),
    pnlSolPctChange: fieldNumber(record, ["totalPnlSolPctChange", "total_pnl_sol_pct_change"]),
    provenance: METEORA_HISTORY_PROVENANCE,
    raw: record,
  };
}

/** `GET /portfolio/total?user=<wallet>` */
export async function getMeteoraPortfolioTotal(
  wallet: string,
  options: MeteoraHistoryClientOptions = {},
): Promise<MeteoraPortfolioTotal | null> {
  if (wallet.trim().length === 0) return null;
  const url = historyUrl(options, "/portfolio/total", [["user", wallet]]);
  const record = await fetchRecord(url, options);
  return record === null ? null : parsePortfolioTotal(wallet, record);
}

// ─── Position PnL (gross, multi-page) ────────────────────────────────────────

export interface MeteoraPnlRecord {
  readonly position: string | null;
  readonly pool: string | null;
  readonly status: string | null;
  readonly openedAtMs: number | null;
  readonly closedAtMs: number | null;
  readonly depositedUsd: number | null;
  readonly withdrawnUsd: number | null;
  readonly feesUsd: number | null;
  /** GROSS LP/token-leg PnL as reported; NEVER net-after-swap realized PnL. */
  readonly grossLpPnlUsd: number | null;
  readonly grossLpPnlSol: number | null;
  readonly provenance: typeof METEORA_HISTORY_PROVENANCE;
  readonly raw: { readonly [key: string]: JsonValue };
}

const PNL_USD_KEYS = ["pnl_usd", "pnlUsd", "total_pnl_usd", "profit_usd"] as const;
const PNL_SOL_KEYS = ["pnl_sol", "pnlSol", "total_pnl_sol"] as const;

/** Read a number from a nested object path (e.g. `allTimeDeposits.total.usd`). */
function nestedNumber(value: JsonValue | undefined, path: ReadonlyArray<string>): number | null {
  let current: JsonValue | undefined = value;
  for (const key of path) {
    if (!isJsonObject(current)) return null;
    current = current[key];
  }
  return jsonNumber(current);
}

/** `isClosed: true|false` → "closed"/"open"; explicit status strings win. */
function pnlStatus(record: { readonly [key: string]: JsonValue }): string | null {
  const explicit = fieldString(record, ["status", "state"]);
  if (explicit !== null) return explicit;
  const isClosed = fieldBoolean(record, ["isClosed", "is_closed"]);
  if (isClosed === null) return null;
  return isClosed ? "closed" : "open";
}

/**
 * Parse one PnL record. When the API omits the PnL scalar but supplies all
 * three token-leg components, the gross identity `withdrawn + fees − deposited`
 * is used; otherwise the field stays null (never fabricated).
 *
 * The documented row shape nests deposits/withdrawals/fees under
 * `allTime*.total.usd`; flat aliases remain for older/flat shapes.
 */
export function parseMeteoraPnlRecord(record: {
  readonly [key: string]: JsonValue;
}): MeteoraPnlRecord {
  const depositedUsd =
    nestedNumber(record["allTimeDeposits"], ["total", "usd"]) ??
    fieldNumber(record, ["deposited_usd", "depositedUsd", "total_deposited_usd", "deposit_usd"]);
  const withdrawnUsd =
    nestedNumber(record["allTimeWithdrawals"], ["total", "usd"]) ??
    fieldNumber(record, ["withdrawn_usd", "withdrawnUsd", "total_withdrawn_usd"]);
  const feesUsd =
    nestedNumber(record["allTimeFees"], ["total", "usd"]) ??
    fieldNumber(record, ["fees_usd", "total_fees_usd", "fee_usd"]);
  const explicitPnl = fieldNumber(record, PNL_USD_KEYS);
  const derivedPnl =
    explicitPnl === null && depositedUsd !== null && withdrawnUsd !== null && feesUsd !== null
      ? withdrawnUsd + feesUsd - depositedUsd
      : null;
  return {
    position: fieldString(record, [
      "positionAddress",
      "position",
      "position_address",
      "position_pubkey",
    ]),
    pool: fieldString(record, ["poolAddress", "pool", "pool_address", "lb_pair"]),
    status: pnlStatus(record),
    openedAtMs: fieldTimestamp(record, [
      "createdAt",
      "created_at",
      "opened_at",
      "openedAt",
      "open_time",
    ]),
    closedAtMs: fieldTimestamp(record, ["closedAt", "closed_at", "close_time", "closedAtMs"]),
    depositedUsd,
    withdrawnUsd,
    feesUsd,
    grossLpPnlUsd: explicitPnl ?? derivedPnl,
    grossLpPnlSol: fieldNumber(record, PNL_SOL_KEYS),
    provenance: METEORA_HISTORY_PROVENANCE,
    raw: record,
  };
}

export interface MeteoraPnlPage {
  readonly pool: string;
  readonly wallet: string;
  readonly records: ReadonlyArray<MeteoraPnlRecord>;
  readonly page: number;
  readonly pageSize: number;
  readonly totalCount: number | null;
  readonly hasNext: boolean;
}

interface PageEnvelope {
  readonly rows: ReadonlyArray<{ readonly [key: string]: JsonValue }>;
  readonly totalCount: number | null;
  /** Page size the server reports serving; null when absent. */
  readonly servedPageSize: number | null;
  readonly hasNext: boolean;
}

/** Page metadata shared by `/portfolio` and `/positions/.../pnl`. */
function metadataNumber(
  inner: { readonly [key: string]: JsonValue } | null,
  outer: { readonly [key: string]: JsonValue } | null,
  keys: ReadonlyArray<string>,
): number | null {
  const fromInner = inner === null ? null : fieldNumber(inner, keys);
  if (fromInner !== null) return fromInner;
  return outer === null ? null : fieldNumber(outer, keys);
}

function metadataBoolean(
  inner: { readonly [key: string]: JsonValue } | null,
  outer: { readonly [key: string]: JsonValue } | null,
  keys: ReadonlyArray<string>,
): boolean | null {
  const fromInner = inner === null ? null : fieldBoolean(inner, keys);
  if (fromInner !== null) return fromInner;
  return outer === null ? null : fieldBoolean(outer, keys);
}

const PAGE_META_KEYS = {
  totalCount: ["total_count", "totalCount", "total"],
  pageSize: ["page_size", "pageSize"],
  hasNext: ["has_next", "hasNext"],
} as const;

function parsePageEnvelope(
  payload: JsonValue | undefined,
  page: number,
  requestedPageSize: number,
  rowKeys: ReadonlyArray<string>,
): PageEnvelope {
  const outer = isJsonObject(payload) ? payload : null;
  const unwrapped = unwrapPayload(payload);
  const inner = isJsonObject(unwrapped) ? unwrapped : null;
  const rows = recordArray(unwrapped, rowKeys).filter(isJsonObject);
  const totalCount = metadataNumber(inner, outer, PAGE_META_KEYS.totalCount);
  const servedPageSize = metadataNumber(inner, outer, PAGE_META_KEYS.pageSize);
  const explicitHasNext = metadataBoolean(inner, outer, PAGE_META_KEYS.hasNext);
  const hasNext =
    explicitHasNext ??
    (totalCount !== null ? page * (servedPageSize ?? requestedPageSize) < totalCount : false);
  return { rows, totalCount, servedPageSize, hasNext };
}

/** `GET /positions/<pool>/pnl?user=<wallet>&status=closed&page=&page_size=` */
export async function getMeteoraPositionPnl(
  pool: string,
  wallet: string,
  query: {
    readonly page?: number;
    readonly pageSize?: number;
    readonly status?: "closed" | "open" | "all";
  } = {},
  options: MeteoraHistoryClientOptions = {},
): Promise<MeteoraPnlPage | null> {
  if (pool.trim().length === 0 || wallet.trim().length === 0) return null;
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const pageSize = clampedPageSize(
    query.pageSize ?? options.pageSize,
    DEFAULT_PAGE_SIZE,
    POSITION_PNL_MAX_PAGE_SIZE,
  );
  const url = historyUrl(options, `/positions/${encodeURIComponent(pool)}/pnl`, [
    ["user", wallet],
    ["status", query.status ?? "closed"],
    ["page", String(page)],
    ["page_size", String(pageSize)],
  ]);
  const payload = await getCachedJson(url, options);
  if (payload === null) return null;
  const pageData = parsePageEnvelope(payload, page, pageSize, ["positions"]);
  return {
    pool,
    wallet,
    records: pageData.rows.map(parseMeteoraPnlRecord),
    page,
    pageSize: pageData.servedPageSize ?? pageSize,
    totalCount: pageData.totalCount,
    hasNext: pageData.hasNext,
  };
}

// ─── Portfolio pools (paged) ─────────────────────────────────────────────────

/** One aggregated pool row from `GET /portfolio` (closed-position history). */
export interface MeteoraPortfolioPool {
  readonly pool: string | null;
  readonly tokenX: string | null;
  readonly tokenY: string | null;
  readonly tokenXMint: string | null;
  readonly tokenYMint: string | null;
  readonly binStep: number | null;
  /** Base fee exactly as reported (unit is the API's, not re-derived). */
  readonly baseFee: number | null;
  readonly collectFeeMode: number | null;
  readonly depositedUsd: number | null;
  readonly withdrawnUsd: number | null;
  readonly feesUsd: number | null;
  /** GROSS token-leg PnL as reported; NEVER net-after-swap realized PnL. */
  readonly grossLpPnlUsd: number | null;
  readonly grossLpPnlSol: number | null;
  readonly lastClosedAtMs: number | null;
  readonly raw: { readonly [key: string]: JsonValue };
}

export interface MeteoraPortfolioPage {
  readonly wallet: string;
  readonly pools: ReadonlyArray<MeteoraPortfolioPool>;
  readonly page: number;
  readonly pageSize: number;
  readonly totalCount: number | null;
  readonly hasNext: boolean;
}

function parsePortfolioPool(record: { readonly [key: string]: JsonValue }): MeteoraPortfolioPool {
  return {
    pool: fieldString(record, ["poolAddress", "pool", "pool_address"]),
    tokenX: fieldString(record, ["tokenX", "token_x"]),
    tokenY: fieldString(record, ["tokenY", "token_y"]),
    tokenXMint: fieldString(record, ["tokenXMint", "token_x_mint"]),
    tokenYMint: fieldString(record, ["tokenYMint", "token_y_mint"]),
    binStep: fieldNumber(record, ["binStep", "bin_step"]),
    baseFee: fieldNumber(record, ["baseFee", "base_fee"]),
    collectFeeMode: fieldNumber(record, ["collectFeeMode", "collect_fee_mode"]),
    depositedUsd: fieldNumber(record, ["totalDeposit", "total_deposit"]),
    withdrawnUsd: fieldNumber(record, ["totalWithdrawal", "total_withdrawal"]),
    feesUsd: fieldNumber(record, ["totalFee", "total_fee"]),
    grossLpPnlUsd: fieldNumber(record, ["pnlUsd", "pnl_usd"]),
    grossLpPnlSol: fieldNumber(record, ["pnlSol", "pnl_sol"]),
    lastClosedAtMs: fieldTimestamp(record, ["lastClosedAt", "last_closed_at"]),
    raw: record,
  };
}

/** `GET /portfolio?user=<wallet>&page=&page_size=&days_back=` */
export async function getMeteoraPortfolio(
  wallet: string,
  query: {
    readonly page?: number;
    readonly pageSize?: number;
    readonly daysBack?: number;
  } = {},
  options: MeteoraHistoryClientOptions = {},
): Promise<MeteoraPortfolioPage | null> {
  if (wallet.trim().length === 0) return null;
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const pageSize = clampedPageSize(
    query.pageSize ?? options.pageSize,
    DEFAULT_PAGE_SIZE,
    PORTFOLIO_MAX_PAGE_SIZE,
  );
  const daysBack = Math.max(1, Math.floor(query.daysBack ?? 30));
  const url = historyUrl(options, "/portfolio", [
    ["user", wallet],
    ["page", String(page)],
    ["page_size", String(pageSize)],
    ["days_back", String(daysBack)],
  ]);
  const payload = await getCachedJson(url, options);
  if (payload === null) return null;
  const pageData = parsePageEnvelope(payload, page, pageSize, ["pools"]);
  return {
    wallet,
    pools: pageData.rows.map(parsePortfolioPool),
    page,
    pageSize: pageData.servedPageSize ?? pageSize,
    totalCount: pageData.totalCount,
    hasNext: pageData.hasNext,
  };
}

// ─── Position history (event log) ────────────────────────────────────────────

/** One historical action from `GET /positions/<address>/historical`. */
export interface MeteoraPositionEvent {
  readonly signature: string | null;
  /** `add` | `remove` | `claim_fee` | `claim_reward` (unknown strings preserved). */
  readonly eventType: string | null;
  readonly atMs: number | null;
  readonly amountXUsd: number | null;
  readonly amountYUsd: number | null;
  /** USD value of this event's tokens AS REPORTED — never a position value. */
  readonly totalUsd: number | null;
  readonly raw: { readonly [key: string]: JsonValue };
}

export interface MeteoraPositionHistory {
  readonly position: string;
  readonly events: ReadonlyArray<MeteoraPositionEvent>;
  readonly truncated: boolean;
  readonly provenance: typeof METEORA_HISTORY_PROVENANCE;
}

/** Parse an ISO date-time string into epoch ms; null when unparseable. */
function isoDateMs(value: JsonValue | undefined): number | null {
  if (Object.prototype.toString.call(value) !== "[object String]") return null;
  // SAFETY: the runtime tag guard above proves a string value.
  const parsed = Date.parse(value as string);
  return Number.isFinite(parsed) ? parsed : null;
}

function eventAtMs(record: { readonly [key: string]: JsonValue }): number | null {
  return (
    fieldTimestamp(record, ["blockTime", "block_time", "timestamp", "ts"]) ??
    isoDateMs(record["createdAt"])
  );
}

function parsePositionEvent(record: { readonly [key: string]: JsonValue }): MeteoraPositionEvent {
  return {
    signature: fieldString(record, ["signature", "txSignature"]),
    eventType: fieldString(record, ["eventType", "event_type", "type"]),
    atMs: eventAtMs(record),
    amountXUsd: fieldNumber(record, ["amountXUsd", "amount_x_usd"]),
    amountYUsd: fieldNumber(record, ["amountYUsd", "amount_y_usd"]),
    totalUsd: fieldNumber(record, ["totalUsd", "total_usd"]),
    raw: record,
  };
}

/** `GET /positions/<position>/historical` */
export async function getMeteoraPositionHistory(
  position: string,
  options: MeteoraHistoryClientOptions = {},
): Promise<MeteoraPositionHistory | null> {
  if (position.trim().length === 0) return null;
  const url = historyUrl(options, `/positions/${encodeURIComponent(position)}/historical`);
  const payload = await getCachedJson(url, options);
  if (payload === null) return null;
  const rows = recordArray(payload, ["events"]);
  const unwrapped = unwrapPayload(payload);
  if (rows.length === 0 && !isJsonObject(unwrapped) && !Array.isArray(unwrapped)) return null;
  const events = rows.filter(isJsonObject).slice(0, MAX_HISTORY_POINTS).map(parsePositionEvent);
  return {
    position,
    events,
    truncated: rows.length > MAX_HISTORY_POINTS,
    provenance: METEORA_HISTORY_PROVENANCE,
  };
}

// ─── Pool total claims ───────────────────────────────────────────────────────

export interface MeteoraPoolTotalClaims {
  readonly wallet: string;
  readonly pool: string;
  /** `total_claims_usd` as reported. */
  readonly totalClaimedUsd: number | null;
  /** `total_claims_sol` as reported. */
  readonly totalClaimedSol: number | null;
  /** Claimed swap fees in USD (fee X + fee Y, when both are reported). */
  readonly feesUsd: number | null;
  /** Claimed LM rewards in USD (reward X + reward Y, when both are reported). */
  readonly rewardsUsd: number | null;
  readonly feeClaimCount: number | null;
  readonly rewardClaimCount: number | null;
  readonly provenance: typeof METEORA_HISTORY_PROVENANCE;
  readonly raw: { readonly [key: string]: JsonValue };
}

/** Sum of two optional USD legs; null unless BOTH are reported (no half-total). */
function pairedSum(left: number | null, right: number | null): number | null {
  return left !== null && right !== null ? left + right : null;
}

/** `GET /wallets/<wallet>/pools/<pool>/total_claims` */
export async function getMeteoraPoolTotalClaims(
  wallet: string,
  pool: string,
  options: MeteoraHistoryClientOptions = {},
): Promise<MeteoraPoolTotalClaims | null> {
  if (wallet.trim().length === 0 || pool.trim().length === 0) return null;
  const url = historyUrl(
    options,
    `/wallets/${encodeURIComponent(wallet)}/pools/${encodeURIComponent(pool)}/total_claims`,
  );
  const record = await fetchRecord(url, options);
  if (record === null) return null;
  const collected = collectClaimTotals(record);
  return {
    wallet,
    pool,
    totalClaimedUsd: collected.totalUsd,
    totalClaimedSol: collected.totalSol,
    feesUsd: pairedSum(collected.feeXUsd, collected.feeYUsd),
    rewardsUsd: pairedSum(collected.rewardXUsd, collected.rewardYUsd),
    feeClaimCount: fieldNumber(record, ["fee_claim_count", "feeClaimCount"]),
    rewardClaimCount: fieldNumber(record, ["reward_claim_count", "rewardClaimCount"]),
    provenance: METEORA_HISTORY_PROVENANCE,
    raw: record,
  };
}

interface ClaimTotals {
  readonly totalUsd: number | null;
  readonly totalSol: number | null;
  readonly feeXUsd: number | null;
  readonly feeYUsd: number | null;
  readonly rewardXUsd: number | null;
  readonly rewardYUsd: number | null;
}

function collectClaimTotals(record: { readonly [key: string]: JsonValue }): ClaimTotals {
  const feeXUsd = fieldNumber(record, ["total_fee_x_usd", "totalFeeXUsd"]);
  const feeYUsd = fieldNumber(record, ["total_fee_y_usd", "totalFeeYUsd"]);
  const rewardXUsd = fieldNumber(record, ["total_reward_x_usd", "totalRewardXUsd"]);
  const rewardYUsd = fieldNumber(record, ["total_reward_y_usd", "totalRewardYUsd"]);
  const explicitUsd = fieldNumber(record, ["total_claims_usd", "totalClaimsUsd"]);
  const derivedUsd =
    explicitUsd === null
      ? pairedSum(pairedSum(feeXUsd, feeYUsd), pairedSum(rewardXUsd, rewardYUsd))
      : null;
  return {
    totalUsd: explicitUsd ?? derivedUsd,
    totalSol: fieldNumber(record, ["total_claims_sol", "totalClaimsSol"]),
    feeXUsd,
    feeYUsd,
    rewardXUsd,
    rewardYUsd,
  };
}

// ─── Capital-time analytics (pure) ───────────────────────────────────────────

export interface CapitalInterval {
  readonly depositedUsd: number;
  readonly openedAtMs: number;
  /** null = still open (closed at the evaluation time / window end). */
  readonly closedAtMs: number | null;
  /** Realized PnL for this interval, when known. */
  readonly pnlUsd?: number | null | undefined;
  readonly pnlSol?: number | null | undefined;
  /** SOL price captured at entry; required for SOL-denominated capital-time. */
  readonly entrySolPriceUsd?: number | null | undefined;
}

export interface CapitalTimeOptions {
  readonly nowMs?: number;
  readonly windowStartMs?: number;
  readonly windowEndMs?: number;
}

export interface CapitalTimeMetrics {
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly windowDays: number;
  /** Time-weighted average deployed capital (USD). */
  readonly averageDeployedUsd: number | null;
  /** Deployed USD × days (USD-days). */
  readonly capitalDays: number | null;
  /** Share of the window with ANY capital deployed (union, no double count). */
  readonly timeInMarketPct: number | null;
  readonly totalPnlUsd: number | null;
  /** Percent return per USD-day: totalPnl / capitalDays × 100. */
  readonly returnOnCapitalDaysPct: number | null;
  /** Deployed SOL (at entry SOL price) × days. */
  readonly capitalDaysSol: number | null;
  readonly totalPnlSol: number | null;
  readonly returnOnCapitalDaysPctSol: number | null;
  /**
   * Interval counts over the PnL-total population (deployment-valid intervals
   * realized inside the window — the same population `totalPnlUsd`/
   * `totalPnlSol` sum over). `pricedIntervalsUsd`/`pricedIntervalsSol` are the
   * subsets with a finite PnL in that currency, so a total can be read
   * against its priced denominator instead of looking complete.
   */
  readonly totalIntervals: number;
  readonly pricedIntervalsUsd: number;
  readonly pricedIntervalsSol: number;
}

interface ActiveSpan {
  readonly startMs: number;
  readonly endMs: number;
}

function activeSpan(
  interval: CapitalInterval,
  windowStart: number,
  windowEnd: number,
): ActiveSpan | null {
  if (!Number.isFinite(interval.openedAtMs) || !Number.isFinite(interval.depositedUsd)) return null;
  if (interval.depositedUsd <= 0) return null;
  const start = Math.max(interval.openedAtMs, windowStart);
  const closed = interval.closedAtMs;
  const end = Math.min(closed === null ? windowEnd : closed, windowEnd);
  return end > start ? { startMs: start, endMs: end } : null;
}

function mergeSpans(spans: ReadonlyArray<ActiveSpan>): ReadonlyArray<ActiveSpan> {
  const sorted = [...spans].sort((a, b) => a.startMs - b.startMs);
  const merged: ActiveSpan[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.startMs <= last.endMs) {
      merged[merged.length - 1] = {
        startMs: last.startMs,
        endMs: Math.max(last.endMs, span.endMs),
      };
      continue;
    }
    merged.push(span);
  }
  return merged;
}

/**
 * Interval PnL whose realization time falls inside the window. A closed
 * interval realizes at `closedAtMs`; a still-open one realizes its current mark
 * at the evaluation instant (`nowMs`). A bounded historical window therefore
 * never absorbs PnL that only happened afterwards — otherwise full-history PnL
 * would be divided by in-window capital-days and distort the period return.
 */
function pnlInWindow(
  interval: CapitalInterval,
  windowStartMs: number,
  windowEndMs: number,
  nowMs: number,
): boolean {
  // An interval that `activeSpan` rejects is not deployment history: its PnL
  // must not enter a capital-days return (zero/unknown deposit, unknown open).
  if (!Number.isFinite(interval.openedAtMs) || !Number.isFinite(interval.depositedUsd))
    return false;
  if (interval.depositedUsd <= 0) return false;
  const realizedAtMs = interval.closedAtMs ?? nowMs;
  return realizedAtMs >= windowStartMs && realizedAtMs <= windowEndMs;
}

function sumKnownPnl(
  intervals: ReadonlyArray<CapitalInterval>,
  key: "pnlUsd" | "pnlSol",
  window: CapitalWindow,
  nowMs: number,
  include?: (interval: CapitalInterval) => boolean,
): number | null {
  let total = 0;
  let known = 0;
  for (const interval of intervals) {
    if (include !== undefined && !include(interval)) continue;
    if (!pnlInWindow(interval, window.windowStartMs, window.windowEndMs, nowMs)) continue;
    const value = interval[key];
    if (value === null || value === undefined || !Number.isFinite(value)) continue;
    total += value;
    known += 1;
  }
  return known > 0 ? total : null;
}

/** An interval counts toward SOL capital-days only when its entry price is known. */
function hasSolCapital(interval: CapitalInterval): boolean {
  return solPrice(interval.entrySolPriceUsd) !== null;
}

function solPrice(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/**
 * Resolved evaluation window for the capital-time metrics. PnL totals sum only
 * KNOWN interval PnL realized inside it (see `sumKnownPnl`).
 */
interface CapitalWindow {
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly windowMs: number;
}

function resolveCapitalWindow(
  intervals: ReadonlyArray<CapitalInterval>,
  options: CapitalTimeOptions,
  nowMs: number,
): CapitalWindow {
  const openStarts = intervals
    .map((interval) => interval.openedAtMs)
    .filter((value) => Number.isFinite(value));
  const closedEnds = intervals
    .map((interval) => interval.closedAtMs)
    .filter((value): value is number => value !== null && Number.isFinite(value));
  const earliestStart = openStarts.length > 0 ? Math.min(...openStarts) : nowMs;
  const latestClosed = closedEnds.length > 0 ? Math.max(...closedEnds) : nowMs;
  const windowStartMs = options.windowStartMs ?? earliestStart;
  const windowEndMs = options.windowEndMs ?? Math.max(nowMs, latestClosed);
  return { windowStartMs, windowEndMs, windowMs: Math.max(0, windowEndMs - windowStartMs) };
}

interface PnlIntervalCounts {
  readonly totalIntervals: number;
  readonly pricedIntervalsUsd: number;
  readonly pricedIntervalsSol: number;
}

/** Counts over exactly the population the PnL totals sum (see `sumKnownPnl`). */
function countPnlIntervals(
  intervals: ReadonlyArray<CapitalInterval>,
  window: CapitalWindow,
  nowMs: number,
): PnlIntervalCounts {
  let totalIntervals = 0;
  let pricedIntervalsUsd = 0;
  let pricedIntervalsSol = 0;
  for (const interval of intervals) {
    if (!pnlInWindow(interval, window.windowStartMs, window.windowEndMs, nowMs)) continue;
    totalIntervals += 1;
    if (interval.pnlUsd != null && Number.isFinite(interval.pnlUsd)) pricedIntervalsUsd += 1;
    if (interval.pnlSol != null && Number.isFinite(interval.pnlSol)) pricedIntervalsSol += 1;
  }
  return { totalIntervals, pricedIntervalsUsd, pricedIntervalsSol };
}

function emptyCapitalMetrics(
  window: CapitalWindow,
  intervals: ReadonlyArray<CapitalInterval>,
  nowMs: number,
): CapitalTimeMetrics {
  return {
    windowStartMs: window.windowStartMs,
    windowEndMs: window.windowEndMs,
    windowDays: window.windowMs / DAY_MS,
    averageDeployedUsd: null,
    capitalDays: null,
    timeInMarketPct: null,
    totalPnlUsd: sumKnownPnl(intervals, "pnlUsd", window, nowMs),
    returnOnCapitalDaysPct: null,
    capitalDaysSol: null,
    totalPnlSol: sumKnownPnl(intervals, "pnlSol", window, nowMs),
    returnOnCapitalDaysPctSol: null,
    ...countPnlIntervals(intervals, window, nowMs),
  };
}

interface CapitalAccumulation {
  readonly spans: ReadonlyArray<ActiveSpan>;
  readonly capitalUsdMs: number;
  readonly capitalSolMs: number;
  readonly solPricedIntervals: number;
}

function accumulateCapital(
  intervals: ReadonlyArray<CapitalInterval>,
  windowStartMs: number,
  windowEndMs: number,
): CapitalAccumulation {
  const spans: ActiveSpan[] = [];
  let capitalUsdMs = 0;
  let capitalSolMs = 0;
  let solPricedIntervals = 0;
  for (const interval of intervals) {
    const span = activeSpan(interval, windowStartMs, windowEndMs);
    if (span === null) continue;
    spans.push(span);
    const activeMs = span.endMs - span.startMs;
    capitalUsdMs += interval.depositedUsd * activeMs;
    const entrySol = solPrice(interval.entrySolPriceUsd);
    if (entrySol !== null) {
      capitalSolMs += (interval.depositedUsd / entrySol) * activeMs;
      solPricedIntervals += 1;
    }
  }
  return { spans, capitalUsdMs, capitalSolMs, solPricedIntervals };
}

function perCapitalDayPct(pnl: number | null, capitalDays: number | null): number | null {
  if (pnl === null || capitalDays === null) return null;
  if (!(capitalDays > 0)) return null;
  return (pnl / capitalDays) * 100;
}

/**
 * Capital-time metrics over position intervals (USD and SOL).
 *
 * - averageDeployedUsd = Σ(deposited × activeMs) / windowMs;
 * - capitalDays      = Σ(deposited × activeDays) (USD-days);
 * - timeInMarketPct   = UNION of active spans / windowMs (overlaps count once);
 * - returnOnCapitalDaysPct = PnL from intervals with in-window deployment /
 *   capitalDays × 100 (the return numerator matches its denominator population);
 * - SOL twins convert each interval's deposit at its ENTRY SOL price.
 *
 * PnL totals sum only KNOWN interval PnL realized inside the window (unknown
 * intervals are excluded, so a partial history understates rather than
 * fabricates; a bounded historical window never absorbs later PnL). Zero
 * denominators yield null. With no usable interval the window collapses to
 * `nowMs`.
 */
export function computeCapitalTimeMetrics(
  intervals: ReadonlyArray<CapitalInterval>,
  options: CapitalTimeOptions = {},
): CapitalTimeMetrics {
  const nowMs = options.nowMs ?? Date.now();
  const window = resolveCapitalWindow(intervals, options, nowMs);
  if (window.windowMs <= 0 || intervals.length === 0) {
    return emptyCapitalMetrics(window, intervals, nowMs);
  }
  const accumulation = accumulateCapital(intervals, window.windowStartMs, window.windowEndMs);
  if (accumulation.spans.length === 0) {
    // No usable deployment: an INFERRED window collapses to `nowMs`; explicit
    // caller bounds are preserved even when nothing was deployed inside them.
    const collapsed =
      options.windowStartMs === undefined && options.windowEndMs === undefined
        ? { windowStartMs: nowMs, windowEndMs: nowMs, windowMs: 0 }
        : window;
    return emptyCapitalMetrics(collapsed, intervals, nowMs);
  }

  const unionMs = mergeSpans(accumulation.spans).reduce(
    (sum, span) => sum + (span.endMs - span.startMs),
    0,
  );
  const capitalDays = accumulation.capitalUsdMs / DAY_MS;
  const capitalDaysSol =
    accumulation.solPricedIntervals > 0 ? accumulation.capitalSolMs / DAY_MS : null;
  const totalPnlUsd = sumKnownPnl(intervals, "pnlUsd", window, nowMs);
  const totalPnlSol = sumKnownPnl(intervals, "pnlSol", window, nowMs);
  // Both returns divide by their OWN denominator population. An interval that
  // realizes exactly at the window start passes the inclusive realization
  // check but has zero in-window overlap (no capital-days), so its PnL must stay
  // out of the return numerator even though the totals still report it.
  const hasActiveSpan = (interval: CapitalInterval): boolean =>
    activeSpan(interval, window.windowStartMs, window.windowEndMs) !== null;
  const usdCapitalPnl = sumKnownPnl(intervals, "pnlUsd", window, nowMs, hasActiveSpan);
  // The SOL return's numerator must come from the SAME population as its
  // denominator: an active in-window span AND a known entry SOL price. The
  // active-span filter keeps a boundary-only realization out of the numerator
  // (it supplied no SOL capital-days), while the price filter keeps an unpriced
  // interval's SOL PnL from being divided by another's capital-days.
  const solCapitalPnl = sumKnownPnl(
    intervals,
    "pnlSol",
    window,
    nowMs,
    (interval) => hasActiveSpan(interval) && hasSolCapital(interval),
  );
  return {
    windowStartMs: window.windowStartMs,
    windowEndMs: window.windowEndMs,
    windowDays: window.windowMs / DAY_MS,
    averageDeployedUsd: accumulation.capitalUsdMs / window.windowMs,
    capitalDays,
    timeInMarketPct: (unionMs / window.windowMs) * 100,
    totalPnlUsd,
    returnOnCapitalDaysPct: perCapitalDayPct(usdCapitalPnl, capitalDays),
    capitalDaysSol,
    totalPnlSol,
    returnOnCapitalDaysPctSol: perCapitalDayPct(solCapitalPnl, capitalDaysSol),
    ...countPnlIntervals(intervals, window, nowMs),
  };
}
