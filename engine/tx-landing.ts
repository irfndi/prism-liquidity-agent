import type { JsonValue } from "./types.js";
import { TxSendAmbiguityError } from "./errors.js";

/**
 * Pure/DI Solana broadcast + confirmation helper (R29 #1).
 *
 * The incident shape this module eliminates: a transaction that is
 * rebroadcast-once and then awaited with a 60 s wall clock can report
 * "timed out" while the same signature lands at 61 s. The caller then retries
 * (double ENTER/EXIT) against a chain that already executed the first copy.
 * The only safe terminal answer is therefore an AUTHORITATIVE post-expiry
 * check: signature status, then `getTransaction`, before any failure is
 * returned.
 *
 * Contract:
 * - the caller signs once; these bytes + signature are re-sent unchanged, so a
 *   rebroadcast can never produce a second distinct transaction;
 * - every send uses `maxRetries: 0` (the helper owns rebroadcast cadence —
 *   RPC-side retries silently stop after blockhash expiry but keep the
 *   client's promise pending);
 * - rebroadcast every ~2 s until `lastValidBlockHeight` is exceeded;
 * - an RPC "already processed"/"already been processed" reply is landing
 *   EVIDENCE, not a failure — it means a previous copy is on chain;
 * - `landed` requires DURABLE evidence: a status at `confirmed`/`finalized`
 *   (or the legacy finalized shape) or a `getTransaction` execution read. A
 *   `processed` status is fork-possible, so it keeps polling for a durable
 *   level (it still counts as evidence a copy exists and blocks `expired`);
 * - `failed` requires the SAME durability: a non-null `err` at a
 *   fork-possible level (a `processed` status) is provisional, because that
 *   block can be skipped and the transaction may re-execute and succeed on a
 *   surviving fork. Booking it failed lets a caller retry a new signature and
 *   duplicate the entry/exit, so a processed-level error only becomes `failed`
 *   at `confirmed`/`finalized` or from a `getTransaction` execution read;
 * - the final status/transaction check always runs before any non-landed
 *   outcome is returned;
 * - `expired` is reserved for a PROVEN blockhash expiry (a finite block height
 *   observed above `lastValidBlockHeight`) AND proven non-execution. When the
 *   wait ceiling is reached with no proof of expiry (missing/unreadable height,
 *   or still within validity), the outcome is `unknown` — the transaction may
 *   still land, so a caller must never submit a replacement on it;
 * - an already-processed send reply is durable evidence a copy exists on chain.
 *   If the read ports cannot see it (e.g. no transaction-history access), the
 *   outcome stays `unknown` after expiry — never `expired` — because a retry on
 *   `expired` would duplicate the entry/exit;
 * - the read pool is the documented SEND fallback, but only for a
 *   failover-eligible failure. A {@link TxSendRefusedError} (endpoint refusal)
 *   stops without fallback, preserving the adapter's send policy: the same
 *   signed payload is never handed to a provider the submitter withheld it from.
 *   Refusal is tracked per PAYLOAD, not per attempt: once the dedicated endpoint
 *   refused these bytes, later rebroadcasts keep retrying the dedicated port but
 *   can never reach the read pool with them — the flag also rides into the send
 *   options, so a port whose OWN internal failover could reach the read pool
 *   withholds it too;
 * - `alreadySubmitted` starts the helper in the state after a successful send:
 *   status is read first, and the bytes are only re-sent once the rebroadcast
 *   interval is due and the outcome is still provisional.
 *
 * The RPC port is function-shaped so callers can wire `Connection` methods
 * (dedicated send RPC + read-pool fallback) without this module importing
 * `@solana/web3.js`. No IO beyond the injected functions: deterministic tests
 * inject `nowMs` and `sleep`. Every port method must be TRANSPORT-BOUNDED by its
 * implementation (e.g. a fetch carrying `AbortSignal.timeout`): the helper owns
 * rebroadcast cadence and the overall wait ceiling, not per-RPC transport
 * deadlines.
 */

/** Default re-send cadence (ms). */
export const DEFAULT_REBROADCAST_INTERVAL_MS = 2_000;
/** Default status poll cadence (ms). */
export const DEFAULT_LANDING_POLL_INTERVAL_MS = 2_000;
/** Wall-clock ceiling when block height is unavailable/unbounded (ms). */
export const DEFAULT_LANDING_MAX_WAIT_MS = 120_000;
/**

/** One signature status as the helper consumes it. `err` is a JSON-safe error. */
export interface TxSignatureStatus {
  readonly slot: number;
  readonly confirmations: number | null;
  readonly err: JsonValue;
  readonly confirmationStatus?: "processed" | "confirmed" | "finalized" | undefined;
}

/** Minimal on-chain transaction view: presence + execution error. */
export interface TxOnChainTransaction {
  readonly meta?: { readonly err: JsonValue } | null;
}

/** Options every landing send must pass (RPC-side retries stay disabled). */
export interface TxLandingSendOptions {
  readonly maxRetries: 0;
  readonly skipPreflight: boolean;
  /**
   * False once these bytes were REFUSED: a port that can internally fail over
   * to a second provider (the adapter's dedicated send pool falls back to its
   * read pool) must not hand the payload on. Ports without an internal fallback
   * ignore it.
   */
  readonly allowReadPoolFallback?: boolean;
}

/**
 * Broadcast/read port. Every method is a plain function so wiring can close
 * over a `Connection` (dedicated send endpoint, read pool, or both) and tests
 * can script outcomes without a network. `send` receives the mandatory
 * `{ maxRetries: 0 }` options: this helper owns rebroadcast cadence.
 *
 * Each method MUST bound its own transport (timeout/abort) and reject on
 * failure; this module treats a rejection as "unavailable", never as a
 * completed negative lookup.
 */
export interface TxLandingPort {
  readonly send: (serialized: Uint8Array, options: TxLandingSendOptions) => Promise<string>;
  readonly signatureStatus: (signature: string) => Promise<TxSignatureStatus | null>;
  readonly blockHeight?: () => Promise<number>;
  readonly transaction?: (signature: string) => Promise<TxOnChainTransaction | null>;
}

export interface SendAndConfirmParams {
  /** Serialized SIGNED transaction bytes, re-sent verbatim on rebroadcast. */
  readonly serialized: Uint8Array;
  /** Signature of those bytes (caller knows it after signing). */
  readonly signature: string;
  /**
   * The caller already submitted these bytes successfully (the send response
   * returned its signature). The helper then reads status FIRST and only
   * re-sends when the rebroadcast interval is due and the outcome is still
   * provisional — a stalled resend can never delay a confirmation the read
   * endpoint could already serve.
   */
  readonly alreadySubmitted?: boolean;
  /** Dedicated send RPC. */
  readonly sendPort: TxLandingPort;
  /**
   * Read-pool port for status/height/transaction, and an optional send
   * fallback when the dedicated send RPC fails. Defaults to `sendPort`.
   */
  readonly readPort?: TxLandingPort | undefined;
  /** Blockhash expiry, when known: no rebroadcast after this height. */
  readonly lastValidBlockHeight?: number | undefined;
  readonly rebroadcastIntervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
  /**
   * Shared wall-clock budget for the post-ceiling authoritative check (block
   * height + status + transaction reads). Each probe is bounded by the time
   * left in it, so an outage cannot keep the helper pending for one full read
   * timeout per probe beyond `maxWaitMs`. Absent = legacy unbounded probes.
   */
  readonly finalCheckBudgetMs?: number | undefined;
  /** Preflight mode for every send; defaults true (simulation already ran). */
  readonly skipPreflight?: boolean;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Terminal outcomes. Only `landed` and `failed` are authoritative execute facts. */
export type TxLandingOutcome =
  | {
      readonly status: "landed";
      readonly signature: string;
      readonly slot: number | null;
      readonly confirmations: number | null;
      readonly via: "status" | "transaction";
      readonly sendAttempts: number;
      readonly elapsedMs: number;
    }
  | {
      readonly status: "failed";
      readonly signature: string;
      readonly error: string;
      readonly slot: number | null;
      readonly sendAttempts: number;
      readonly elapsedMs: number;
    }
  | {
      /** Blockhash expiry PROVEN: the tx can no longer land. */
      readonly status: "expired";
      readonly signature: string;
      readonly lastError: string | null;
      readonly blockHeight: number | null;
      readonly sendAttempts: number;
      readonly elapsedMs: number;
    }
  | {
      /**
       * UNRESOLVED: the wait ceiling was reached without proof of expiry and
       * without an authoritative landing/failure read. The tx may still land —
       * never re-submit a replacement on this outcome.
       */
      readonly status: "unknown";
      readonly signature: string;
      readonly lastError: string | null;
      readonly blockHeight: number | null;
      readonly sendAttempts: number;
      readonly elapsedMs: number;
    };

const ALREADY_PROCESSED = /already\s+(?:been\s+)?processed/i;

/** `unknown` note when only a fork-possible (processed) status was observed. */
const PROCESSED_ONLY_NOTE =
  "transaction observed at processed level but not confirmed within the wait window";

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** JSON-safe text for an RPC error value. */
export function landingErrorText(error: JsonValue): string | null {
  if (error === null) return null;
  if (Object.prototype.toString.call(error) === "[object String]") {
    // SAFETY: the runtime tag guard above proves a string value.
    const text = error as string;
    return text.length > 0 ? text : null;
  }
  if (Object.prototype.toString.call(error) === "[object Object]")
    return JSON.stringify(error) ?? null;
  return JSON.stringify(error) ?? null;
}

/** True when an RPC send error means a copy of this tx is already on chain. */
export function isAlreadyProcessedError(message: string): boolean {
  return ALREADY_PROCESSED.test(message);
}

/**
 * Classification of one HTTP confirmation poll (`getSignatureStatuses`).
 *
 * The adapter's non-rebroadcast poller applies the SAME durability rules as the
 * landing monitor: `confirmed`/`finalized` (or the legacy finalized shape) are
 * terminal, while a `processed` observation is provisional — a fork can skip
 * that bank, so an error there may re-execute successfully and an error-free
 * execution may still root. Booking either terminal lets a caller retry a new
 * signature and duplicate the entry/exit.
 */
export type ConfirmationVerdict =
  | { readonly kind: "landed" }
  | { readonly kind: "failed"; readonly error: JsonValue }
  | { readonly kind: "provisional" }
  | { readonly kind: "not_found" };

export function httpConfirmationVerdict(
  status: TxSignatureStatus | null | undefined,
): ConfirmationVerdict {
  if (status === null || status === undefined) return { kind: "not_found" };
  if (status.err !== null && status.err !== undefined) {
    return statusIsDurable(status)
      ? { kind: "failed", error: status.err }
      : { kind: "provisional" };
  }
  if (statusIsDurable(status)) return { kind: "landed" };
  return statusIsObserved(status) ? { kind: "provisional" } : { kind: "not_found" };
}

/** `confirmed`/`finalized`, or the legacy finalized shape (null confirmations). */
function statusIsDurable(status: TxSignatureStatus): boolean {
  return (
    status.confirmationStatus === "confirmed" ||
    status.confirmationStatus === "finalized" ||
    (status.confirmationStatus === undefined && status.confirmations === null)
  );
}

/** Any fork-possible execution evidence (a `processed` bank). */
function statusIsObserved(status: TxSignatureStatus): boolean {
  return status.confirmationStatus === "processed" || status.confirmations !== null;
}

/**
 * At a PROVEN blockhash expiry, `expired` additionally requires that no copy
 * was ever observed at a fork-possible level: that copy may already be rooted
 * on a bank the read cannot see, so a retry could duplicate the entry/exit.
 */
export function blockhashExpiryIsConclusive(provisionalObserved: boolean): boolean {
  return !provisionalObserved;
}

/**
 * The submission endpoint REFUSED the signed bytes: a policy/preflight
 * rejection, not a transport failure. The adapter's send policy stops here
 * instead of re-sending on the read pool, and this helper preserves that
 * distinction — the same signed payload must never be handed to a provider the
 * submitter deliberately withheld it from. Same-byte reuse prevents a second
 * transaction, but not a widened disclosure of who receives it.
 */
export class TxSendRefusedError extends Error {
  readonly failoverAllowed = false;
  constructor(message: string) {
    super(message);
    this.name = "TxSendRefusedError";
  }
}

/** True unless the failure withholds the read pool: an explicit refusal, or an
 * AMBIGUOUS outcome whose final provider refused the payload. The ambiguity
 * still keeps the landing unresolved — only the read-pool send is withheld. */
function isSendFailoverAllowed(error: Error): boolean {
  if (error instanceof TxSendRefusedError) return false;
  return !(error instanceof TxSendAmbiguityError && error.readPoolWithheld === true);
}

/** Send outcome for one attempt: landed-hint, success, or the last error. */
interface SendAttempt {
  readonly attempts: number;
  readonly lastError: string | null;
  readonly alreadyProcessed: boolean;
  /** The endpoint refused these bytes (policy/preflight), not a transport error. */
  readonly refused: boolean;
}

async function tryPortSend(
  port: TxLandingPort,
  serialized: Uint8Array,
  options: TxLandingSendOptions,
): Promise<{
  readonly sent: boolean;
  readonly error: string | null;
  readonly alreadyProcessed: boolean;
  /** False when the endpoint refused the payload (never fail over). */
  readonly failoverAllowed: boolean;
}> {
  try {
    await port.send(serialized, options);
    return { sent: true, error: null, alreadyProcessed: false, failoverAllowed: true };
  } catch (error) {
    const text = error instanceof Error ? error.message : "send failed";
    return {
      sent: false,
      error: text,
      alreadyProcessed: isAlreadyProcessedError(text),
      failoverAllowed: error instanceof Error ? isSendFailoverAllowed(error) : true,
    };
  }
}

/**
 * Send once on the dedicated port, then on the read-pool fallback when the
 * dedicated leg failed with a FAILOVER-ELIGIBLE error. An already-processed
 * reply short-circuits as a hint; a refusal stops without fallback.
 *
 * `payloadRefused` is PAYLOAD scope: a refusal observed on an earlier attempt
 * keeps the read pool unreachable for these bytes on every later rebroadcast
 * (the dedicated port is still retried). A refusal on THIS attempt returns
 * `refused: true` so the caller can persist that scope.
 */
async function sendOnce(
  params: SendAndConfirmParams,
  options: TxLandingSendOptions,
  payloadRefused: boolean,
): Promise<SendAttempt> {
  // A refused payload may still be retried on the dedicated port (that is the
  // documented retry), but it must not reach the read pool — including through
  // a port whose OWN internal failover would reach it.
  const dedicatedOptions: TxLandingSendOptions = {
    ...options,
    allowReadPoolFallback: !payloadRefused,
  };
  const dedicated = await tryPortSend(params.sendPort, params.serialized, dedicatedOptions);
  if (dedicated.sent || dedicated.alreadyProcessed) {
    return {
      attempts: 1,
      lastError: dedicated.error,
      alreadyProcessed: dedicated.alreadyProcessed,
      refused: !dedicated.failoverAllowed,
    };
  }
  const readPort = params.readPort;
  if (
    payloadRefused ||
    !dedicated.failoverAllowed ||
    readPort === undefined ||
    readPort.send === params.sendPort.send
  ) {
    return {
      attempts: 1,
      lastError: dedicated.error,
      alreadyProcessed: false,
      refused: !dedicated.failoverAllowed,
    };
  }
  const fallback = await tryPortSend(readPort, params.serialized, options);
  if (fallback.sent || fallback.alreadyProcessed) {
    return {
      attempts: 2,
      lastError: fallback.error,
      alreadyProcessed: fallback.alreadyProcessed,
      refused: false,
    };
  }
  return {
    attempts: 2,
    lastError: fallback.error ?? dedicated.error,
    alreadyProcessed: false,
    refused: !fallback.failoverAllowed,
  };
}

function landingSendOptions(params: SendAndConfirmParams): TxLandingSendOptions {
  return { maxRetries: 0, skipPreflight: params.skipPreflight ?? true };
}

interface StatusVerdict {
  readonly error: string | null;
  readonly slot: number | null;
  readonly confirmations: number | null;
  /**
   * True once the observation survives a fork (`confirmed`/`finalized`, or the
   * legacy finalized shape). A `processed` status executed in a bank that can
   * still be skipped, so it proves a copy exists but not a durable landing —
   * and a `processed` ERROR is equally provisional: a fork can drop the block
   * and re-execute the transaction successfully, so booking it failed would
   * let a caller duplicate the entry/exit with a new signature.
   */
  readonly durable: boolean;
}

/**
 * Interpret one signature status. null = not observed yet. A non-null `err`
 * ALWAYS means a failed execution, even when the formatter yields no text
 * (an empty-string error is a valid JsonValue); only a fork-surviving
 * observation (or `getTransaction` evidence) makes that failure terminal.
 */
function statusVerdict(status: TxSignatureStatus): StatusVerdict | null {
  const confirmation = status.confirmationStatus;
  // `confirmed`/`finalized` are rooted and survive a fork; a status with no
  // confirmationStatus and confirmations:null is the legacy finalized shape
  // the adapter accepts. `processed` is deliberately NOT durable: a fork can
  // still drop its block, so it keeps polling for a durable level instead of
  // letting a caller book state for a transaction that never commits.
  const durable =
    confirmation === "confirmed" ||
    confirmation === "finalized" ||
    (confirmation === undefined && status.confirmations === null);
  if (status.err !== null && status.err !== undefined) {
    return {
      error: landingErrorText(status.err) ?? "transaction failed",
      slot: status.slot,
      confirmations: status.confirmations,
      durable,
    };
  }
  const observed = durable || confirmation === "processed" || status.confirmations !== null;
  if (!observed) return null;
  return {
    error: null,
    slot: status.slot,
    confirmations: status.confirmations,
    durable,
  };
}

function statusOutcome(
  verdict: StatusVerdict,
  signature: string,
  sendAttempts: number,
  elapsedMs: number,
): TxLandingOutcome {
  if (verdict.error !== null) {
    return {
      status: "failed",
      signature,
      error: verdict.error,
      slot: verdict.slot,
      sendAttempts,
      elapsedMs,
    };
  }
  return {
    status: "landed",
    signature,
    slot: verdict.slot,
    confirmations: verdict.confirmations,
    via: "status",
    sendAttempts,
    elapsedMs,
  };
}

type StatusRead =
  | { readonly kind: "found"; readonly verdict: StatusVerdict }
  | { readonly kind: "not_found" }
  /** The read itself failed — NOT proof the signature is absent. */
  | { readonly kind: "unavailable" };

async function readStatus(port: TxLandingPort, signature: string): Promise<StatusRead> {
  try {
    const status = await port.signatureStatus(signature);
    if (status === null) return { kind: "not_found" };
    const verdict = statusVerdict(status);
    return verdict === null ? { kind: "not_found" } : { kind: "found", verdict };
  } catch {
    return { kind: "unavailable" };
  }
}

interface TransactionRead {
  readonly kind: "found" | "not_found" | "unavailable" | "absent";
  readonly outcome: TxLandingOutcome | null;
}

async function readTransaction(
  params: SendAndConfirmParams,
  port: TxLandingPort,
  sendAttempts: number,
  elapsedMs: number,
): Promise<TransactionRead> {
  const transactionPort = port.transaction;
  if (transactionPort === undefined) return { kind: "absent", outcome: null };
  try {
    const transaction = await transactionPort(params.signature);
    if (transaction === null || transaction === undefined) {
      return { kind: "not_found", outcome: null };
    }
    const meta = transaction.meta;
    if (meta === null || meta === undefined) {
      // The transaction exists on chain but its execution result is
      // unobserved: report unresolved, never a fabricated landing. Its
      // presence still blocks the `expired` path below.
      return {
        kind: "found",
        outcome: {
          status: "unknown",
          signature: params.signature,
          lastError: "transaction metadata unavailable",
          blockHeight: null,
          sendAttempts,
          elapsedMs,
        },
      };
    }
    const rawError = meta.err;
    if (rawError !== null) {
      return {
        kind: "found",
        outcome: {
          status: "failed",
          signature: params.signature,
          error: landingErrorText(rawError) ?? "transaction failed",
          slot: null,
          sendAttempts,
          elapsedMs,
        },
      };
    }
    return {
      kind: "found",
      outcome: {
        status: "landed",
        signature: params.signature,
        slot: null,
        confirmations: null,
        via: "transaction",
        sendAttempts,
        elapsedMs,
      },
    };
  } catch {
    return { kind: "unavailable", outcome: null };
  }
}

interface ExpiryProbe {
  readonly expired: boolean;
  readonly height: number | null;
}

async function blockExpiry(
  port: TxLandingPort,
  lastValidBlockHeight: number | undefined,
): Promise<ExpiryProbe> {
  if (lastValidBlockHeight === undefined || port.blockHeight === undefined) {
    return { expired: false, height: null };
  }
  try {
    const height = await port.blockHeight();
    return {
      expired: Number.isFinite(height) && height > lastValidBlockHeight,
      height: Number.isFinite(height) ? height : null,
    };
  } catch {
    return { expired: false, height: null };
  }
}

interface FinalCheck {
  readonly outcome: TxLandingOutcome | null;
  readonly blockHeight: number | null;
  /**
   * True only when blockhash expiry is PROVEN and non-execution is proven by a
   * COMPLETED negative status read. An unavailable read never yields expired,
   * and neither does positive fork-possible evidence (a `processed` status or
   * an already-processed send reply): a read pool can be blind to that copy.
   */
  readonly expired: boolean;
  /** Evidence of a copy at only a fork-possible level (never booked landed). */
  readonly provisional: boolean;
}

/**
 * Resolve with `promise`, or with `fallback` once the shared budget expires.
 * The in-flight probe still carries its own transport bound; racing it keeps
 * the post-ceiling check inside ONE budget instead of one read timeout per
 * probe. A rejection propagates unchanged (the read helpers already normalize
 * their own failures).
 */
async function withinBudget<T>(promise: Promise<T>, fallback: T, remainingMs: number): Promise<T> {
  // Infinity (no budget supplied) means "wait normally"; only an exhausted or
  // non-positive budget short-circuits to the fallback.
  if (!(remainingMs > 0)) return fallback;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), Math.min(remainingMs, 2_147_483_647));
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function finalAuthoritativeCheck(
  params: SendAndConfirmParams,
  readPort: TxLandingPort,
  sendAttempts: number,
  elapsed: () => number,
  expiredObserved: boolean,
  alreadyProcessed: boolean,
  provisionalObserved: boolean,
  remainingBudgetMs: () => number,
): Promise<FinalCheck> {
  // Probe expiry FIRST so the authoritative reads below happen after an
  // observed expiry: a tx that landed just before expiry must never be
  // reported `expired` because the reads ran before the probe. Every probe is
  // bounded by the SHARED remaining budget, and the status read always runs —
  // a bounded read is unknown evidence, never proof of non-execution.
  const probe = await withinBudget(
    blockExpiry(readPort, params.lastValidBlockHeight),
    { expired: false, height: null },
    remainingBudgetMs(),
  );
  const expired = expiredObserved || probe.expired;
  const status = await withinBudget(
    readStatus(readPort, params.signature),
    { kind: "unavailable" as const },
    remainingBudgetMs(),
  );
  if (status.kind === "found" && status.verdict.durable) {
    return {
      outcome: statusOutcome(status.verdict, params.signature, sendAttempts, elapsed()),
      blockHeight: probe.height,
      expired: false,
      provisional: false,
    };
  }
  const provisional = status.kind === "found" || provisionalObserved;
  const transaction = await withinBudget(
    readTransaction(params, readPort, sendAttempts, elapsed()),
    { kind: "unavailable" as const, outcome: null },
    remainingBudgetMs(),
  );
  if (transaction.outcome !== null) {
    return { outcome: transaction.outcome, blockHeight: probe.height, expired: false, provisional };
  }
  if (!expired) {
    return { outcome: null, blockHeight: probe.height, expired: false, provisional };
  }
  // `expired` additionally requires a completed negative status read; a failed
  // status read cannot prove the transaction did not execute before expiry.
  // It also requires no fork-possible evidence: an already-processed send reply
  // or a `processed` status observation may sit on a copy the read port cannot
  // see, so that signature stays UNRESOLVED (never re-submittable).
  const conclusive =
    !alreadyProcessed &&
    !provisional &&
    status.kind === "not_found" &&
    transaction.kind !== "unavailable";
  return { outcome: null, blockHeight: probe.height, expired: conclusive, provisional };
}

interface LandingSettings {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly readPort: TxLandingPort;
  readonly startedAt: number;
  readonly maxWaitMs: number;
  readonly rebroadcastMs: number;
  readonly loopMs: number;
}

function resolveLandingSettings(params: SendAndConfirmParams): LandingSettings {
  const now = params.nowMs ?? Date.now;
  const sleep = params.sleep ?? defaultSleep;
  const readPort = params.readPort ?? params.sendPort;
  const startedAt = now();
  const maxWaitMs = Math.max(1, params.maxWaitMs ?? DEFAULT_LANDING_MAX_WAIT_MS);
  const rebroadcastMs = Math.max(
    1,
    params.rebroadcastIntervalMs ?? DEFAULT_REBROADCAST_INTERVAL_MS,
  );
  const pollMs = Math.max(1, params.pollIntervalMs ?? DEFAULT_LANDING_POLL_INTERVAL_MS);
  return {
    now,
    sleep,
    readPort,
    startedAt,
    maxWaitMs,
    rebroadcastMs,
    loopMs: Math.min(rebroadcastMs, pollMs),
  };
}

/**
 * Broadcast once, then poll/re-broadcast until landed, blockhash-expired, or
 * the wall-clock ceiling — with an authoritative status/transaction check
 * before returning any failure. Never reports `expired` for a landed tx or a
 * copy observed at only a fork-possible level.
 */
// oxlint-disable-next-line complexity -- linear send/status/expiry/timeout state machine.
export async function sendAndConfirmWithRebroadcast(
  params: SendAndConfirmParams,
): Promise<TxLandingOutcome> {
  const settings = resolveLandingSettings(params);
  const { now, sleep, readPort, startedAt, maxWaitMs, rebroadcastMs, loopMs } = settings;

  let sendAttempts = 0;
  let lastError: string | null = null;
  let expiredObserved = false;
  /** Durable "a copy exists on chain" evidence from any send attempt. */
  let alreadyProcessedEvidence = false;
  /** Fork-possible (processed-level) status evidence; never booked as landed. */
  let provisionalObserved = false;
  /** Payload-scoped refusal: these bytes may never reach the read pool. */
  let payloadRefused = false;
  const sendOptions = landingSendOptions(params);

  // An already-submitted transaction starts in the post-send state: the first
  // action is a status read, not another send.
  if (params.alreadySubmitted !== true) {
    const first = await sendOnce(params, sendOptions, false);
    sendAttempts += first.attempts;
    lastError = first.lastError;
    alreadyProcessedEvidence = first.alreadyProcessed;
    payloadRefused = first.refused;
  }
  let nextRebroadcastAt = startedAt + rebroadcastMs;

  const elapsed = (): number => Math.max(0, now() - startedAt);

  while (elapsed() < maxWaitMs) {
    const status = await readStatus(readPort, params.signature);
    if (status.kind === "found") {
      if (status.verdict.durable) {
        return statusOutcome(status.verdict, params.signature, sendAttempts, elapsed());
      }
      // `processed` means the tx executed in a bank a fork can still skip. It
      // is real evidence a copy exists (it blocks `expired` below) but not a
      // durable landing, so keep polling for `confirmed`/`finalized`.
      provisionalObserved = true;
    }
    const expiry = await blockExpiry(readPort, params.lastValidBlockHeight);
    if (expiry.expired) {
      expiredObserved = true;
      break;
    }
    await sleep(Math.min(loopMs, Math.max(0, maxWaitMs - elapsed())));
    if (elapsed() >= maxWaitMs) break;
    if (now() >= nextRebroadcastAt) {
      const retry = await sendOnce(params, sendOptions, payloadRefused);
      sendAttempts += retry.attempts;
      lastError = retry.lastError ?? lastError;
      alreadyProcessedEvidence = alreadyProcessedEvidence || retry.alreadyProcessed;
      payloadRefused = payloadRefused || retry.refused;
      nextRebroadcastAt = now() + rebroadcastMs;
    }
  }

  const finalCheckDeadline =
    params.finalCheckBudgetMs === undefined ? null : now() + params.finalCheckBudgetMs;
  const final = await finalAuthoritativeCheck(
    params,
    readPort,
    sendAttempts,
    elapsed,
    expiredObserved,
    alreadyProcessedEvidence,
    provisionalObserved,
    () =>
      finalCheckDeadline === null
        ? Number.POSITIVE_INFINITY
        : Math.max(0, finalCheckDeadline - now()),
  );
  if (final.outcome !== null) return final.outcome;
  if (final.expired) {
    return {
      status: "expired",
      signature: params.signature,
      lastError,
      blockHeight: final.blockHeight,
      sendAttempts,
      elapsedMs: elapsed(),
    };
  }
  // No proof of expiry and no authoritative landing: the tx is UNRESOLVED and
  // may still land. Callers must never submit a replacement on this outcome.
  return {
    status: "unknown",
    signature: params.signature,
    lastError: lastError ?? (final.provisional ? PROCESSED_ONLY_NOTE : null),
    blockHeight: final.blockHeight,
    sendAttempts,
    elapsedMs: elapsed(),
  };
}
