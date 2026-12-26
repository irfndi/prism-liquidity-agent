import * as Effect from "effect/Effect";
import { TxConfirmError, TxUnresolvedError, underlyingErrorMessage } from "./errors.js";
import type {
  TxLandingOutcome,
  TxLandingPort,
  TxLandingSendOptions,
  TxOnChainTransaction,
  TxSignatureStatus,
} from "./tx-landing.js";

/**
 * Effect-typed RPC seams behind the promise-based landing port
 * (`engine/tx-landing.ts` owns the send/poll/expiry state machine).
 *
 * Routing is explicit because the two roles are NOT interchangeable: a
 * dedicated submission endpoint (e.g. a Jito Block Engine URL) accepts
 * `sendTransaction` but cannot serve status, block-height or transaction
 * reads. Reads therefore always go through the READ RPC pool, and the
 * submission connection is used for sends only, with the read pool as the
 * documented send fallback.
 */
export interface TxLandingRpc {
  /**
   * Send on the dedicated submission pool (send legs + their own failover).
   * Receives the FULL {@link TxLandingSendOptions} (`maxRetries: 0` plus the
   * read-pool-fallback gate) so landing sends never lose the no-RPC-retry
   * or refusal semantics at this seam (#621).
   */
  readonly sendOnSendPool: (
    serialized: Uint8Array,
    options: TxLandingSendOptions,
  ) => Effect.Effect<string, Error>;
  /**
   * Send on the read RPC pool: the read-port fallback when submission fails.
   * Receives the same full options; `allowReadPoolFallback` is meaningless
   * here (this IS the read pool) and is ignored by implementations.
   */
  readonly sendOnReadPool: (
    serialized: Uint8Array,
    options: TxLandingSendOptions,
  ) => Effect.Effect<string, Error>;
  readonly signatureStatus: (signature: string) => Effect.Effect<TxSignatureStatus | null, Error>;
  readonly blockHeight: () => Effect.Effect<number, Error>;
  readonly transaction: (signature: string) => Effect.Effect<TxOnChainTransaction | null, Error>;
}

export interface TxLandingPorts {
  /** Submission endpoint; falls back to the read pool through `readPort.send`. */
  readonly sendPort: FullLandingPort;
  /** Status/height/transaction reads, plus the read-pool send fallback. */
  readonly readPort: FullLandingPort;
}

/** A port with every seam wired (the optional TxLandingPort reads are present). */
export interface FullLandingPort extends TxLandingPort {
  readonly blockHeight: () => Promise<number>;
  readonly transaction: (signature: string) => Promise<TxOnChainTransaction | null>;
}

/**
 * Per-attempt RPC bound. Mirrors the adapter's `RPC_REQUEST_TIMEOUT_MS`: one
 * read attempt (including provider rotation) is bounded per ENDPOINT, not per
 * call, so the landing wrapper's outer bound must cover the whole rotation
 * budget — an outer timer shorter than one attempt would interrupt the call
 * before `rpcCall` can rotate to a healthy leg (an interrupt is not a
 * rejection, so the fallback never runs) and the landing check would report
 * `unknown` with a healthy provider available.
 *
 * The ceiling itself is still required: the landing loop checks its own
 * `maxWaitMs` only between awaits, so an unbounded read could hang
 * confirmation instead of returning the safe `unknown` outcome. Sends are not
 * wrapped here: the adapter bounds each send leg with the same timeout wrapper
 * and fails over across legs, and truncating that failover would drop a live
 * submission leg.
 */
const TX_LANDING_READ_ATTEMPT_MS = 15_000;
/** Pacing/retry headroom added to the per-attempt budget. */
const TX_LANDING_READ_PACING_BUDGET_MS = 5_000;
/** Ceiling: stays under the landing loop's own maxWaitMs (60s). */
const TX_LANDING_READ_CEILING_MS = 55_000;

/**
 * Outer bound for one landing read over an `endpointCount`-leg RPC pool:
 * per-attempt timeout × legs + pacing. Never shorter than one attempt.
 */
export function landingReadBudgetMs(endpointCount: number): number {
  const legs = Number.isFinite(endpointCount) ? Math.max(1, Math.floor(endpointCount)) : 1;
  return Math.min(
    TX_LANDING_READ_CEILING_MS,
    legs * TX_LANDING_READ_ATTEMPT_MS + TX_LANDING_READ_PACING_BUDGET_MS,
  );
}

export interface TxLandingPortOptions {
  readonly readTimeoutMs?: number | undefined;
}

/**
 * Turn a bounded read Effect into a rejecting promise for the landing port.
 * `TxLandingPort` methods must reject rather than resolve on failure, so a
 * timeout/failure can never be mistaken for a completed negative lookup.
 *
 * `Effect.runPromise` here is a deliberate boundary: the landing state machine
 * is promise-based, and each seam already runs on the adapter's runtime. The
 * timeout keeps an orphaned call (e.g. after a shutdown interrupt) bounded.
 */
function readPromise<T>(
  method: string,
  effect: Effect.Effect<T, Error>,
  timeoutMs: number,
): Promise<T> {
  return Effect.runPromise(
    effect.pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(new Error(`landing RPC ${method} timed out after ${timeoutMs}ms`)),
      }),
    ),
  );
}

interface ReadSeams {
  readonly signatureStatus: (signature: string) => Promise<TxSignatureStatus | null>;
  readonly blockHeight: () => Promise<number>;
  readonly transaction: (signature: string) => Promise<TxOnChainTransaction | null>;
}

function readSeams(rpc: TxLandingRpc, readTimeoutMs: number): ReadSeams {
  return {
    signatureStatus: (signature) =>
      readPromise("getSignatureStatuses", rpc.signatureStatus(signature), readTimeoutMs),
    blockHeight: () => readPromise("getBlockHeight", rpc.blockHeight(), readTimeoutMs),
    transaction: (signature) =>
      readPromise("getTransaction", rpc.transaction(signature), readTimeoutMs),
  };
}

/**
 * Build the landing ports from the adapter's RPC seams. Every read method is
 * bounded by `readTimeoutMs` (default {@link landingReadBudgetMs} for a
 * primary+fallback pool) so a stalled provider cannot exceed the landing
 * loop's ceiling while provider rotation inside one attempt still completes;
 * sends stay on their own legs. Both ports expose the read seams so a caller
 * that supplies only `sendPort` still never reads from the send endpoint.
 */
export function buildLandingPorts(
  rpc: TxLandingRpc,
  options: TxLandingPortOptions = {},
): TxLandingPorts {
  const timeoutMs = Math.max(1, options.readTimeoutMs ?? landingReadBudgetMs(2));
  const reads = readSeams(rpc, timeoutMs);
  // Sends run through the adapter's bounded legs (per-leg timeout + failover on
  // submission). A rejection is "unavailable", never a completed send. The
  // FULL send options ride through — `maxRetries: 0` pinned here so a caller
  // cannot widen RPC-side retries past the landing helper, and the
  // read-pool fallback flag so a payload a provider already refused can
  // never reach the read pool via the adapter's internal fallback (#621).
  const withLandingRetriesPinned = (options: TxLandingSendOptions): TxLandingSendOptions => ({
    ...options,
    maxRetries: 0,
  });
  const sendOnReadPool = (serialized: Uint8Array, sendOptions: TxLandingSendOptions) =>
    Effect.runPromise(rpc.sendOnReadPool(serialized, withLandingRetriesPinned(sendOptions)));
  return {
    sendPort: {
      send: (serialized, sendOptions) =>
        Effect.runPromise(rpc.sendOnSendPool(serialized, withLandingRetriesPinned(sendOptions))),
      signatureStatus: reads.signatureStatus,
      blockHeight: reads.blockHeight,
      transaction: reads.transaction,
    },
    readPort: {
      send: sendOnReadPool,
      signatureStatus: reads.signatureStatus,
      blockHeight: reads.blockHeight,
      transaction: reads.transaction,
    },
  };
}

/**
 * Map one landing outcome onto the adapter's confirmation contract. Only
 * `landed` succeeds. `failed` and `expired` are PROVEN outcomes and map to a
 * typed `TxConfirmError` (`execution_failed` / `expired`) so the adapter's
 * classifier keeps them definite — a plain `Error` there would be reclassified
 * as unresolved, turning a proven fee-swap/ENTER failure into pending
 * verification. `unknown` is a DIFFERENT failure: the transaction may still
 * land (callers must never resubmit it), so it is a typed `TxUnresolvedError`
 * carrying the signature rather than a generic Error.
 * Exported so the wiring tests can pin the terminal-outcome mapping.
 */
export function landingOutcomeToConfirmation(
  signature: string,
  outcome: TxLandingOutcome,
): Effect.Effect<{ readonly value: { readonly err: unknown } }, Error> {
  switch (outcome.status) {
    case "landed":
      return Effect.succeed({ value: { err: null } });
    case "failed":
      return Effect.fail(
        new TxConfirmError({
          message: outcome.error,
          signature,
          reason: "execution_failed",
        }),
      );
    case "expired":
      return Effect.fail(
        new TxConfirmError({
          message: `Transaction ${signature} expired without landing (block height ${outcome.blockHeight ?? "unknown"})`,
          signature,
          reason: "expired",
        }),
      );
    case "unknown":
      return Effect.fail(
        new TxUnresolvedError({
          message: `Transaction ${signature} unresolved — it may still land; do not resubmit a replacement`,
          signature,
        }),
      );
  }
}

/**
 * Upgrade a post-submission confirmation failure to the typed unresolved error
 * so callers persist "may still land" instead of retrying. The transaction was
 * ALREADY broadcast when this runs, so only proven outcomes stay definite:
 * `expired` is a proven non-landing and `execution_failed` is a proven on-chain
 * failure. A timeout OR any confirmation read/transport failure
 * (`getSignatureStatuses` / `getBlockHeight` blew up) cannot prove
 * non-execution, so it becomes `TxUnresolvedError` carrying the signature.
 * Exported so the regression tests can pin the classification directly.
 */
export function unresolvedOnConfirmFailure(signature: string, err: Error): Error {
  if (err instanceof TxUnresolvedError) return err;
  if (err instanceof TxConfirmError) {
    if (err.reason === "expired" || err.reason === "execution_failed") return err;
    return new TxUnresolvedError({
      message: err.message,
      signature,
      cause: err,
    });
  }
  return new TxUnresolvedError({
    message: underlyingErrorMessage(err),
    signature,
    cause: err,
  });
}
