import * as Effect from "effect/Effect";
import { createLogger } from "./logger.js";
import { TxSendAmbiguityError, underlyingErrorMessage } from "./errors.js";
import { RPC_SECRET_ENV_KEYS, redactConfiguredSecrets, redactRpcText } from "./rpc-url.js";
import { jitteredBackoffDelayMs } from "./rpc-scale-resilience.js";
import type { JsonValue } from "./types.js";

const logger = createLogger("adapter-retry");

interface UnknownRecord {
  readonly [key: string]: JsonValue;
}

function isObject<T>(err: T): err is UnknownRecord & T {
  return err !== null && err instanceof Object && !(err instanceof Function);
}

function hasCode<T>(err: T): err is { readonly code: number } & T {
  return isObject(err) && "code" in err && isNumberLike(err.code);
}

function hasMessage<T>(err: T): err is { readonly message: string } & T {
  return isObject(err) && "message" in err && isStringLike(err.message);
}

function tagOf<T>(err: T): string | null {
  return isObject(err) && "tag" in err && isStringLike(err.tag) ? err.tag : null;
}

function nameOf<T>(err: T): string | null {
  return isObject(err) && "name" in err && isStringLike(err.name) ? err.name : null;
}

function isStringLike<T>(value: T): value is string & T {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isNumberLike<T>(value: T): value is number & T {
  return Object.prototype.toString.call(value) === "[object Number]";
}

/** A `Headers#get`-style accessor, after the value's function-ness is verified. */
type HeaderGetter = (name: string) => string;

function isGetter(value: JsonValue | undefined): value is JsonValue & HeaderGetter {
  return Object.prototype.toString.call(value) === "[object Function]";
}

const RETRY_AFTER_MAX_MS = 300_000;

export function retryAfterMs<T>(err: T): number | undefined {
  if (!isObject(err)) return undefined;
  const headers = err["headers"];
  const response = err["response"];
  const responseHeaders = isObject(response) ? response["headers"] : undefined;
  const getHeader = <T>(value: T): string | null => {
    if (!isObject(value)) return null;
    const getter = value["get"];
    if (isGetter(getter)) {
      try {
        // Native `Headers.get` throws "Can only call Headers.get on instances
        // of Headers" when invoked detached (`getter("retry-after")`), so bind
        // `this` back to the headers object. Method-call form is also covered.
        const result = getter.call(value, "retry-after");
        if (isStringLike(result)) return result;
      } catch {
        // Fall through to the direct property lookup on malformed header shapes.
      }
    }
    const direct = value["retry-after"] ?? value["Retry-After"];
    if (isStringLike(direct)) return direct;
    if (isNumberLike(direct)) return String(direct);
    return null;
  };
  const header = getHeader(headers) ?? getHeader(responseHeaders);
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, RETRY_AFTER_MAX_MS);
  }
  const retryAt = Date.parse(header);
  if (Number.isFinite(retryAt)) {
    return Math.min(Math.max(0, retryAt - Date.now()), RETRY_AFTER_MAX_MS);
  }
  return undefined;
}

const retryLogState = new Map<string, { lastLoggedAt: number; suppressed: number }>();
const RETRY_LOG_INTERVAL_MS = 10_000;
const RETRY_LOG_MAX_ENTRIES = 512;

/** Structured warn payload for a suppressed-retry log line. */
type RetryLogLine = {
  error: string;
  suppressedRetries?: number;
};

function errorMessage<T>(err: T): string {
  if (hasMessage(err)) return err.message;
  if (isObject(err)) {
    try {
      return JSON.stringify(err);
    } catch {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      return String(err as unknown);
    }
  }
  return String(err);
}

export function safeErrorMessage<T>(err: T): string {
  const message = errorMessage(err)
    .replace(/([?&](?:api[-_]?key|token|authorization)=)[^&\s]+/gi, "$1***")
    .replace(/((?:bearer|basic|digest|token)\s+)[^\s]+/gi, "$1***")
    .replace(/\b(x-api-(?:key|token|secret)|x-auth-token)\s*[:=]\s*[^\s,;]+/gi, "$1: ***")
    .replace(/\b(authorization)\s*[:=]\s*[^\r\n]+/gi, "$1: ***")
    .replace(
      /(?<![?&])(["']?(?:api[-_]?key|secret|password|token|authorization)["']?\s*[:=]\s*["']?)[^"',\s}]+/gi,
      "$1***",
    );
  return redactRpcText(redactConfiguredSecrets(message, RPC_SECRET_ENV_KEYS)).replace(
    /(https?:\/\/)[^/@\s]+@/gi,
    "$1***@",
  );
}

function logRetry<T>(err: T, message: string): void {
  const now = Date.now();
  const key = safeErrorMessage(err);
  const previous = retryLogState.get(key);
  if (previous && now - previous.lastLoggedAt < RETRY_LOG_INTERVAL_MS) {
    previous.suppressed++;
    return;
  }
  const suppressed = previous?.suppressed ?? 0;
  if (!previous && retryLogState.size >= RETRY_LOG_MAX_ENTRIES) {
    const oldest = retryLogState.keys().next().value;
    if (oldest !== undefined) retryLogState.delete(oldest);
  }
  retryLogState.set(key, { lastLoggedAt: now, suppressed: 0 });
  const entry: RetryLogLine = { error: key };
  if (suppressed > 0) entry.suppressedRetries = suppressed;
  logger.warn(message, entry);
}

export function isRetriableError<T>(err: T): boolean {
  if (hasCode(err) && (err.code === 429 || err.code === -32005)) return true;
  if (hasMessage(err)) {
    const msg = err.message.toLowerCase();
    if (msg.includes("429") || msg.includes("rate limit") || msg.includes("too many requests")) {
      return true;
    }
    if (msg.includes("rpc request timeout")) return true;
  }
  return false;
}

export function isRateLimitError<T>(err: T): boolean {
  if (hasCode(err) && (err.code === 429 || err.code === -32005)) return true;
  if (hasMessage(err)) {
    const msg = err.message.toLowerCase();
    return msg.includes("429") || msg.includes("rate limit") || msg.includes("too many requests");
  }
  return false;
}

// ─── RPC / network error classifier ──────────────────────────────────────────
// Returns true for errors that indicate transient RPC or network unavailability.
// These should trip the circuit breaker; business-logic / validation errors should not.

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "ENETUNREACH",
  "EPIPE",
  "EAI_AGAIN",
]);

/** Rate-limit phrasing surfaced in error messages (order = match priority). */
const RATE_LIMIT_MESSAGE_PHRASES: readonly string[] = ["429", "rate limit", "too many requests"];

/** Fetch/network failure phrases surfacing in TypeError messages. */
const FETCH_FAILURE_PHRASES: readonly string[] = [
  "fetch failed",
  "network",
  "econnrefused",
  "enotfound",
];

// web3.js surfaces a non-OK fetch as either "400 Bad Request: ..." (bare
// status) or "HTTP 502 Bad Gateway"; both are endpoint-level failures.
const HTTP_STATUS_MESSAGE_PATTERN = /(?:^|\s)(?:HTTP\s+)?[45]\d{2}\b/;

export function isCircuitBreakerOpenError<T>(err: T): boolean {
  return (
    isObject(err) &&
    (err["tag"] === "CircuitBreakerOpenError" || err["name"] === "CircuitBreakerOpenError")
  );
}

function hasNetworkErrorCode<T>(err: T): boolean {
  // Node.js system errors with a code like ECONNREFUSED, ETIMEDOUT, etc.
  return isObject(err) && isStringLike(err.code) && NETWORK_ERROR_CODES.has(err.code);
}

/** Long quarantine for rejected/prepaid-exhausted endpoints (401/402/403). */
export const AUTH_QUOTA_QUARANTINE_MS = 30 * 60_000;
const AUTH_QUOTA_STATUSES: ReadonlySet<number> = new Set([401, 402, 403]);

function numericHttpStatus<T>(err: T): number | null {
  if (!isObject(err)) return null;
  const candidates: unknown[] = [err["code"], err["status"], err["statusCode"]];
  const response = err["response"];
  if (isObject(response)) candidates.push(response["status"], response["statusCode"]);
  for (const candidate of candidates) {
    if (
      isNumberLike(candidate) &&
      Number.isFinite(candidate) &&
      candidate >= 100 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  return null;
}

const BATCH_ACCOUNT_LIMIT_PATTERNS: ReadonlyArray<RegExp> = [
  /maximum of \d+ accounts/i,
  /too many accounts/i,
];

/**
 * Provider per-request account-count limit (e.g. `-32602` / "A maximum of 10
 * accounts is allowed"). The request was valid but too wide for this leg's
 * batch cap, so it is an endpoint capability failure — not an auth/quota
 * rejection that deserves a long quarantine or breaker strike.
 */
function isBatchAccountLimitError<T>(err: T): boolean {
  if (!hasMessage(err)) return false;
  return BATCH_ACCOUNT_LIMIT_PATTERNS.some((pattern) => pattern.test(err.message));
}

/** 401/403 (bad key) and 402 (credits exhausted): park the leg for a long window. */
export function isAuthOrQuotaError<T>(err: T): boolean {
  if (isBatchAccountLimitError(err)) return false;
  if (hasCode(err) && AUTH_QUOTA_STATUSES.has(err.code)) return true;
  const status = numericHttpStatus(err);
  if (status !== null && AUTH_QUOTA_STATUSES.has(status)) return true;
  if (hasMessage(err)) {
    const msg = err.message;
    if (/\b(?:HTTP\s+|status(?:\s+code)?\s*[:=]?\s*)?(?:401|402|403)\b/i.test(msg)) {
      if (
        /unauthorized|forbidden|payment|credits?|quota|api key|api-key|rate|plan|exhaust/i.test(msg)
      ) {
        return true;
      }
      if (/\b(?:HTTP\s+)?40[123]\b/.test(msg)) return true;
    }
  }
  return false;
}

const CAPABILITY_MESSAGE_PHRASES: ReadonlyArray<string> = [
  "-32601",
  "method not found",
  "method not supported",
  "method is not supported",
  "unsupported method",
  "method disabled",
  "method is disabled",
  "method does not exist",
  "not available on this endpoint",
  "excluded from account secondary indexes",
  "rpc method unavailable for key",
];

/**
 * JSON-RPC batch rejection (HTTP 400 / -32600). Some keyless providers —
 * Pocket's public Solana portal among them — reject a top-level batch array
 * with `solana: missing or empty method field` instead of parsing each item.
 * That is an endpoint capability gap, not a transient outage: the caller
 * falls back to individual reads and the adapter disables batch on that leg.
 */
/** Wording a provider uses when it refuses the batch PROTOCOL itself. */
const BATCH_REJECTION_PHRASES = [
  "not supported",
  "unsupported",
  "disabled",
  "not allowed",
  "invalid request",
  "invalid batch",
  "batch invalid",
] as const;

/**
 * A provider refusal of the requested account-data ENCODING (e.g.
 * "unsupported encoding: base64+zstd"). Distinct from a batch-protocol
 * capability failure: the same endpoint still accepts JSON-RPC batches, so
 * callers downgrade the payload encoding instead of disabling batching.
 */
export function isUnsupportedEncodingError<T>(err: T): boolean {
  if (!hasMessage(err)) return false;
  const msg = err.message.toLowerCase();
  if (!msg.includes("encoding")) return false;
  return msg.includes("unsupported") || msg.includes("not supported") || msg.includes("invalid");
}

export function isJsonRpcBatchUnsupportedError<T>(err: T): boolean {
  if (!hasMessage(err)) return false;
  // A refused payload ENCODING is not a refused batch protocol: the endpoint
  // accepts batches, so learning `supportsBatch = false` from it would skip a
  // healthy leg for the rest of the process (BR33 downgrade handles it).
  if (isUnsupportedEncodingError(err)) return false;
  const msg = err.message.toLowerCase();
  // Pocket/Solana rejects a top-level batch array with this exact message.
  if (msg.includes("missing or empty method field")) return true;
  if (!msg.includes("batch")) return false;
  // Only explicit batch-protocol rejections are capability failures. Local
  // response-validation errors (e.g. "RPC batch account slice invalid") must
  // never learn the endpoint as batch-incapable.
  return BATCH_REJECTION_PHRASES.some((phrase) => msg.includes(phrase));
}

/** JSON-RPC method-not-found / provider-disabled / batch-limit capability failures rotate to the next leg. */
export function isEndpointCapabilityError<T>(err: T): boolean {
  if (hasCode(err) && err.code === -32601) return true;
  if (isBatchAccountLimitError(err)) return true;
  if (isJsonRpcBatchUnsupportedError(err)) return true;
  if (!hasMessage(err)) return false;
  const msg = err.message.toLowerCase();
  return CAPABILITY_MESSAGE_PHRASES.some((phrase) => msg.includes(phrase));
}

/**
 * Submission evidence across one MULTI-LEG send operation.
 *
 * A single leg's final error cannot describe every attempt: if endpoint A
 * received the bytes but its response was lost (timeout/reset/5xx), the adapter
 * tries endpoint B. When B then answers with a definite preflight refusal, its
 * error proves only that B never submitted — A's copy may still land. The
 * tracker keeps the ambiguity so the terminal error stays unresolved instead of
 * letting a later provider-local refusal (or a breaker error) erase it.
 */
export class SendSubmissionEvidence {
  private ambiguous: Error | null = null;

  /** Record one failed attempt; true when it may already have forwarded the bytes. */
  record(err: Error): boolean {
    const mayHaveSent = isAmbiguousSendFailure(err);
    if (mayHaveSent && this.ambiguous === null) this.ambiguous = err;
    return mayHaveSent;
  }

  /** Terminal error for the operation: an earlier ambiguity outranks a definite refusal. */
  terminal(err: Error): Error {
    const earlier = this.ambiguous;
    if (earlier === null || isAmbiguousSendFailure(err)) return err;
    return new TxSendAmbiguityError({
      message: `an earlier send attempt may have forwarded the bytes (${underlyingErrorMessage(earlier)}); the final error does not prove non-submission`,
      cause: err,
      // The final leg's error is what routes the payload, not the ambiguity:
      // a refusal withholds the read pool while the landing stays unresolved.
      // A breaker/auth/capability error keeps the read-pool fallback open.
      readPoolWithheld: isSendRefusal(err),
    });
  }
}

/**
 * A definite NON-SEND that is a policy/preflight refusal of the payload (as
 * opposed to a breaker error, which means the endpoint is unavailable).
 * Failover-eligible errors and anything ambiguous are never refusals.
 */
function isSendRefusal<T>(err: T): boolean {
  if (isCircuitBreakerOpenError(err)) return false;
  if (isAmbiguousSendFailure(err)) return false;
  return !isSendRpcFailoverError(err);
}

/** Error responses that safely fail over a raw transaction send to another leg (same bytes). */
export function isSendRpcFailoverError<T>(err: T): boolean {
  return isRpcNetworkError(err) || isAuthOrQuotaError(err) || isEndpointCapabilityError(err);
}

/**
 * A raw-send failure that cannot PROVE the signed bytes never reached a
 * provider (the request may have been forwarded before the response was lost).
 *
 * Definite non-sends are excluded: a circuit-breaker refusal never issued the
 * request, and auth/quota/capability rejections are answered by the provider
 * before forwarding. Everything else classified as a transport/endpoint failure
 * (timeout, reset, 5xx, fetch failure) is ambiguous: the transaction may still
 * land, so the caller must keep its signature and treat the outcome as
 * unresolved instead of rolling back / retrying a replacement.
 */
export function isAmbiguousSendFailure<T>(err: T): boolean {
  // A send operation that OBSERVED a possibly-forwarded attempt keeps that
  // evidence even when its final provider answered with a definite refusal or a
  // breaker error: the earlier copy may still land.
  if (err instanceof TxSendAmbiguityError) return true;
  if (isCircuitBreakerOpenError(err)) return false;
  if (isRpcBudgetExhaustedError(err)) return false;
  if (isAuthOrQuotaError(err) || isEndpointCapabilityError(err)) return false;
  return isRpcNetworkError(err);
}

/** HTTP-level: 429 (rate limit), any other 4xx client error (a provider
 * rejecting the request — e.g. DRPC's "chain is not available on free plan"
 * 400), and 5xx server errors. All of these mean the ENDPOINT cannot serve
 * the request, so the pool should rotate to the next endpoint rather than
 * fail the call on the first dead endpoint. */
function isEndpointHttpError<T>(err: T): boolean {
  return (
    hasCode(err) && (err.code === 429 || err.code === -32005 || (err.code >= 400 && err.code < 600))
  );
}

function messageIndicatesEndpointFailure<T>(err: T): boolean {
  if (!hasMessage(err)) return false;
  const msg = err.message.toLowerCase();
  return (
    RATE_LIMIT_MESSAGE_PHRASES.some((phrase) => msg.includes(phrase)) ||
    msg.includes("rpc request timeout") ||
    HTTP_STATUS_MESSAGE_PATTERN.test(err.message)
  );
}

/** TypeError from fetch when the network request itself fails (no connection). */
function isFetchNetworkTypeError<T>(err: T): boolean {
  return (
    err instanceof TypeError &&
    FETCH_FAILURE_PHRASES.some((phrase) => err.message.toLowerCase().includes(phrase))
  );
}

export function isRpcNetworkError<T>(err: T): boolean {
  return (
    isCircuitBreakerOpenError(err) ||
    isRpcBudgetExhaustedError(err) ||
    hasNetworkErrorCode(err) ||
    isEndpointHttpError(err) ||
    isAuthOrQuotaError(err) ||
    isEndpointCapabilityError(err) ||
    messageIndicatesEndpointFailure(err) ||
    isFetchNetworkTypeError(err)
  );
}

/**
 * Breaker-strike predicate: only transient endpoint failures count toward
 * the endpoint-wide circuit. Capability errors (an unsupported method) and
 * auth/quota rejections rotate/quarantine the leg on their own; counting
 * them as strikes could open the breaker for a healthy endpoint and block a
 * different method the provider still supports.
 */
export function isCircuitBreakerFailure<T>(err: T): boolean {
  return (
    isRpcNetworkError(err) &&
    !isEndpointCapabilityError(err) &&
    !isAuthOrQuotaError(err) &&
    // A spent allowance is a pacing decision, not an endpoint failure: the leg
    // is healthy, it simply must not be charged again this window.
    !isRpcBudgetExhaustedError(err)
  );
}

interface RetryOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly rateLimitBaseDelayMs?: number;
  /** Total retry-sleep wall-time budget (ms) for one logical call. A retry
   * whose computed delay (exponential + jitter, floored at `Retry-After`)
   * would push cumulative sleep past this budget fails fast with the
   * original error instead of sleeping — Retry-After is honoured only
   * within the budget. Bounds a single 300s Retry-After (or a chain of
   * them) from stalling a whole scan cycle behind one pool's fetch. */
  readonly maxTotalRetryDelayMs?: number;
}

const DEFAULT_RETRY_OPTIONS: Required<Omit<RetryOptions, "rateLimitBaseDelayMs">> & {
  readonly rateLimitBaseDelayMs: number;
} = {
  maxRetries: 5,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  rateLimitBaseDelayMs: 5_000,
  maxTotalRetryDelayMs: 30_000,
};

export function retryEffectWithBackoff<T, E>(
  effect: Effect.Effect<T, E>,
  opts?: RetryOptions,
): Effect.Effect<T, E> {
  const { maxRetries, baseDelayMs, maxDelayMs, rateLimitBaseDelayMs, maxTotalRetryDelayMs } = {
    ...DEFAULT_RETRY_OPTIONS,
    ...opts,
  };

  const attempt = (attemptNumber: number, sleptMs = 0): Effect.Effect<T, E> =>
    effect.pipe(
      Effect.catch((err) => {
        if (attemptNumber >= maxRetries || !isRetriableError(err)) {
          return Effect.fail(err);
        }
        const effectiveBase = isRateLimitError(err) ? rateLimitBaseDelayMs : baseDelayMs;
        const delay = jitteredBackoffDelayMs({
          attempt: attemptNumber,
          baseDelayMs: effectiveBase,
          maxDelayMs,
          retryAfterMs: retryAfterMs(err),
        });
        if (sleptMs + delay > maxTotalRetryDelayMs) {
          return Effect.sync(() =>
            logRetry(
              err,
              `Retriable RPC error (attempt ${attemptNumber + 1}/${maxRetries}), retry sleep budget exhausted (${sleptMs}ms slept + ${delay}ms next > ${maxTotalRetryDelayMs}ms budget), failing without sleeping`,
            ),
          ).pipe(Effect.andThen(Effect.fail(err)));
        }
        return Effect.sync(() =>
          logRetry(
            err,
            `Retriable RPC error (attempt ${attemptNumber + 1}/${maxRetries}), retrying in ${delay}ms`,
          ),
        ).pipe(
          Effect.andThen(Effect.sleep(delay)),
          Effect.andThen(Effect.suspend(() => attempt(attemptNumber + 1, sleptMs + delay))),
        );
      }),
    );

  return Effect.suspend(() => attempt(0));
}

/** Cooldown length after a rate-limit failure: the provider's
 * `Retry-After` when present (already capped at 5 min by `retryAfterMs`),
 * else a 30s fallback matching the RPC circuit breaker's reset timeout. */
const RATE_LIMIT_COOLDOWN_FALLBACK_MS = 30_000;

export function rateLimitCooldownMs<T>(
  err: T,
  fallbackMs = RATE_LIMIT_COOLDOWN_FALLBACK_MS,
): number {
  return retryAfterMs(err) ?? fallbackMs;
}

/**
 * Per-endpoint rate-limit negative cache (AX-X 429 dampening): after an
 * endpoint answers 429/-32005, subsequent calls skip that endpoint for the
 * cooldown window instead of serially re-hammering it pool-by-pool (each
 * with its own retry sleep). Selection-level only — a cooling endpoint is
 * treated exactly like an OPEN circuit-breaker leg (no call, no strike),
 * and a success clears the window. Failing because every leg is cooling
 * surfaces the existing `CircuitBreakerOpenError`, so every caller's
 * current fail-open-with-warning handling (mint authorities, blacklist,
 * token-risk, datapi overlays) is preserved unchanged.
 */
export class RateLimitCooldown {
  private coolingUntilMs = 0;
  private trippedAtMs = 0;

  trip<T>(err: T, nowMs = Date.now(), fallbackMs = RATE_LIMIT_COOLDOWN_FALLBACK_MS): number {
    const untilMs = nowMs + rateLimitCooldownMs(err, fallbackMs);
    if (untilMs > this.coolingUntilMs) {
      this.coolingUntilMs = untilMs;
      this.trippedAtMs = nowMs;
    }
    return Math.max(0, this.coolingUntilMs - nowMs);
  }

  /**
   * Clear a window only when it was already in place when `attemptStartedAtMs`
   * began. Two reads can select the same endpoint before either completes; if
   * one is rate-limited and the other then succeeds, the success must not erase
   * the cooldown its sibling just set — `clear()` would, and the next call would
   * be sent straight back to the endpoint that just refused us.
   */
  clearIfTrippedBefore(attemptStartedAtMs: number): void {
    if (this.trippedAtMs > attemptStartedAtMs) return;
    this.coolingUntilMs = 0;
    this.trippedAtMs = 0;
  }

  isCooling(nowMs = Date.now()): boolean {
    return nowMs < this.coolingUntilMs;
  }

  remainingMs(nowMs = Date.now()): number {
    return Math.max(0, this.coolingUntilMs - nowMs);
  }

  clear(): void {
    this.coolingUntilMs = 0;
  }
}

/**
 * An endpoint's own daily request allowance is spent, so the dispatch was
 * refused BEFORE it reached the wire. Rotation-eligible (another leg may still
 * have budget) but never a breaker strike and never ambiguous evidence about a
 * send: no bytes were ever handed to a provider by this leg.
 */
export class RpcBudgetExhaustedError extends Error {
  readonly tag = "RpcBudgetExhaustedError";
  constructor(opts: { readonly message: string; readonly cause?: unknown }) {
    super(opts.message);
    this.name = "RpcBudgetExhaustedError";
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

/**
 * True for a dispatch refused because the endpoint had no allowance left. The
 * transport raises it, but a web3/SDK layer may rethrow a copy, so the tag and
 * name are honoured too: a refusal that cannot succeed on this leg must still
 * rotate to a leg that can.
 */
export function isRpcBudgetExhaustedError<T>(err: T): boolean {
  if (err instanceof RpcBudgetExhaustedError) return true;
  // A web3/SDK layer may rethrow a copy instead of the instance; the tag and the
  // name are the contract (it is the same refusal), and both are plain strings.
  return tagOf(err) === "RpcBudgetExhaustedError" || nameOf(err) === "RpcBudgetExhaustedError";
}

export class CircuitBreakerOpenError extends Error {
  readonly tag = "CircuitBreakerOpenError";
  constructor(opts: { readonly message: string; readonly cause?: unknown }) {
    super(opts.message);
    this.name = "CircuitBreakerOpenError";
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

export type CircuitBreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";

interface CircuitBreakerOptions {
  readonly failureThreshold?: number;
  readonly resetTimeoutMs?: number;
}

interface CircuitBreakerMetrics {
  readonly state: CircuitBreakerState;
  readonly consecutiveFailures: number;
  readonly failures: number;
  readonly successes: number;
  readonly opens: number;
  readonly rejected: number;
  readonly lastOpenedAtMs: number | null;
}

export class CircuitBreaker {
  private state: CircuitBreakerState = "CLOSED";
  private consecutiveFailures = 0;
  private openedAt = 0;
  private totalFailures = 0;
  private totalSuccesses = 0;
  private openCount = 0;
  private rejectedCount = 0;
  private lastOpenedAtMs: number | null = null;
  /** Identity of the HALF_OPEN probe currently in flight; null when none is active. */
  // oxlint-disable-next-line no-unused-private-class-members -- used via the Effect.gen({ self: this }) generator callback, which oxlint 1.98 does not associate with the class
  private activeHalfOpenTrialId: number | null = null;
  // oxlint-disable-next-line no-unused-private-class-members -- used via the Effect.gen({ self: this }) generator callback, which oxlint 1.98 does not associate with the class
  private nextHalfOpenTrialId = 0;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;

  constructor(opts?: CircuitBreakerOptions) {
    this.failureThreshold = opts?.failureThreshold ?? 5;
    this.resetTimeoutMs = opts?.resetTimeoutMs ?? 30000;
  }

  getState(): CircuitBreakerState {
    if (this.state === "OPEN") {
      const elapsed = Date.now() - this.openedAt;
      if (elapsed >= this.resetTimeoutMs) {
        this.state = "HALF_OPEN";
      }
    }
    return this.state;
  }

  execute<T, E>(
    effect: Effect.Effect<T, E>,
    isRetriable?: (err: E) => boolean,
  ): Effect.Effect<T, CircuitBreakerOpenError | E> {
    return Effect.gen({ self: this }, function* () {
      const current = this.getState();
      if (current === "OPEN") {
        this.rejectedCount++;
        return yield* Effect.fail(
          new CircuitBreakerOpenError({
            message: `Circuit breaker is OPEN — ${this.consecutiveFailures} consecutive failures. Reset in ${Math.max(0, this.resetTimeoutMs - (Date.now() - this.openedAt))}ms`,
          }),
        );
      }
      if (current === "HALF_OPEN" && this.activeHalfOpenTrialId !== null) {
        this.rejectedCount++;
        return yield* Effect.fail(
          new CircuitBreakerOpenError({
            message: "Circuit breaker is HALF_OPEN — a trial is already in flight",
          }),
        );
      }
      const halfOpenTrialId = current === "HALF_OPEN" ? ++this.nextHalfOpenTrialId : null;
      if (halfOpenTrialId !== null) {
        this.activeHalfOpenTrialId = halfOpenTrialId;
      }
      return yield* effect.pipe(
        Effect.tap(() => Effect.sync(() => this.onSuccess())),
        Effect.tapError((err) =>
          Effect.sync(() => {
            if (!isRetriable || isRetriable(err)) {
              this.onFailure();
            }
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            // Only the execution that owns the half-open trial may release it:
            // a stale pre-open execution finishing later must not clear the
            // active trial flag (Covered by the Tear model and #738).
            if (halfOpenTrialId !== null && this.activeHalfOpenTrialId === halfOpenTrialId) {
              this.activeHalfOpenTrialId = null;
            }
          }),
        ),
      );
    });
  }

  // oxlint-disable-next-line no-unused-private-class-members -- called via the Effect.gen({ self: this }) generator callback, which oxlint 1.98 does not associate with the class
  private onSuccess(): void {
    this.totalSuccesses++;
    this.consecutiveFailures = 0;
    this.state = "CLOSED";
  }

  // oxlint-disable-next-line no-unused-private-class-members -- called via the Effect.gen({ self: this }) generator callback, which oxlint 1.98 does not associate with the class
  private onFailure(): void {
    this.totalFailures++;
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.failureThreshold) {
      if (this.state !== "OPEN") this.openCount++;
      this.state = "OPEN";
      this.openedAt = Date.now();
      this.lastOpenedAtMs = this.openedAt;
      logger.warn("Circuit breaker opened", {
        failures: this.consecutiveFailures,
        threshold: this.failureThreshold,
      });
    }
  }

  /** Strict per-breaker counters for per-endpoint health observability. */
  getMetrics(): CircuitBreakerMetrics {
    return {
      state: this.getState(),
      consecutiveFailures: this.consecutiveFailures,
      failures: this.totalFailures,
      successes: this.totalSuccesses,
      opens: this.openCount,
      rejected: this.rejectedCount,
      lastOpenedAtMs: this.lastOpenedAtMs,
    };
  }

  reset(): void {
    this.state = "CLOSED";
    this.consecutiveFailures = 0;
    this.activeHalfOpenTrialId = null;
  }
}
