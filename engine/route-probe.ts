import { SwapQuoteError, SwapValidationError } from "./errors.js";

export const ROUTE_PROBE_NOTIONAL_USD = 1;

/** Floor/cap for caching negative route-probe results (`available: false`). */
const ROUTE_PROBE_NEGATIVE_TTL_FLOOR_MS = 5 * 60_000;
const ROUTE_PROBE_NEGATIVE_TTL_CAP_MS = 10 * 60_000;
/** Floor/cap for caching positive route-probe results (`available: true`). */
const ROUTE_PROBE_POSITIVE_TTL_FLOOR_MS = 30 * 60_000;
const ROUTE_PROBE_POSITIVE_TTL_CAP_MS = 60 * 60_000;

const UNROUTABLE_QUOTE_PATTERNS: readonly RegExp[] = [
  /could[_ -]?not[_ -]?find[_ -]?any[_ -]?route/i,
  /token[_ -]?not[_ -]?tradable/i,
  /(?:^|[^a-z])not[_ -]?tradable(?:[^a-z]|$)/i,
  /no[_ -]?routes?[_ -]?found/i,
  /no[_ -]?usable[_ -]?route/i,
  /no[_ -]?route[_ -]?found/i,
  /route[_ -]?not[_ -]?found/i,
  /(?:^|[^a-z])no[_-]route(?:[^a-z]|$)/i,
  /unroutable/i,
  /no[_ -]?trade[_ -]?route/i,
  /route[_ -]?mismatch/i,
];

function textIndicatesUnroutable(text: string): boolean {
  return UNROUTABLE_QUOTE_PATTERNS.some((pattern) => pattern.test(text));
}

function quoteErrorNodeIsDefinitive(error: Error): boolean {
  if (error instanceof SwapValidationError) return error.reason === "route_mismatch";
  if (error instanceof SwapQuoteError) {
    // HTTP 400 is not definitive by itself: bad amounts/params and upstream
    // validation errors reuse the status. Require a known unroutable code.
    return textIndicatesUnroutable(`${error.errorCode ?? ""} ${error.message}`);
  }
  return textIndicatesUnroutable(error.message);
}

/**
 * True only when a quote error is a DEFINITIVE unroutable verdict that is safe
 * to cache negatively: a `SwapValidationError` with `route_mismatch` (quote
 * returned no usable route) or an error whose message/code carries a known
 * unroutable signal (`COULD_NOT_FIND_ANY_ROUTE`, `TOKEN_NOT_TRADABLE`,
 * `NO_ROUTES_FOUND`, `ROUTE_NOT_FOUND`, `NO_ROUTE`, `route_mismatch`).
 * Transient 429/5xx/timeout/network failures and generic HTTP 400 validation
 * errors return false so route-probe callers retry the mint next cycle instead
 * of poisoning route availability with a negative TTL.
 */
export function isDefinitiveUnroutableQuoteError(error: Error): boolean {
  const seen = new Set<Error>();
  let current: Error | null = error;
  for (let depth = 0; depth < 8 && current !== null && !seen.has(current); depth += 1) {
    seen.add(current);
    if (quoteErrorNodeIsDefinitive(current)) return true;
    const next: unknown = current.cause;
    current = next instanceof Error ? next : null;
  }
  return false;
}

/**
 * Bounded TTL for a negative route-probe cache entry: at least ~5 scan
 * intervals (never under 5 minutes) and always capped at 10 minutes. Only
 * definitive unroutable verdicts are cached for this window; transient
 * provider failures are not cached at all and retry on the next cycle.
 */
export function routeProbeNegativeTtlMs(scanIntervalMs: number): number {
  const intervalMs = Number.isFinite(scanIntervalMs) && scanIntervalMs > 0 ? scanIntervalMs : 0;
  return Math.min(
    Math.max(intervalMs * 5, ROUTE_PROBE_NEGATIVE_TTL_FLOOR_MS),
    ROUTE_PROBE_NEGATIVE_TTL_CAP_MS,
  );
}

/**
 * Bounded TTL for a positive route-probe cache entry: six scan intervals
 * (minimum 30 minutes) so a healthy routable mint survives a full rotation
 * across the candidate set, capped at one hour so availability is
 * re-validated periodically.
 */
export function routeProbePositiveTtlMs(scanIntervalMs: number): number {
  const intervalMs = Number.isFinite(scanIntervalMs) && scanIntervalMs > 0 ? scanIntervalMs : 0;
  return Math.min(
    Math.max(intervalMs * 6, ROUTE_PROBE_POSITIVE_TTL_FLOOR_MS),
    ROUTE_PROBE_POSITIVE_TTL_CAP_MS,
  );
}

function isValidProbeInput(priceUsd: number, decimals: number, notionalUsd: number): boolean {
  return (
    Number.isFinite(priceUsd) &&
    priceUsd > 0 &&
    Number.isInteger(decimals) &&
    decimals >= 0 &&
    decimals <= 18 &&
    Number.isFinite(notionalUsd) &&
    notionalUsd > 0
  );
}

function probeAmountFromUnits(units: number, decimals: number): bigint {
  if (!Number.isFinite(units) || units <= 0) return 0n;
  const wholeUnits = Math.floor(units);
  if (wholeUnits > Number.MAX_SAFE_INTEGER) return 0n;
  const scale = 10n ** BigInt(decimals);
  const fractionalAtomic = BigInt(Math.floor((units - wholeUnits) * Number(scale)));
  const amountAtomic = BigInt(wholeUnits) * scale + fractionalAtomic;
  return amountAtomic > 0n ? amountAtomic : 1n;
}

export function routeProbeAmountAtomic(
  priceUsd: number,
  decimals: number,
  notionalUsd: number = ROUTE_PROBE_NOTIONAL_USD,
): bigint {
  if (!isValidProbeInput(priceUsd, decimals, notionalUsd)) return 0n;
  return probeAmountFromUnits(notionalUsd / priceUsd, decimals);
}
