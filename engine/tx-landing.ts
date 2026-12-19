import type { JsonValue } from "./types.js";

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
 * - an RPC "already processed"/"already been processed" reply is a LANDING
 *   signal, not a failure — it means a previous copy is on chain;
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
 *   `expired` would duplicate the entry/exit.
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

/** Send outcome for one attempt: landed-hint, success, or the last error. */
interface SendAttempt {
  readonly attempts: number;
  readonly lastError: string | null;
  readonly alreadyProcessed: boolean;
}

async function tryPortSend(
  port: TxLandingPort,
  serialized: Uint8Array,
  options: TxLandingSendOptions,
): Promise<{
  readonly sent: boolean;
  readonly error: string | null;
  readonly alreadyProcessed: boolean;
}> {
  try {
    await port.send(serialized, options);
    return { sent: true, error: null, alreadyProcessed: false };
  } catch (error) {
    const text = error instanceof Error ? error.message : "send failed";
    return { sent: false, error: text, alreadyProcessed: isAlreadyProcessedError(text) };
  }
}

/**
 * Send once on the dedicated port, then on the read-pool fallback when the
 * dedicated leg fails. An already-processed reply short-circuits as a hint.
 */
async function sendOnce(
  params: SendAndConfirmParams,
  options: TxLandingSendOptions,
): Promise<SendAttempt> {
  const dedicated = await tryPortSend(params.sendPort, params.serialized, options);
  if (dedicated.sent || dedicated.alreadyProcessed) {
    return {
      attempts: 1,
      lastError: dedicated.error,
      alreadyProcessed: dedicated.alreadyProcessed,
    };
  }
  const readPort = params.readPort;
  if (readPort === undefined || readPort.send === params.sendPort.send) {
    return { attempts: 1, lastError: dedicated.error, alreadyProcessed: false };
  }
  const fallback = await tryPortSend(readPort, params.serialized, options);
  if (fallback.sent || fallback.alreadyProcessed) {
    return { attempts: 2, lastError: fallback.error, alreadyProcessed: fallback.alreadyProcessed };
  }
  return {
    attempts: 2,
    lastError: fallback.error ?? dedicated.error,
    alreadyProcessed: false,
  };
}

function landingSendOptions(params: SendAndConfirmParams): TxLandingSendOptions {
  return { maxRetries: 0, skipPreflight: params.skipPreflight ?? true };
}

interface StatusVerdict {
  readonly error: string | null;
  readonly slot: number | null;
  readonly confirmations: number | null;
}

/**
 * Interpret one signature status. null = not observed yet. A non-null `err`
 * ALWAYS means a failed execution, even when the formatter yields no text
 * (an empty-string error is a valid JsonValue).
 */
function statusVerdict(status: TxSignatureStatus): StatusVerdict | null {
  if (status.err !== null && status.err !== undefined) {
    return {
      error: landingErrorText(status.err) ?? "transaction failed",
      slot: status.slot,
      confirmations: status.confirmations,
    };
  }
  const confirmation = status.confirmationStatus;
  // Any observed status means the transaction is on chain. `processed` is a
  // fork-possible state but still proves the tx executed somewhere; waiting
  // only for `confirmed` reintroduces the timeout-vs-landed race. A status with
  // no confirmationStatus and confirmations:null is the legacy finalized shape
  // the adapter already accepts.
  const observed =
    confirmation === "processed" ||
    confirmation === "confirmed" ||
    confirmation === "finalized" ||
    confirmation === undefined ||
    status.confirmations !== null;
  if (!observed) return null;
  return { error: null, slot: status.slot, confirmations: status.confirmations };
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
   * COMPLETED negative status read. An unavailable read never yields expired.
   */
  readonly expired: boolean;
}

async function finalAuthoritativeCheck(
  params: SendAndConfirmParams,
  readPort: TxLandingPort,
  sendAttempts: number,
  elapsed: () => number,
  expiredObserved: boolean,
  alreadyProcessed: boolean,
): Promise<FinalCheck> {
  // Probe expiry FIRST so the authoritative reads below happen after an
  // observed expiry: a tx that landed just before expiry must never be
  // reported `expired` because the reads ran before the probe.
  const probe = await blockExpiry(readPort, params.lastValidBlockHeight);
  const expired = expiredObserved || probe.expired;
  const status = await readStatus(readPort, params.signature);
  if (status.kind === "found") {
    return {
      outcome: statusOutcome(status.verdict, params.signature, sendAttempts, elapsed()),
      blockHeight: probe.height,
      expired: false,
    };
  }
  const transaction = await readTransaction(params, readPort, sendAttempts, elapsed());
  if (transaction.outcome !== null) {
    return { outcome: transaction.outcome, blockHeight: probe.height, expired: false };
  }
  if (!expired) {
    return { outcome: null, blockHeight: probe.height, expired: false };
  }
  // `expired` additionally requires a completed negative status read; a failed
  // status read cannot prove the transaction did not execute before expiry.
  // And it requires no already-processed send evidence: a read port without
  // transaction-history access may simply be blind to a copy the send RPC saw
  // execute, so that signature stays UNRESOLVED (never re-submittable).
  const conclusive =
    !alreadyProcessed && status.kind === "not_found" && transaction.kind !== "unavailable";
  return { outcome: null, blockHeight: probe.height, expired: conclusive };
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
 * before returning any failure. Never reports `expired` for a landed tx.
 */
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
  const sendOptions = landingSendOptions(params);

  const first = await sendOnce(params, sendOptions);
  sendAttempts += first.attempts;
  lastError = first.lastError;
  alreadyProcessedEvidence = first.alreadyProcessed;
  let nextRebroadcastAt = startedAt + rebroadcastMs;

  const elapsed = (): number => Math.max(0, now() - startedAt);

  while (elapsed() < maxWaitMs) {
    const status = await readStatus(readPort, params.signature);
    if (status.kind === "found") {
      return statusOutcome(status.verdict, params.signature, sendAttempts, elapsed());
    }
    const expiry = await blockExpiry(readPort, params.lastValidBlockHeight);
    if (expiry.expired) {
      expiredObserved = true;
      break;
    }
    await sleep(Math.min(loopMs, Math.max(0, maxWaitMs - elapsed())));
    if (elapsed() >= maxWaitMs) break;
    if (now() >= nextRebroadcastAt) {
      const retry = await sendOnce(params, sendOptions);
      sendAttempts += retry.attempts;
      lastError = retry.lastError ?? lastError;
      alreadyProcessedEvidence = alreadyProcessedEvidence || retry.alreadyProcessed;
      nextRebroadcastAt = now() + rebroadcastMs;
    }
  }

  const final = await finalAuthoritativeCheck(
    params,
    readPort,
    sendAttempts,
    elapsed,
    expiredObserved,
    alreadyProcessedEvidence,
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
    lastError,
    blockHeight: final.blockHeight,
    sendAttempts,
    elapsedMs: elapsed(),
  };
}
