/**
 * Paced, 429-resilient fetch for the standalone DLMM Pro live `Connection`.
 *
 * `engine/cycle/dlmm-pro-live-cycle-hook.ts` builds a bare `Connection` outside
 * the adapter's paced RPC pool. Before this wrapper, the SDK's sequential reads
 * (blockhash, pool, mints, balances) burst against the same provider key the
 * scan loop uses, and five consecutive HTTP 429s aborted a live ENTER before a
 * single transaction was built.
 *
 * The wrapper supplies three properties the raw `Connection` lacks:
 *
 * - **One serial pacing queue.** Every outgoing request (including each retry)
 *   waits until at least `minIntervalMs` has elapsed since the previous
 *   dispatch, so SDK-internal reads can never burst past the configured rate.
 * - **Bounded 429/5xx retry.** HTTP 429 (and, for read methods, 5xx) responses
 *   are retried up to `maxRetries` times with exponential backoff. HTTP 429 is
 *   rejected by the gateway BEFORE the JSON-RPC call runs, so retrying it can
 *   never duplicate a transaction. Write methods (`sendTransaction`) retry 429
 *   only: a 5xx could be a forwarded request whose outcome is unknown, and
 *   retrying that could double-send.
 * - **Optional fallback-leg rotation.** With configured fallback URLs, a
 *   retryable failure moves the next attempt onto the next leg instead of
 *   hammering the throttled provider.
 *
 * `sleep`, `now`, `baseFetch` and `onRetry` are injectable so tests run the
 * whole policy deterministically without wall-clock waits. Errors and retry
 * events never carry an endpoint URL: callers log structured counts only.
 */
import { RPC_REQUEST_TIMEOUT_MS } from "../adapter/types-and-constants.js";
import { rpcFetchWithDeadline, type RpcFetch } from "../rpc-request-deadline.js";

/** Structured retry evidence. Deliberately URL- and credential-free. */
export interface PacedRpcRetryEvent {
  /** Zero-based attempt index that failed. */
  readonly attempt: number;
  /** HTTP status of the rejected response. */
  readonly status: number;
  /** Backoff applied before the next attempt (honours `Retry-After`). */
  readonly waitMs: number;
  /** Leg index used by the failed attempt (0 = primary). */
  readonly leg: number;
}

export interface PacedRpcFetchOptions {
  /** Primary endpoint; the URL the SDK's `Connection` was constructed with. */
  readonly primaryUrl: string;
  /** Fallback endpoints tried in order after a retryable failure. */
  readonly fallbackUrls?: readonly string[] | undefined;
  /**
   * Minimum spacing between request starts in ms. `0` disables pacing (tests).
   * A non-finite value falls back to 500 ms.
   */
  readonly minIntervalMs: number;
  /** Transport under the pacing/retry policy (default: deadline-bounded fetch). */
  readonly baseFetch?: RpcFetch | undefined;
  /** Retries after the first attempt (default 3). */
  readonly maxRetries?: number | undefined;
  /** First exponential backoff step in ms (default 600). */
  readonly baseBackoffMs?: number | undefined;
  /** Backoff cap, also applied to `Retry-After` (default 2400). */
  readonly maxBackoffMs?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly onRetry?: ((event: PacedRpcRetryEvent) => void) | undefined;
}

const DEFAULT_MIN_INTERVAL_MS = 500;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_BACKOFF_MS = 600;
const DEFAULT_MAX_BACKOFF_MS = 2_400;

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function positiveMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function pacingIntervalMs(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MIN_INTERVAL_MS;
  return value > 0 ? value : 0;
}

function urlOf(input: string | URL | Request): string {
  if (input instanceof URL) return input.toString();
  if (input instanceof Request) return input.url;
  return input;
}

/**
 * A write is a JSON-RPC `sendTransaction` POST. The body is always a string
 * for web3.js; an opaque/streamed or absent body fails safe as a write so a
 * 5xx is never retried on an unclassifiable request.
 */
function requestIsWrite(input: string | URL | Request, init: RequestInit | undefined): boolean {
  if (input instanceof Request) return true;
  const body = init?.body;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- fetch BodyInit union boundary: web3.js posts a string JSON-RPC body, and every other representation (blob/stream/params) fails safe as a write.
  if (typeof body === "string") return body.includes('"sendTransaction"');
  if (body instanceof Uint8Array) {
    return new TextDecoder().decode(body).includes('"sendTransaction"');
  }
  if (body instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(body)).includes('"sendTransaction"');
  }
  return true;
}

/** 429 is always pre-forwarding. A 5xx is retried for reads only. */
function isRetryableStatus(status: number, write: boolean): boolean {
  if (status === 429) return true;
  if (write) return false;
  return status >= 500 && status <= 599;
}

/** `Retry-After` in milliseconds, capped by the policy's max backoff. */
function retryAfterMs(response: Response, maxBackoffMs: number): number | null {
  const header = response.headers.get("retry-after");
  if (header === null) return null;
  const seconds = Number(header.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(Math.round(seconds * 1_000), maxBackoffMs);
}

/** Discard a rejected response body so the HTTP connection is released. */
async function drain(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A body that cannot be cancelled is already closed by the runtime.
  }
}

export function createPacedRpcFetch(options: PacedRpcFetchOptions): typeof fetch {
  const primaryUrl = options.primaryUrl;
  const legs = [primaryUrl, ...(options.fallbackUrls ?? [])].filter(
    (url, index, all) => url.length > 0 && all.indexOf(url) === index,
  );
  const minIntervalMs = pacingIntervalMs(options.minIntervalMs);
  const baseFetch: RpcFetch = options.baseFetch ?? rpcFetchWithDeadline(RPC_REQUEST_TIMEOUT_MS);
  const maxRetries = nonNegativeInt(options.maxRetries, DEFAULT_MAX_RETRIES);
  const baseBackoffMs = positiveMs(options.baseBackoffMs, DEFAULT_BASE_BACKOFF_MS);
  const maxBackoffMs = positiveMs(options.maxBackoffMs, DEFAULT_MAX_BACKOFF_MS);
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;

  /** Dispatch clock shared by every SDK read on this Connection. */
  let lastDispatchedAtMs = Number.NEGATIVE_INFINITY;
  let queueTail: Promise<void> = Promise.resolve();

  /**
   * Dispatch one request through the pacing queue. The queue opens at DISPATCH
   * time (not after the response), so concurrent requests stay in flight while
   * still spaced by a full interval; each reservation measures from the
   * previous actual dispatch, so a stalled timer cannot collapse the spacing.
   * Stamping the clock immediately before the synchronous `baseFetch` call
   * keeps the measured gap exact even when a later waiter's sleep resolves in
   * the same microtask turn.
   */
  async function pacedDispatch(
    target: string | URL | Request,
    init: RequestInit | undefined,
  ): Promise<Response> {
    if (minIntervalMs <= 0) return baseFetch(target, init);
    const ahead = queueTail;
    let openQueue!: () => void;
    queueTail = new Promise<void>((resolve) => {
      openQueue = resolve;
    });
    await ahead;
    try {
      const waitMs = lastDispatchedAtMs + minIntervalMs - now();
      if (waitMs > 0) await sleep(waitMs);
      lastDispatchedAtMs = now();
      return baseFetch(target, init);
    } finally {
      openQueue();
    }
  }

  const paced = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const requestUrl = urlOf(input);
    // Rotation applies only to the Connection's own endpoint. Any other URL is
    // passed through untouched (still paced and retried on its own URL).
    const rotate = requestUrl === primaryUrl && legs.length > 1;
    const write = requestIsWrite(input, init);
    const runAttempt = (legIndex: number): Promise<Response> =>
      pacedDispatch(legIndex === 0 ? input : legs[legIndex]!, init);

    let leg = 0;
    let response = await runAttempt(leg);
    for (
      let attempt = 0;
      attempt < maxRetries && isRetryableStatus(response.status, write);
      attempt += 1
    ) {
      const backoffMs = Math.min(baseBackoffMs * 2 ** attempt, maxBackoffMs);
      const waitMs = retryAfterMs(response, maxBackoffMs) ?? backoffMs;
      options.onRetry?.({ attempt, status: response.status, waitMs, leg });
      await drain(response);
      await sleep(waitMs);
      leg = rotate ? (attempt + 1) % legs.length : 0;
      response = await runAttempt(leg);
    }
    return response;
  };

  // SAFETY: web3.js types `ConnectionConfig.fetch` as `typeof fetch`, which in
  // Bun also carries the `fetch.preconnect` hint. `paced` is the callable
  // `RpcFetch` and the wrapper's `preconnect` delegates to the base transport,
  // so the assertion only adds that inert property.
  return Object.assign(paced, {
    preconnect: (url: string | URL, options?: Parameters<typeof fetch.preconnect>[1]) => {
      // SAFETY: the hint is optional on the callable; an injected test
      // transport is a bare `RpcFetch` and simply skips it, exactly like a
      // runtime whose global fetch has no preconnect.
      (baseFetch as typeof fetch).preconnect?.(url, options);
    },
  }) as typeof fetch;
}
