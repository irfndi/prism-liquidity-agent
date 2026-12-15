import { finiteNonNegativeOrNull, finitePositiveOrNull } from "../venue-model.js";

/**
 * Minimal shared plumbing for the M1 read-only venue REST clients.
 *
 * Every client stays fail-closed: `fetchReadonlyJson` never throws, and the
 * exported readers only accept explicit finite/typed values (never defaults).
 * Tests inject `fetchImpl`; production uses global `fetch`.
 */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ReadonlyRequestOptions {
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}

export const DEFAULT_READONLY_TIMEOUT_MS = 10_000;

export interface JsonFetchSuccess {
  readonly ok: true;
  readonly body: unknown;
}

export interface JsonFetchFailure {
  readonly ok: false;
  readonly error: string;
}

export type JsonFetchResult = JsonFetchSuccess | JsonFetchFailure;

const DECIMAL_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

export function readString<T>(value: T): string | null {
  // SAFETY: The tag check establishes a string primitive before trimming.
  const text =
    Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
  if (text === null) return null;
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function readBoolean<T>(value: T): boolean | null {
  // SAFETY: The tag check establishes a boolean primitive.
  return Object.prototype.toString.call(value) === "[object Boolean]" ? (value as boolean) : null;
}

/** Parse a finite number or a non-empty decimal numeric string; reject everything else. */
export function readFiniteNumber<T>(value: T): number | null {
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object Number]") {
    // SAFETY: The tag check establishes a number primitive.
    const num = value as number;
    return Number.isFinite(num) ? num : null;
  }
  if (tag !== "[object String]") return null;
  // SAFETY: The tag check establishes a string primitive.
  const text = (value as string).trim();
  if (text.length === 0 || !DECIMAL_RE.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export function readNonNegativeNumber<T>(value: T): number | null {
  return finiteNonNegativeOrNull(readFiniteNumber(value));
}

export function readPositiveNumber<T>(value: T): number | null {
  return finitePositiveOrNull(readFiniteNumber(value));
}

export function readInteger<T>(value: T): number | null {
  const parsed = readFiniteNumber(value);
  return parsed !== null && Number.isInteger(parsed) ? parsed : null;
}

/** SPL token decimals are an unsigned byte in practice; anything else is unknown. */
export function readDecimals<T>(value: T): number | null {
  const parsed = readInteger(value);
  return parsed !== null && parsed >= 0 && parsed <= 255 ? parsed : null;
}

/** Unsigned integer encoded as a decimal string (e.g. Q64.64 sqrtPrice/liquidity). */
export function readAtomicString<T>(value: T): string | null {
  // SAFETY: The tag check establishes a string primitive before matching it.
  const text =
    Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
  return text !== null && /^\d+$/.test(text) ? text : null;
}

/**
 * Annualized fee APR percent derived from measured 24h fees and TVL. Null
 * whenever either input is missing, TVL is zero, or the result is non-finite.
 */
export function feeAprPctFrom24h(fees24hUsd: number | null, tvlUsd: number | null): number | null {
  if (fees24hUsd === null || tvlUsd === null || tvlUsd <= 0) return null;
  const apr = (fees24hUsd * 365 * 100) / tvlUsd;
  return Number.isFinite(apr) ? apr : null;
}

function errorMessage<T>(error: T): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * GET + decode JSON without ever throwing. Network rejection, timeout,
 * non-2xx HTTP status and malformed JSON all map to `{ ok: false, error }`.
 */
export async function fetchReadonlyJson(
  url: string,
  options?: ReadonlyRequestOptions,
): Promise<JsonFetchResult> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const configuredTimeout = options?.timeoutMs;
  const timeoutMs =
    configuredTimeout !== undefined && Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : DEFAULT_READONLY_TIMEOUT_MS;
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    try {
      const body: unknown = await response.json();
      return { ok: true, body };
    } catch (error) {
      return { ok: false, error: `invalid JSON: ${errorMessage(error)}` };
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export function resolveBaseUrl(configured: string | undefined, fallback: string): string {
  if (configured === undefined) return fallback;
  const trimmed = configured.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : fallback;
}
