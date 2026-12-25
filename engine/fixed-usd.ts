/**
 * USD quantization contract (docs/money-float-audit.md, "USD quantization
 * contract").
 *
 * Provider USD arrives as an IEEE-754 double (Data API / DexScreener /
 * GeckoTerminal JSON, on-chain reserve × price). The decision path treats the
 * number's **shortest round-trip decimal** (`String(value)` — the decimal the
 * provider actually sent / the JSON reader produced) as its intended amount,
 * multiplies it in exact BigInt decimal and rounds **once** to the nearest
 * integer micro-USD (1 unit = 1e-6 USD).
 *
 * Why micro-USD and not cents: provider TVL arrives with sub-cent precision
 * (e.g. `12345.6789`), and a cent grid would collapse every TVL below $0.005
 * to zero and make a `$0.001` floor indistinguishable from a `$0` one.
 * Micro-USD keeps six decimal digits of provider precision; the plausible TVL
 * range 1e-3 .. 1e9 USD maps to 1e3 .. 1e15 integer units, which stays a safe
 * JS integer (2^53 = 9.007e15) as a `number` and is exact as a `bigint`.
 *
 * Rounding bound: every quantized amount is within 0.5 micro-USD (5e-7 USD)
 * of its decimal intent per amount (NOT per decision — two independently
 * rounded operands can cross, e.g. 1.00000051 and 1.00000149 both quantize
 * to 1000001, so an integer compare reads equal where the float reads below);
 * ties round away from zero. Comparisons are exact integer arithmetic on the
 * quantized values (BigInt, no division), so the only legitimate difference
 * from a float comparison is two half-micro-USD bands (plus cases where
 * IEEE-754 arithmetic drifts from the decimal intent, e.g. `0.1 + 0.2` vs
 * `0.3`, where the integer compare now follows the decimal).
 *
 * Where it is applied (F8): `PoolState.tvlUsdMicro` / `DiscoveredPool.tvlUsdMicro`
 * are quantized once at the ingestion boundary (provider enrichment) while the
 * float `tvlUsd` stays for display; the pre-filter floor, candidate `2×` floor,
 * hot-window depth band and market-gate TVL floor compare the integer values.
 */
const USD_MICRO_POW = 6;

/** Bound for the quantization memos; the cache clears wholesale when full so
 *  a pool universe with many one-off floats cannot grow memory unboundedly. */
const QUANTIZE_CACHE_LIMIT = 8192;

interface DecimalParts {
  readonly digits: bigint;
  readonly exponent: number;
}

const decimalCache = new Map<number, DecimalParts>();
const microCache = new Map<number, bigint | null>();
const thresholdMicroCache = new Map<number, bigint | null>();
const scaledThresholdMicroCache = new Map<number, Map<number, bigint | null>>();

function memoPut<K, V>(cache: Map<K, V>, key: K, value: V): void {
  if (cache.size >= QUANTIZE_CACHE_LIMIT) cache.clear();
  cache.set(key, value);
}

/** Parse a finite number as an exact decimal `digits × 10^exponent` from its
 *  shortest round-trip string. */
function parseDecimal(value: number): DecimalParts | null {
  if (value === 0) return { digits: 0n, exponent: 0 };
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (match === null) return null;
  const whole = match[2] ?? "";
  const frac = match[3] ?? "";
  const exp = match[4] === undefined ? 0 : Number(match[4]);
  const magnitude = BigInt(whole + frac);
  return { digits: match[1] === "-" ? -magnitude : magnitude, exponent: exp - frac.length };
}

/** A finite number as an exact decimal `digits × 10^exponent`, memoized by
 *  its value. Null for non-finite/absent input. */
function decimalOf(value: number | null | undefined): DecimalParts | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const cached = decimalCache.get(value);
  if (cached !== undefined) return cached;
  const parsed = parseDecimal(value);
  if (parsed !== null) memoPut(decimalCache, value, parsed);
  return parsed;
}

/** Rounds a non-negative magnitude `× 10^shift` to the nearest integer,
 *  ties away from zero. */
function roundHalfAway(magnitude: bigint, shift: number): bigint {
  if (shift >= 0) return magnitude * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (magnitude + divisor / 2n) / divisor;
}

/** Quantize `value × factor` into integer micro-USD, multiplying in exact
 *  decimal and rounding once. Null when either operand is non-finite/absent. */
export function usdToMicroUsdScaled(
  value: number | null | undefined,
  factor: number | null | undefined,
): bigint | null {
  const a = decimalOf(value);
  const b = decimalOf(factor);
  if (a === null || b === null) return null;
  const product = a.digits * b.digits;
  if (product === 0n) return 0n;
  const negative = product < 0n;
  const magnitude = negative ? -product : product;
  const rounded = roundHalfAway(magnitude, a.exponent + b.exponent + USD_MICRO_POW);
  return negative ? -rounded : rounded;
}

/** Quantize `value × factor` into integer micro-USD, truncating the exact
 *  decimal product toward zero (non-negative products floor). Used where a cap
 *  and the exact cross-multiplied compare must share one boundary so the
 *  clamped value can never exceed the validated cap. Null when either operand
 *  is non-finite/absent. */
export function usdToMicroUsdScaledFloor(
  value: number | null | undefined,
  factor: number | null | undefined,
): bigint | null {
  const a = decimalOf(value);
  const b = decimalOf(factor);
  if (a === null || b === null) return null;
  const product = a.digits * b.digits;
  if (product === 0n) return 0n;
  const negative = product < 0n;
  const magnitude = negative ? -product : product;
  const shift = a.exponent + b.exponent + USD_MICRO_POW;
  const rounded = shift >= 0 ? magnitude * 10n ** BigInt(shift) : magnitude / 10n ** BigInt(-shift);
  return negative ? -rounded : rounded;
}

/** Quantize `value × factor` into integer micro-USD, rounding the exact
 *  decimal product away from zero (non-negative products ceiling). Used for
 *  conservative cost bounds that must never be understated. Null when either
 *  operand is non-finite/absent. */
export function usdToMicroUsdScaledCeil(
  value: number | null | undefined,
  factor: number | null | undefined,
): bigint | null {
  const a = decimalOf(value);
  const b = decimalOf(factor);
  if (a === null || b === null) return null;
  const product = a.digits * b.digits;
  if (product === 0n) return 0n;
  const negative = product < 0n;
  const magnitude = negative ? -product : product;
  const shift = a.exponent + b.exponent + USD_MICRO_POW;
  const rounded =
    shift >= 0
      ? magnitude * 10n ** BigInt(shift)
      : (magnitude + 10n ** BigInt(-shift) - 1n) / 10n ** BigInt(-shift);
  return negative ? -rounded : rounded;
}

/** Quantize a provider USD double into integer micro-USD. Signed (negative
 *  values keep their sign); null when non-finite/absent. */
export function usdToMicroUsd(value: number | null | undefined): bigint | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const cached = microCache.get(value);
  if (cached !== undefined) return cached;
  const result = usdToMicroUsdScaled(value, 1);
  memoPut(microCache, value, result);
  return result;
}

/** Memoized threshold quantization for the repeated USD gate compares: the
 *  threshold is a config constant while each pool supplies a fresh value. */
function thresholdMicroUsd(thresholdUsd: number): bigint | null {
  if (!Number.isFinite(thresholdUsd)) return null;
  const cached = thresholdMicroCache.get(thresholdUsd);
  if (cached !== undefined) return cached;
  const result = usdToMicroUsd(thresholdUsd);
  memoPut(thresholdMicroCache, thresholdUsd, result);
  return result;
}

function scaledThresholdMicroUsd(thresholdUsd: number, factor: number): bigint | null {
  if (!Number.isFinite(thresholdUsd) || !Number.isFinite(factor)) return null;
  let byFactor = scaledThresholdMicroCache.get(thresholdUsd);
  if (byFactor !== undefined) {
    const cached = byFactor.get(factor);
    if (cached !== undefined) return cached;
    const result = usdToMicroUsdScaled(thresholdUsd, factor);
    if (byFactor.size >= 16) byFactor.clear();
    byFactor.set(factor, result);
    return result;
  }
  const result = usdToMicroUsdScaled(thresholdUsd, factor);
  if (scaledThresholdMicroCache.size >= QUANTIZE_CACHE_LIMIT) scaledThresholdMicroCache.clear();
  byFactor = new Map<number, bigint | null>();
  byFactor.set(factor, result);
  scaledThresholdMicroCache.set(thresholdUsd, byFactor);
  return result;
}

/** USD number for an exact micro-USD amount (the nearest double to the exact
 *  decimal; exact back-conversion for every safe-integer micro value). */
export function microUsdToUsd(micro: bigint): number {
  return Number(micro) / 1_000_000;
}

/** Safe-integer micro-USD for the ingestion fields (`PoolState.tvlUsdMicro`,
 *  `DiscoveredPool.tvlUsdMicro`): a plain JS number so the field stays
 *  JSON-serializable, exact for every value up to 2^53 micro-USD
 *  ($9,007,199,254). Undefined when absent, non-finite or outside that range
 *  (the gates then quantize the float through `usdToMicroUsd`). */
export function usdToMicroUsdField(value: number | null | undefined): number | undefined {
  const micro = usdToMicroUsd(value);
  if (micro === null) return undefined;
  const asNumber = Number(micro);
  return Number.isSafeInteger(asNumber) ? asNumber : undefined;
}

/** Read a stored micro-USD ingestion field as an exact bigint, quantizing
 *  the float fallback when the field is absent or not a safe integer. */
export function usdFieldToMicroUsd(
  fallbackUsd: number,
  valueMicro: number | undefined,
): bigint | null {
  if (valueMicro !== undefined && Number.isSafeInteger(valueMicro)) return BigInt(valueMicro);
  return usdToMicroUsd(fallbackUsd);
}

/** Read a stored micro-USD field as an exact bigint; null when absent or not
 *  a safe integer. */
function fieldToMicroBigInt(value: number | undefined, fallbackUsd: number): bigint | null {
  return usdFieldToMicroUsd(fallbackUsd, value);
}

/** Strict integer compare: `a < b`. */
export function usdMicroLessThan(a: bigint, b: bigint): boolean {
  return a < b;
}

/** Strict integer compare: `a > b`. */
export function usdMicroGreaterThan(a: bigint, b: bigint): boolean {
  return a > b;
}

/** Exact cross-multiplied compare `leftMicro × factor ? rightMicro` for a
 *  finite factor (share fraction, multiplier), multiplying by the factor's
 *  exact decimal digits so no division or rounding occurs. Null when the
 *  factor is non-finite/absent. */
export function compareUsdMicroTimes(
  leftMicro: bigint,
  factor: number | null | undefined,
  rightMicro: bigint,
): -1 | 0 | 1 | null {
  const parsed = decimalOf(factor);
  if (parsed === null) return null;
  let left = leftMicro * parsed.digits;
  let right = rightMicro;
  if (parsed.exponent >= 0) {
    left *= 10n ** BigInt(parsed.exponent);
  } else {
    right *= 10n ** BigInt(-parsed.exponent);
  }
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Strict `value < threshold` over micro-USD, falling back to the float
 *  compare when either side is non-finite. `valueMicro` is the stored
 *  ingestion field (absent on legacy rows) and is then quantized from
 *  `valueUsd`. */
export function usdBelowUsdThreshold(
  valueUsd: number,
  valueMicro: number | undefined,
  thresholdUsd: number,
): boolean {
  const quantized = fieldToMicroBigInt(valueMicro, valueUsd);
  const thresholdMicro = thresholdMicroUsd(thresholdUsd);
  if (quantized !== null && thresholdMicro !== null) return quantized < thresholdMicro;
  return valueUsd < thresholdUsd;
}

/** Strict `value > threshold` over micro-USD (same fallback rule). */
export function usdAboveUsdThreshold(
  valueUsd: number,
  valueMicro: number | undefined,
  thresholdUsd: number,
): boolean {
  const quantized = fieldToMicroBigInt(valueMicro, valueUsd);
  const thresholdMicro = thresholdMicroUsd(thresholdUsd);
  if (quantized !== null && thresholdMicro !== null) return quantized > thresholdMicro;
  return valueUsd > thresholdUsd;
}

/** Strict `value > threshold × factor` over micro-USD, quantizing the exact
 *  decimal product once (candidate `2 × MIN_POOL_TVL_USD`). */
export function usdAboveScaledThreshold(
  valueUsd: number,
  valueMicro: number | undefined,
  thresholdUsd: number,
  factor: number,
): boolean {
  const quantized = fieldToMicroBigInt(valueMicro, valueUsd);
  const thresholdMicro = scaledThresholdMicroUsd(thresholdUsd, factor);
  if (quantized !== null && thresholdMicro !== null) return quantized > thresholdMicro;
  return valueUsd > thresholdUsd * factor;
}
