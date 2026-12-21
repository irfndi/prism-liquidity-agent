import { createLogger } from "./logger.js";
import type { FetchLike } from "./token-risk-service.js";

/**
 * Blizz wallet-quality overlay (roadmap #500): an opt-in, advisory, fail-open
 * filter over the copy-signal consumer's bounded (≤0.05) confidence boost.
 *
 * Blizz grades COIN-trading wallets, not DLMM LP skill. The only verdict
 * that changes anything here is `do_not_copy`, and it only removes an
 * allowlisted wallet from the boost set — it never sizes, vetoes, or exits
 * anything. `watch`, `no_data`, unknown verdicts, and every transport or
 * parse failure fail OPEN to the legacy allowlisted behaviour, because a
 * legitimate LP creator may have no pump.fun coin cycles at all.
 *
 * Plain exported functions with an injectable `FetchLike` (mirroring
 * `token-risk-service.ts`): no Effect service, so no layer ripple. The API
 * key is sent only over HTTPS anywhere or plain HTTP to a loopback host
 * (mirroring `shouldSendCopySignalToken`); it is never logged.
 */

const logger = createLogger("blizz-wallets");

const DEFAULT_BASE_URL = "https://blizz.id/api/v1";
const BATCH_SIZE = 10;
const PER_REQUEST_TIMEOUT_MS = 15_000;
const OVERALL_BUDGET_MS = 20_000;
const MAX_DISPLAY_TEXT_LENGTH = 200;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export type BlizzAssessPeriodDays = 7 | 14 | 30;

export type BlizzVerdictCode =
  | "copy_small"
  | "copy_buys_set_stops"
  | "watch"
  | "do_not_copy"
  | "no_data";

export type BlizzTier = "elite" | "tier2" | "tier3" | null;

export type BlizzGateStatus = "pass" | "fail" | "unknown";

export interface BlizzGateAssessment {
  readonly id: string;
  readonly title: string | null;
  readonly status: BlizzGateStatus;
  readonly reason: string | null;
}

export interface BlizzWalletAssessment {
  readonly wallet: string;
  readonly verdictCode: BlizzVerdictCode | null;
  readonly tier: BlizzTier;
  readonly headline: string | null;
  readonly period: BlizzAssessPeriodDays;
  readonly gates: ReadonlyArray<BlizzGateAssessment>;
}

/** Structural settings the overlay consults; `AppConfig` satisfies this without coupling. */
export interface BlizzAssessSettings {
  readonly blizzApiKey?: string | undefined;
  readonly blizzApiUrl?: string | undefined;
  readonly blizzWalletAssessEnabled?: boolean | undefined;
  readonly blizzWalletAssessPeriodDays?: number | undefined;
}

/** One batch request's outcome. `raw` is the parsed JSON body on HTTP 2xx, else null. */
export interface BlizzBatchOutcome {
  readonly raw: unknown;
  readonly httpStatus: number | null;
  readonly error: string | null;
  readonly errorDescription: string | null;
  readonly requestId: string | null;
}

/** Optional assess hooks. `onBatchFailure` lets a caller-side cache distinguish a genuine empty result from a transport failure (negative backoff) without changing the fail-open map contract. */
export interface BlizzAssessOptions {
  readonly onBatchFailure?: (() => void) | undefined;
}

// ─── Settings helpers ────────────────────────────────────────────────────────

/** Resolve a configured period to a valid Blizz period; anything else falls back to 14. */
export function resolveBlizzAssessPeriodDays<T>(value: T): BlizzAssessPeriodDays {
  const asNumber = readFiniteNumber(value);
  if (asNumber === 7 || asNumber === 30) return asNumber;
  const asString = readString(value);
  if (asString === "7") return 7;
  if (asString === "30") return 30;
  return 14;
}

/** Normalize a configured base URL: default when empty/unusable, trailing slashes stripped. */
export function normalizeBlizzApiUrl(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return DEFAULT_BASE_URL;
  return trimmed.replace(/\/+$/, "");
}

/**
 * True only when the API key may leave this process: a non-empty key headed
 * to HTTPS anywhere or plain HTTP on a loopback host (the copy-feed token
 * rule). A remote cleartext endpoint omits the key — and the consumer
 * overlay skips the fetch entirely rather than burning a guaranteed 401.
 */
export function shouldSendBlizzApiKey(settings: BlizzAssessSettings): boolean {
  const key = settings.blizzApiKey ?? "";
  if (key.trim().length === 0) return false;
  try {
    const url = new URL(normalizeBlizzApiUrl(settings.blizzApiUrl));
    return url.protocol === "https:" || LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/** Only `do_not_copy` disqualifies. Every other verdict (and unknown) fails open. */
export function isBlizzDisqualified(code: BlizzVerdictCode | null | undefined): boolean {
  return code === "do_not_copy";
}

/**
 * Pure boost-inclusion predicate (Lean twin `blizz_boost_included`): a wallet
 * contributes to the copy-signal boost iff it is allowlisted and its Blizz
 * verdict — when known — is not `do_not_copy`. Unknown verdicts include.
 */
export function blizzBoostIncluded(
  allowlisted: boolean,
  verdictCode: BlizzVerdictCode | null | undefined,
): boolean {
  return allowlisted && !isBlizzDisqualified(verdictCode);
}

// ─── Defensive response parsing ──────────────────────────────────────────────

interface RawBlizzEntry {
  readonly wallet: unknown;
  readonly period: unknown;
  readonly tier: unknown;
  readonly headline: unknown;
  readonly verdict: unknown;
  readonly gates: unknown;
}

interface RawBlizzVerdict {
  readonly code: unknown;
  readonly headline: unknown;
}

interface RawBlizzGate {
  readonly id: unknown;
  readonly title: unknown;
  readonly status: unknown;
  readonly reason: unknown;
}

interface RawBlizzAssessBody {
  readonly period: unknown;
  readonly wallets: unknown;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

function readString<T>(value: T): string | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

function readFiniteNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  const n = value as number;
  return Number.isFinite(n) ? n : null;
}

/** Bounded display text only: strip control characters, cap length. Never round-trip raw chain text into decisions. */
function boundedDisplayText<T>(value: T): string | null {
  const text = readString(value);
  if (text === null) return null;
  // oxlint-disable-next-line no-control-regex -- strip control chars from untrusted display text (headlines/gates)
  const cleaned = text.replace(/[\u0000-\u001f\u007f]/g, "");
  if (cleaned.length === 0) return null;
  return cleaned.length > MAX_DISPLAY_TEXT_LENGTH
    ? cleaned.slice(0, MAX_DISPLAY_TEXT_LENGTH)
    : cleaned;
}

function parseVerdictCode<T>(value: T): BlizzVerdictCode | null {
  const code = readString(value);
  return code === "copy_small" ||
    code === "copy_buys_set_stops" ||
    code === "watch" ||
    code === "do_not_copy" ||
    code === "no_data"
    ? code
    : null;
}

function parseTier<T>(value: T): BlizzTier {
  const tier = readString(value);
  return tier === "elite" || tier === "tier2" || tier === "tier3" ? tier : null;
}

function parseGates<T>(value: T): ReadonlyArray<BlizzGateAssessment> {
  if (!Array.isArray(value)) return [];
  const gates: BlizzGateAssessment[] = [];
  for (const entry of value) {
    if (!isNonNullObject(entry)) continue;
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const gate = entry as RawBlizzGate;
    const id = readString(gate.id);
    if (id !== "record" && id !== "current" && id !== "copyable" && id !== "cuts_losses") {
      continue;
    }
    const status = readString(gate.status);
    gates.push({
      id,
      title: boundedDisplayText(gate.title),
      status: status === "pass" || status === "fail" ? status : "unknown",
      reason: boundedDisplayText(gate.reason),
    });
  }
  return gates;
}

function parseEntry<T>(
  value: T,
  requested: ReadonlySet<string>,
  topPeriod: number | null,
  period: BlizzAssessPeriodDays,
): BlizzWalletAssessment | null {
  if (!isNonNullObject(value)) return null;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const entry = value as RawBlizzEntry;
  const wallet = readString(entry.wallet);
  if (wallet === null || !requested.has(wallet)) return null;
  const entryPeriod = readFiniteNumber(entry.period) ?? topPeriod;
  if (entryPeriod !== period) return null;
  let verdictCode: BlizzVerdictCode | null = null;
  let verdictHeadline: string | null = null;
  if (isNonNullObject(entry.verdict)) {
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const verdict = entry.verdict as RawBlizzVerdict;
    verdictCode = parseVerdictCode(verdict.code);
    verdictHeadline = boundedDisplayText(verdict.headline);
  }
  return {
    wallet,
    verdictCode,
    tier: parseTier(entry.tier),
    headline: boundedDisplayText(entry.headline) ?? verdictHeadline,
    period,
    gates: parseGates(entry.gates),
  };
}

/**
 * Parse one `POST /wallets/assess` response body for the requested wallets.
 * Strict and total: non-object bodies, a non-array `wallets`, period
 * mismatches, unrequested wallets, and unparseable entries all stay UNKNOWN
 * (absent from the map) so callers fail open. Extra fields (`metrics`,
 * `suggested_order`, `notes`) are ignored by construction. Never throws.
 */
export function parseBlizzAssessResponse<T>(
  raw: T,
  requested: ReadonlyArray<string>,
  periodDays: number,
): Map<string, BlizzWalletAssessment> {
  const result = new Map<string, BlizzWalletAssessment>();
  try {
    if (!isNonNullObject(raw)) return result;
    const period = resolveBlizzAssessPeriodDays(periodDays);
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const body = raw as RawBlizzAssessBody;
    const topPeriod = readFiniteNumber(body.period);
    if (topPeriod !== null && topPeriod !== period) return result;
    if (!Array.isArray(body.wallets)) return result;
    const wanted = new Set(requested);
    for (const entry of body.wallets) {
      const parsed = parseEntry(entry, wanted, topPeriod, period);
      if (parsed !== null && !result.has(parsed.wallet)) result.set(parsed.wallet, parsed);
    }
  } catch {
    // Defensive by contract: any unexpected shape degrades to unknown, never a throw.
    return new Map();
  }
  return result;
}

// ─── Batch fetch ─────────────────────────────────────────────────────────────

function boundedErrorField<T>(value: T): string | null {
  const text = boundedDisplayText(value);
  return text;
}

/** Scrub the configured API key out of server-echoed text (a compromised endpoint could echo the Authorization header back in error fields). */
function scrubSecret(text: string | null, secret: string): string | null {
  if (text === null || secret.length === 0) return text;
  return text.split(secret).join("***");
}

interface RawBlizzErrorBody {
  readonly error: unknown;
  readonly error_description: unknown;
  readonly request_id: unknown;
}

async function readErrorOutcome(res: Response, secret: string): Promise<BlizzBatchOutcome> {
  let error: string | null = null;
  let errorDescription: string | null = null;
  let requestId: string | null = null;
  try {
    const body: unknown = await res.json();
    if (isNonNullObject(body)) {
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const parsed = body as RawBlizzErrorBody;
      error = scrubSecret(boundedErrorField(parsed.error), secret);
      errorDescription = scrubSecret(boundedErrorField(parsed.error_description), secret);
      requestId = scrubSecret(boundedErrorField(parsed.request_id), secret);
    }
  } catch {
    // Non-JSON error bodies keep the numeric status only.
  }
  return { raw: null, httpStatus: res.status, error, errorDescription, requestId };
}

/**
 * Fetch ONE assess batch (≤10 wallets; callers chunk). Never throws: network,
 * timeout, and HTTP failures return an outcome with `raw: null` and the
 * bounded status/error/request_id diagnostics (never the API key). The key
 * is sent only when {@link shouldSendBlizzApiKey} allows it; a missing key
 * short-circuits to a `missing_api_key` outcome without any HTTP call. This
 * low-level fetch deliberately still runs against a remote-HTTP URL (without
 * the header); the CLI refuses remote-cleartext URLs itself before calling,
 * and the consumer overlay adds its own zero-call remote-HTTP skip on top.
 */
export async function fetchBlizzAssessBatch(
  wallets: ReadonlyArray<string>,
  settings: BlizzAssessSettings,
  fetchImpl?: FetchLike,
): Promise<BlizzBatchOutcome> {
  const key = (settings.blizzApiKey ?? "").trim();
  if (key.length === 0) {
    return {
      raw: null,
      httpStatus: null,
      error: "missing_api_key",
      errorDescription: null,
      requestId: null,
    };
  }
  const period = resolveBlizzAssessPeriodDays(settings.blizzWalletAssessPeriodDays);
  const url = `${normalizeBlizzApiUrl(settings.blizzApiUrl)}/wallets/assess`;
  const headers: Record<string, string> = {};
  headers["content-type"] = "application/json";
  if (shouldSendBlizzApiKey(settings)) headers.authorization = `Bearer ${key}`;
  const doFetch =
    fetchImpl ?? ((input: string | URL | Request, init?: RequestInit) => fetch(input, init));
  try {
    const res = await doFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ wallets: [...wallets], period }),
      signal: AbortSignal.timeout(PER_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return await readErrorOutcome(res, key);
    const raw: unknown = await res.json();
    return { raw, httpStatus: res.status, error: null, errorDescription: null, requestId: null };
  } catch (err) {
    return {
      raw: null,
      httpStatus: null,
      error:
        err instanceof Error ? scrubSecret(boundedDisplayText(err.message), key) : "request_failed",
      errorDescription: null,
      requestId: null,
    };
  }
}

interface DetailedAssessResult {
  readonly assessments: Map<string, BlizzWalletAssessment>;
  readonly failed: boolean;
}

/**
 * Detailed fail-open assess used by both the consumer wrapper and the CLI
 * cache: sequential batches of 10 under one ~20s overall budget (the server
 * queue can wait 10s per request; wallets past the deadline stay unknown).
 * Any transport batch failure marks the whole result failed so the cache
 * negative-backs-off instead of pinning a partial picture for the full TTL.
 * An HTTP 200 whose shape is unusable (bad top-level shape, period
 * mismatch, empty) and which yields ZERO usable assessments for the
 * requested wallets also counts as a failure (60s backoff); a partial 200
 * assessing at least one requested wallet caches normally and the missing
 * wallets stay unknown (fail-open).
 */
interface AssessPrecheck {
  readonly unique: ReadonlyArray<string>;
  readonly period: BlizzAssessPeriodDays;
}

/** Cheap gates before any HTTP: no wallets, disabled, or keyless assessments are quietly empty; a remote-cleartext URL counts as a failure (key would be omitted). */
function assessPrecheck(
  wallets: ReadonlyArray<string>,
  settings: BlizzAssessSettings,
  options?: BlizzAssessOptions,
): AssessPrecheck | DetailedAssessResult {
  const assessments = new Map<string, BlizzWalletAssessment>();
  const unique = [...new Set(wallets.filter((w) => w.length > 0))];
  if (unique.length === 0) return { assessments, failed: false };
  if (settings.blizzWalletAssessEnabled === false) return { assessments, failed: false };
  if ((settings.blizzApiKey ?? "").trim().length === 0) return { assessments, failed: false };
  if (!shouldSendBlizzApiKey(settings)) {
    logger.warn(
      "Blizz wallet assess skipped: BLIZZ_API_URL is not HTTPS or loopback, so the API key would be omitted — failing open (boost unchanged)",
      { wallets: unique.length },
    );
    options?.onBatchFailure?.();
    return { assessments, failed: true };
  }
  return { unique, period: resolveBlizzAssessPeriodDays(settings.blizzWalletAssessPeriodDays) };
}

function deadlineExceeded(
  deadline: number,
  unique: ReadonlyArray<string>,
  fetched: number,
): boolean {
  if (Date.now() <= deadline) return false;
  logger.warn(
    "Blizz wallet assess exceeded its overall budget — remaining wallets unknown (fail-open)",
    { wallets: unique.length, fetched },
  );
  return true;
}

interface BatchAssessOutcome {
  readonly transportFailed: boolean;
  readonly unusable200: boolean;
}

/** Fetch and merge one batch; classifies transport failure vs unusable-200 vs usable. */
async function assessOneBatch(
  batch: ReadonlyArray<string>,
  settings: BlizzAssessSettings,
  period: BlizzAssessPeriodDays,
  fetchImpl: FetchLike | undefined,
  options: BlizzAssessOptions | undefined,
  assessments: Map<string, BlizzWalletAssessment>,
): Promise<BatchAssessOutcome> {
  const outcome = await fetchBlizzAssessBatch(batch, settings, fetchImpl);
  if (outcome.raw === null) {
    options?.onBatchFailure?.();
    logger.warn("Blizz wallet assess batch failed — those wallets stay unknown (fail-open)", {
      wallets: batch.length,
      status: outcome.httpStatus,
      error: outcome.error,
      requestId: outcome.requestId,
    });
    return { transportFailed: true, unusable200: false };
  }
  const parsed = parseBlizzAssessResponse(outcome.raw, batch, period);
  if (parsed.size === 0) {
    logger.warn(
      "Blizz wallet assess returned an unusable 200 response — those wallets stay unknown (fail-open)",
      { wallets: batch.length, status: outcome.httpStatus },
    );
    return { transportFailed: false, unusable200: true };
  }
  for (const [wallet, assessment] of parsed) {
    assessments.set(wallet, assessment);
  }
  return { transportFailed: false, unusable200: false };
}

async function assessBatches(
  unique: ReadonlyArray<string>,
  period: BlizzAssessPeriodDays,
  settings: BlizzAssessSettings,
  fetchImpl: FetchLike | undefined,
  options: BlizzAssessOptions | undefined,
  assessments: Map<string, BlizzWalletAssessment>,
): Promise<{ failed: boolean; sawUnusable200: boolean }> {
  const deadline = Date.now() + OVERALL_BUDGET_MS;
  let failed = false;
  let sawUnusable200 = false;
  for (let start = 0; start < unique.length; start += BATCH_SIZE) {
    if (deadlineExceeded(deadline, unique, assessments.size)) {
      failed = true;
      options?.onBatchFailure?.();
      break;
    }
    const batch = unique.slice(start, start + BATCH_SIZE);
    const outcome = await assessOneBatch(batch, settings, period, fetchImpl, options, assessments);
    failed = failed || outcome.transportFailed;
    sawUnusable200 = sawUnusable200 || outcome.unusable200;
  }
  return { failed, sawUnusable200 };
}

async function assessDetailed(
  wallets: ReadonlyArray<string>,
  settings: BlizzAssessSettings,
  fetchImpl?: FetchLike,
  options?: BlizzAssessOptions,
): Promise<DetailedAssessResult> {
  const assessments = new Map<string, BlizzWalletAssessment>();
  const precheck = assessPrecheck(wallets, settings, options);
  if (!("unique" in precheck)) return precheck;
  const { unique, period } = precheck;
  const { failed, sawUnusable200 } = await assessBatches(
    unique,
    period,
    settings,
    fetchImpl,
    options,
    assessments,
  );
  if (!failed && sawUnusable200 && assessments.size === 0) {
    options?.onBatchFailure?.();
    return { assessments, failed: true };
  }
  return { assessments, failed };
}

/**
 * Consumer-path assess: deduped sequential batches of 10, fail-open. Returns
 * an empty/partial map on any failure and NEVER throws. Disabled, keyless,
 * empty-wallet, and remote-cleartext configurations make zero HTTP calls.
 * (The CLI uses {@link fetchBlizzAssessBatch} + {@link parseBlizzAssessResponse}
 * directly so it can surface 401/403 as structured errors instead.)
 */
export async function assessBlizzWallets(
  wallets: ReadonlyArray<string>,
  settings: BlizzAssessSettings,
  fetchImpl?: FetchLike,
  options?: BlizzAssessOptions,
): Promise<Map<string, BlizzWalletAssessment>> {
  try {
    const detailed = await assessDetailed(wallets, settings, fetchImpl, options);
    return detailed.assessments;
  } catch {
    options?.onBatchFailure?.();
    return new Map();
  }
}

// The 15-minute positive TTL / 60-second failure backoff cache lives in the
// copy-signal consumer closure (`engine/copy-trading-signals.ts`), keyed by
// url|period|wallets|enabled — it is the only production caller and keeps
// the hot-reload projection in one place.
