import type { JsonValue } from "./types.js";

export interface SystemOneRateLimitDiagnostic {
  readonly status: number;
  readonly retryAfterMs: number | null;
  readonly bodyClass: string;
}

const SYSTEMONE_RETRY_AFTER_CAP_MS = 5_000;

/** Parse a Retry-After header (delta-seconds or HTTP-date), capped. */
export function parseSystemOneRetryAfterMs(
  raw: string | null,
  nowMs = Date.now(),
  capMs: number = SYSTEMONE_RETRY_AFTER_CAP_MS,
): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.min(Math.max(0, seconds) * 1000, capMs);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - nowMs), capMs);
  }
  return null;
}

function asRecord(value: JsonValue | undefined): { readonly [key: string]: JsonValue } | null {
  if (value === undefined || Object.prototype.toString.call(value) !== "[object Object]")
    return null;
  // SAFETY: object-tag check proves a JSON object map.
  return value as { readonly [key: string]: JsonValue };
}

function isStringLike(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

// oxlint-disable-next-line complexity -- sanitized error-token classification over envelope variants.
function rateLimitBodyClass(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed === "") return "empty";
  let parsed: JsonValue | null = null;
  try {
    // SAFETY: JSON.parse yields a JSON value graph by definition.
    parsed = JSON.parse(trimmed) as JsonValue;
  } catch {
    parsed = null;
  }
  if (parsed === null) {
    const length = trimmed.length;
    return length <= 200 ? "text:small" : length <= 2_000 ? "text:medium" : "text:large";
  }
  const record = asRecord(parsed);
  const error = record === null ? null : asRecord(record.error);
  const candidates = [error?.code, error?.type, error?.status, record?.code, record?.type];
  for (const candidate of candidates) {
    if (!isStringLike(candidate)) continue;
    const token = candidate.trim().toLowerCase();
    if (/^[a-z0-9][a-z0-9._-]{0,39}$/.test(token)) return `json:${token}`;
  }
  return "json:unknown";
}

/**
 * Outage-triage summary for a 429 response: HTTP status, capped Retry-After
 * and a sanitized body class (JSON error code/type token or size bucket).
 * The raw body is never retained or logged — it can echo request metadata.
 */
export function summarizeSystemOneRateLimit(
  status: number,
  retryAfterRaw: string | null,
  bodyText: string,
  nowMs = Date.now(),
): SystemOneRateLimitDiagnostic {
  return {
    status,
    retryAfterMs: parseSystemOneRetryAfterMs(retryAfterRaw, nowMs),
    bodyClass: rateLimitBodyClass(bodyText),
  };
}
