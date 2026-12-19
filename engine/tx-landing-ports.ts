import { Effect } from "effect";
import type {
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
  /** Send on the dedicated submission pool (send legs + their own failover). */
  readonly sendOnSendPool: (
    serialized: Uint8Array,
    skipPreflight: boolean,
  ) => Effect.Effect<string, Error>;
  /** Send on the read RPC pool: the read-port fallback when submission fails. */
  readonly sendOnReadPool: (
    serialized: Uint8Array,
    skipPreflight: boolean,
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
 * Hard ceiling for one landing READ call. The landing loop checks its own
 * `maxWaitMs` only between awaits, so an unbounded read could let a stalled
 * provider hang confirmation past the ceiling instead of returning the safe
 * `unknown` outcome. Sends are not wrapped here: the adapter bounds each send
 * leg with the same timeout wrapper and fails over across legs, and truncating
 * that failover would drop a live submission leg.
 */
export const TX_LANDING_READ_TIMEOUT_MS = 15_000;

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
 * bounded by `readTimeoutMs` (default {@link TX_LANDING_READ_TIMEOUT_MS});
 * sends stay on their own legs. Both ports expose the read seams so a caller
 * that supplies only `sendPort` still never reads from the send endpoint.
 */
export function buildLandingPorts(
  rpc: TxLandingRpc,
  options: TxLandingPortOptions = {},
): TxLandingPorts {
  const timeoutMs = Math.max(1, options.readTimeoutMs ?? TX_LANDING_READ_TIMEOUT_MS);
  const reads = readSeams(rpc, timeoutMs);
  // Sends run through the adapter's bounded legs (per-leg timeout + failover on
  // submission). A rejection is "unavailable", never a completed send.
  const sendOnReadPool = (serialized: Uint8Array, sendOptions: TxLandingSendOptions) =>
    Effect.runPromise(rpc.sendOnReadPool(serialized, sendOptions.skipPreflight));
  return {
    sendPort: {
      send: (serialized, sendOptions) =>
        Effect.runPromise(rpc.sendOnSendPool(serialized, sendOptions.skipPreflight)),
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
