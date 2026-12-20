export const ROUTE_PROBE_NOTIONAL_USD = 1;

/** Floor/cap for caching negative route-probe results (`available: false`). */
const ROUTE_PROBE_NEGATIVE_TTL_FLOOR_MS = 5 * 60_000;
const ROUTE_PROBE_NEGATIVE_TTL_CAP_MS = 10 * 60_000;

/**
 * Bounded TTL for a negative route-probe cache entry: at least ~5 scan
 * intervals (never under 5 minutes) and always capped at 10 minutes so a
 * transient provider hiccup cannot poison route availability for long, while
 * an unroutable mint is not re-quoted every 60s scan cycle.
 */
export function routeProbeNegativeTtlMs(scanIntervalMs: number): number {
  const intervalMs = Number.isFinite(scanIntervalMs) && scanIntervalMs > 0 ? scanIntervalMs : 0;
  return Math.min(
    Math.max(intervalMs * 5, ROUTE_PROBE_NEGATIVE_TTL_FLOOR_MS),
    ROUTE_PROBE_NEGATIVE_TTL_CAP_MS,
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
