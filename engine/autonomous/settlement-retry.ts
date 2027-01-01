import type { VenueId } from "../venue.js";
import * as Effect from "effect/Effect";
import { SOL_MINT } from "../constants.js";
import {
  SwapValidationError,
  isPriceImpactExceededError,
  isTransientSimulationError,
} from "../errors.js";
import { createLogger } from "../logger.js";
import type { AdapterApi, DbApi } from "../services.js";
import type { AutonomousTokenMode, SettlementJobRecord } from "../types.js";
import { nextSettlementRetryAt } from "./safety-pauses.js";
import { settlementRetryStateKernel } from "../blood-ops-market-guards-kernels.js";
import { syntheticAttributionKeyOf } from "../synthetic-settlements.js";

const logger = createLogger("autonomous-runtime");

export interface SettlementProcessorInput {
  readonly adapter: AdapterApi;
  /** Venue whose descriptor owns settlement exit quotes (default DLMM). */
  readonly venue?: VenueId | undefined;
  readonly db: DbApi;
  readonly jobs: ReadonlyArray<SettlementJobRecord>;
  readonly mode: AutonomousTokenMode;
  readonly now: number;
  readonly maxSwapSlippageBps: number;
  /**
   * Settlement sale-impact guard (AX-X): maximum tolerated quoted shortfall
   * vs the token leg's spot value, in percent (default config 5). A quote
   * shorting more than this sells only the largest probed prefix chunk
   * within the cap (down to a 1/8 dust floor) and leaves the remainder as a
   * fresh pending job. Absent = guard off (legacy callers keep the
   * single-sale behavior); the program always passes the validated config.
   */
  readonly settlementMaxImpactPct?: number;
  /**
   * Bounded post-close exit settlement unwind ceiling (bps), config
   * `EXIT_SETTLEMENT_MAX_IMPACT_BPS`. ONLY used after the standard 100 bps
   * full + dyadic (1/2, 1/4, 1/8) attempts all fail with
   * `price_impact_exceeded`; the adapter clamps it to `[configured cap, 500]`.
   * Absent or <= 100 = disabled (100 bps).
   */
  readonly exitSettlementMaxImpactBps?: number | undefined;
  readonly settlementDustUsd?: number;
  /** Live close cost: per-transaction gas, USD (entry + exit = 2 txs). */
  readonly liveCloseTxCostUsd?: number;
  /** Live close cost: per-claim transaction cost, USD. */
  readonly liveClaimTxCostUsd?: number;
  /** SOL price (USD/SOL) at settlement finalize for the SOL-denominated
   *  realized twin (AX-R). Absent/0 → finalized SOL realized stays null. */
  readonly solPriceUsd?: number;
  /** Notification hook when actualization keeps the booked spot realized
   *  because confirmed group sales cover too little of the withdrawn leg. */
  readonly onActualizationSkipped?: (details: {
    readonly positionId: string;
    readonly nonDirectWithdrawnUsd: number;
    readonly groupGrossSaleUsd: number;
    readonly bookedUsd: number;
  }) => void;
}

export function atomicUsd(amountAtomic: bigint, decimals: number, priceUsd: number): number {
  const scale = 10n ** BigInt(decimals);
  const whole = amountAtomic / scale;
  const remainder = amountAtomic % scale;
  return (Number(whole) + Number(remainder) / Number(scale)) * priceUsd;
}

/**
 * Issue #166: classifies a settlement failure as transient (retryable) vs
 * definitively terminal. HTTP 408/425/429/5xx from the quote/swap API and
 * network-level failures (timeouts, resets, DNS, aborts, unavailable price
 * reads) are transient by definition — a rate limit clears, a connection
 * recovers, a price feed returns. Anything else (insufficient funds, invalid
 * params, malformed payloads) will not fix itself by retrying.
 */
const TRANSIENT_HTTP_STATUS =
  /(?:failed|HTTP):?\s*(408|425|429|5\d{2})\b|HTTP\/\d(?:\.\d)?\s+(408|425|429|5\d{2})\b|status code (408|425|429|5\d{2})\b/i;
const TRANSIENT_NETWORK =
  /fetch failed|timeout|timed out|timedout|aborted|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|connection refused|connection reset|network error|too many requests|stale_quote|quote age \d+ms is invalid|circuit breaker (?:is )?open|all rpc provider circuits are open|no (?:eligible|available) rpc endpoint|all rpc endpoints (?:are )?(?:open|parked|unavailable)|sol price unavailable|token prices? unavailable|price read (?:failed|unavailable)|settlement probe kernel unavailable|swap price impact kernel unavailable/i;

/**
 * Nested `cause` messages. Effect wraps a rejected `tryPromise` in an
 * `UnknownError` whose own message is "An error occurred in Effect.tryPromise";
 * the network text (`fetch failed`, abort) lives only on the cause. Reading
 * the cause chain keeps that failure retryable instead of terminalizing an
 * unexpired settlement.
 */
function settlementCauseMessages<T>(error: T): string[] {
  const messages: string[] = [];
  let cause: unknown = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth += 1) {
    messages.push(cause.message);
    cause = cause.cause;
  }
  return messages;
}

export function isTransientSettlementError<T>(error: T): boolean {
  // Every SwapValidationError reason except the explicitly transient ones
  // (price-impact spikes, pre-broadcast stale quotes and fail-closed transient
  // simulation failures) is deterministic — malformed payloads, tx
  // verification failures, slippage/route/amount mismatches, and
  // simulation-required failures must stay immediately terminal even if their
  // diagnostic text happens to look like a transient HTTP/network error.
  if (error instanceof SwapValidationError) {
    if (error.reason === "simulation_failed") return isTransientSimulationError(error);
    if (error.reason !== "price_impact_exceeded" && error.reason !== "stale_quote") {
      return false;
    }
  }
  const primary = error instanceof Error ? error.message : String(error);
  const message = [primary, ...settlementCauseMessages(error)].join(" | ");
  // Anchored to HTTP-status context — a bare \b\d{3}\b would classify
  // deterministic messages like "need 500 lamports" as transient and retry
  // them forever instead of terminalizing.
  return (
    TRANSIENT_HTTP_STATUS.test(message) ||
    TRANSIENT_NETWORK.test(message) ||
    isPriceImpactExceededError(error) ||
    isTransientSimulationError(error)
  );
}

function ambiguousPreparedJob<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
  attempts: number,
  expired: boolean,
): SettlementJobRecord {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ...job,
    status: expired ? "terminal" : "prepared",
    attempts,
    nextRetryAt: expired ? null : nextSettlementRetryAt(now, attempts),
    error: expired
      ? `${message} — reconciliation expired; terminal`
      : `${message} — reconciliation required (prepared settlement has no signature; not re-quoting)`,
    updatedAt: now,
  };
}

function terminalFailedJob<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
  attempts: number,
): SettlementJobRecord {
  return {
    ...job,
    status: "terminal",
    attempts,
    nextRetryAt: null,
    error: error instanceof Error ? error.message : String(error),
    updatedAt: now,
  };
}

function transientFailedJob<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
  attempts: number,
  expired: boolean,
): SettlementJobRecord {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ...job,
    status: expired ? "terminal" : "retryable",
    attempts,
    nextRetryAt: expired ? null : nextSettlementRetryAt(now, attempts),
    error: expired ? `${message} — expired during outage; terminal` : message,
    updatedAt: now,
  };
}

/**
 * Persistence failures (e.g. a transient SQLite lock while recording a
 * pre-submit state) are infrastructure errors, never deterministic swap
 * failures: keep the job retryable within its expiry window instead of
 * terminalizing it through isTransientSettlementError.
 */
export function persistenceFailedJob<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
): SettlementJobRecord {
  return transientFailedJob(job, now, error, job.attempts + 1, now >= job.expiresAt);
}

/**
 * Blood-primary settlement retry state machine (`settlement_retry_state`).
 * The error-string transient classification stays TypeScript host projection.
 * Failure policy: keep the job retryable within expiry (or prepared when no
 * signature exists, never re-quoting an ambiguous prepared settlement);
 * expired jobs terminalize.
 */
export async function retryableJob<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
): Promise<SettlementJobRecord> {
  const attempts = job.attempts + 1;
  const expired = now >= job.expiresAt;
  const preparedNoSig = job.status === "prepared" && job.txSignature === null;
  const transient = isTransientSettlementError(error);
  const state =
    (await settlementRetryStateKernel({
      preparedNoSig,
      transient,
      expired,
      blockhashExpiredConfirmed: false,
    })) ?? (expired ? 0 : preparedNoSig ? 2 : 1);
  if (state === 2) return ambiguousPreparedJob(job, now, error, attempts, expired);
  if (state === 1) return transientFailedJob(job, now, error, attempts, expired);
  if (preparedNoSig) return ambiguousPreparedJob(job, now, error, attempts, expired);
  if (transient) return transientFailedJob(job, now, error, attempts, expired);
  return terminalFailedJob(job, now, error, attempts);
}

/** Synchronous fail-safe used only when the retry-state promise itself rejects. */
export function retryableJobFailSafe<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
): SettlementJobRecord {
  const attempts = job.attempts + 1;
  const expired = now >= job.expiresAt;
  const preparedNoSig = job.status === "prepared" && job.txSignature === null;
  if (expired) return terminalFailedJob(job, now, error, attempts);
  if (preparedNoSig) return ambiguousPreparedJob(job, now, error, attempts, false);
  return transientFailedJob(job, now, error, attempts, false);
}

export function reconciliationJob<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
): SettlementJobRecord {
  // Like retryableJob/retainSubmittedSettlement, the max-pending window is a
  // hard bound: a broadcast whose output evidence never materializes must
  // terminalize at expiry instead of looping prepared forever (observed
  // live: one job at 3,004 attempts over 210h, permanently re-arming the
  // settlement_overdue pause). Terminal here means "unprovable in-window —
  // operator reconciles from chain", never a silent success.
  const expired = now >= job.expiresAt;
  const message = error instanceof Error ? error.message : String(error);
  return {
    ...job,
    status: expired ? "terminal" : "prepared",
    attempts: job.attempts + 1,
    nextRetryAt: null,
    error: expired ? `${message} — reconciliation expired; terminal` : message,
    updatedAt: now,
  };
}

/** Narrowed swap operations for the settlement fresh-submit path. */
export interface SettlementSwapOps {
  readonly quoteSwap: NonNullable<AdapterApi["quoteSwap"]>;
  readonly prepareSwap: NonNullable<AdapterApi["prepareSwap"]>;
  readonly simulateSwap: NonNullable<AdapterApi["simulateSwap"]>;
  readonly submitSwap: NonNullable<AdapterApi["submitSwap"]>;
}

/**
 * Retains a broadcast settlement that reads `not_found` on chain.
 * A broadcast settlement recovered after a confirmation/RPC failure
 * can transiently read `not_found` before the original signature
 * becomes visible. Treating that like a definitive failure re-quotes
 * and resubmits the FULL token amount — if the first transaction
 * later lands (and the wallet has pre-existing balance), the tokens
 * are sold twice. Retain the submitted state with the signature so
 * the next retry re-queries the status instead of rearming
 * submission. Once the job's max-pending window is definitively
 * past, the transaction can no longer land: terminalize it like any
 * other unrecoverable settlement so it stops retrying.
 */
function retainedSubmittedState(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  unavailableReason?: string,
): SettlementJobRecord {
  const attempts = job.attempts + 1;
  const expired = input.now >= job.expiresAt;
  return {
    ...job,
    status: expired ? ("terminal" as const) : ("submitted" as const),
    attempts,
    nextRetryAt: expired ? null : nextSettlementRetryAt(input.now, attempts),
    error: expired
      ? "Swap signature not found until expiry — requires operator reconciliation"
      : (unavailableReason ?? job.error),
    updatedAt: input.now,
  };
}

/**
 * Proves a broadcast settlement's blockhash expired AND the signature is
 * still absent: finalized block height strictly past the persisted
 * lastValidBlockHeight plus a fresh history-searched status read that is
 * still `not_found`. Any RPC error, missing height, or non-not_found status
 * fails closed (returns false) so the job stays `submitted`.
 */
function blockhashExpiryProof(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
): Effect.Effect<boolean, never> {
  const lastValidBlockHeight = job.lastValidBlockHeight;
  const txSignature = job.txSignature;
  const getProof = input.adapter.getBlockhashExpiryProof;
  if (
    lastValidBlockHeight == null ||
    !Number.isSafeInteger(lastValidBlockHeight) ||
    txSignature === null ||
    getProof === undefined
  ) {
    return Effect.succeed(false);
  }
  return Effect.gen(function* () {
    const proof = yield* getProof(txSignature);
    if (!Number.isSafeInteger(proof.finalizedBlockHeight)) return false;
    if (proof.finalizedBlockHeight <= lastValidBlockHeight) return false;
    return proof.signatureStatus === "not_found";
  }).pipe(
    Effect.catch((error) => {
      logger.warn(
        "[settlement-expiry] blockhash expiry proof failed; retaining submitted signature",
        {
          jobId: job.id,
          txSignature,
          lastValidBlockHeight,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return Effect.succeed(false);
    }),
  );
}

/**
 * Retains the submitted signature (or terminalizes at expiry), except when a
 * `not_found` signature is proven dead: finalized height past the persisted
 * lastValidBlockHeight and a re-checked status still null. Only then is the
 * broadcast evidence cleared to `retryable` for a safe re-quote; the
 * settlement retry kernel encodes that transition (`blockhashExpiredConfirmed`).
 */
function retainSubmittedSettlement(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  unavailableReason?: string,
): Effect.Effect<SettlementJobRecord, Error> {
  const retained = retainedSubmittedState(input, job, unavailableReason);
  if (retained.status === "terminal") return Effect.succeed(retained);
  if (job.lastValidBlockHeight == null || job.txSignature === null) {
    return Effect.succeed(retained);
  }
  return Effect.gen(function* () {
    const proven = yield* blockhashExpiryProof(input, job);
    if (!proven) return retained;
    const state = yield* Effect.tryPromise({
      try: () =>
        settlementRetryStateKernel({
          preparedNoSig: false,
          transient: false,
          expired: false,
          blockhashExpiredConfirmed: true,
        }),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (state !== null && state !== 3) return retained;
    return {
      ...job,
      status: "retryable" as const,
      attempts: retained.attempts,
      nextRetryAt: nextSettlementRetryAt(input.now, retained.attempts),
      txSignature: null,
      lastValidBlockHeight: null,
      error: `Broadcast swap blockhash expired (lastValidBlockHeight ${String(job.lastValidBlockHeight)}) with signature still not_found — cleared for re-quote`,
      updatedAt: input.now,
    };
  });
}

/** Confirms a broadcast settlement from on-chain swap-output evidence. */
function confirmFromSwapEvidence(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  txSignature: string,
): Effect.Effect<SettlementJobRecord | null, Error> {
  const getOutput = input.adapter.getConfirmedSwapOutput;
  if (!getOutput) return Effect.succeed(null);
  return Effect.gen(function* () {
    const evidence = yield* getOutput(txSignature);
    if (!evidence || evidence.outputAtomic <= 0n) return null;
    const prices = yield* input.adapter.getTokenPrices([SOL_MINT]);
    const solPriceUsd = prices[SOL_MINT] ?? 0;
    if (!(solPriceUsd > 0)) {
      // Retain the observed output on the job: the proceeds are KNOWN even
      // while unpriceable, and a later retry (or the terminal record) must
      // not lose them. The execution fee is re-derivable from evidence.
      return reconciliationJob(
        { ...job, confirmedOutputAtomic: evidence.outputAtomic.toString() },
        input.now,
        new Error("Confirmed swap output found but SOL price unavailable for USD conversion"),
      );
    }
    return {
      ...job,
      status: "confirmed" as const,
      confirmedOutputAtomic: evidence.outputAtomic.toString(),
      outputUsd: atomicUsd(evidence.outputAtomic, 9, solPriceUsd),
      executionCostUsd: atomicUsd(evidence.feeAtomic, 9, solPriceUsd),
      nextRetryAt: null,
      error: null,
      updatedAt: input.now,
    };
  });
}

/** Confirms a finalized broadcast settlement, via stored fields or fresh evidence. */
function confirmBroadcastSettlement(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  txSignature: string,
): Effect.Effect<SettlementJobRecord, Error> {
  return Effect.gen(function* () {
    if (
      job.confirmedOutputAtomic !== null &&
      job.outputUsd !== null &&
      job.executionCostUsd !== null
    ) {
      return {
        ...job,
        status: "confirmed" as const,
        nextRetryAt: null,
        error: null,
        updatedAt: input.now,
      };
    }
    const confirmed = yield* confirmFromSwapEvidence(input, job, txSignature);
    if (confirmed) return confirmed;
    return reconciliationJob(
      job,
      input.now,
      new Error("Confirmed swap output evidence unavailable"),
    );
  });
}

/**
 * Resolves an already-broadcast settlement swap via its on-chain status.
 * Returns the updated job when the status is decisive, or null when a fresh
 * swap must be submitted (the transaction definitively failed on chain).
 */
export function resolveBroadcastSettlement(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
): Effect.Effect<SettlementJobRecord | null, Error> {
  if (!job.txSignature) return Effect.succeed(null);
  const getStatus = input.adapter.getSwapStatus;
  if (!getStatus) {
    // A broadcast job has a signature but this adapter cannot inspect it.
    // Fail closed: retain the submitted state for reconciliation instead of
    // returning null (which the processor treats as permission to re-quote
    // and re-submit the same balance).
    return retainSubmittedSettlement(
      input,
      job,
      "Broadcast swap status unavailable from adapter — retaining submitted signature for reconciliation",
    );
  }
  return Effect.gen(function* () {
    const txSignature = job.txSignature;
    if (!txSignature) return null;
    const status = yield* getStatus(txSignature);
    if (status.state === "confirmed" || status.state === "finalized") {
      return yield* confirmBroadcastSettlement(input, job, txSignature);
    }
    if (status.state === "processed") {
      return {
        ...job,
        status: "submitted" as const,
        nextRetryAt: nextSettlementRetryAt(input.now, job.attempts + 1),
        updatedAt: input.now,
      };
    }
    if (status.state === "not_found") return yield* retainSubmittedSettlement(input, job);
    // status.state === "failed": the transaction definitively failed on
    // chain — fall through and submit a fresh swap.
    return null;
  });
}

/**
 * Reconciles the sell amount with the LIVE wallet balance.
 * The job amount is fixed at creation, but a concurrent entry can consume
 * part of the wallet — quoting the stale amount makes the swap simulation
 * fail with insufficient balance. Clamps to what the wallet actually holds;
 * a failed balance read fails open (keeps the job amount — the simulation
 * still catches genuine insufficiency).
 */
export function clampSettlementToWalletBalance(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  amountAtomic: bigint,
): Effect.Effect<bigint, never> {
  const reader =
    job.tokenMint === SOL_MINT ? input.adapter.getNativeSolBalance : input.adapter.getTokenBalance;
  // Guard for partial adapters (mirrors the sweep's optional-method
  // checks): a missing balance reader fails open — keep the job
  // amount; the simulation still catches genuine insufficiency.
  if (Object.prototype.toString.call(reader) !== "[object Function]") {
    return Effect.succeed(amountAtomic);
  }
  return reader.call(input.adapter, job.tokenMint).pipe(
    Effect.catch(() => Effect.succeed(null)),
    Effect.map((balance) => (balance === null || balance >= amountAtomic ? amountAtomic : balance)),
  );
}

/**
 * Dust settlement shortcut. Returns the dust-confirmed job when the amount
 * is below the sweep cutoff (or unpriceable inside a synthetic group),
 * or null when the job must proceed to the quote path.
 */
export function dustSettlementRecord(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  amountAtomic: bigint,
  inputDecimals: number,
  inputPriceUsd: number,
): SettlementJobRecord | null {
  const settlementDustUsd = input.settlementDustUsd ?? 0;
  // Priceable sub-dust stays put (pre-existing policy): the value is
  // known and below the sweep cutoff, so it is recorded as recovered.
  if (settlementDustUsd > 0 && inputPriceUsd > 0) {
    const inputUsd = atomicUsd(amountAtomic, inputDecimals, inputPriceUsd);
    if (inputUsd < settlementDustUsd) {
      return {
        ...job,
        status: "confirmed" as const,
        attempts: job.attempts + 1,
        nextRetryAt: null,
        confirmedOutputAtomic: amountAtomic.toString(),
        outputUsd: inputUsd,
        executionCostUsd: 0,
        error: "settlement dust skipped",
        updatedAt: input.now,
      };
    }
  }
  // Issue #183: the dust skip covers unpriceable tokens too (value
  // unknown ⇒ $0) — quoting an unquotable mint returns a definitive 400
  // (no route) and previously re-queued the job forever. Confirmed ONLY
  // for synthetic settlement groups (orphan:/rollback: — no position row
  // to finalize): a real position's sweep job (EXIT residues/rewards)
  // must not be dust-confirmed, because finalizing its group would book
  // a full PnL loss while the tokens still sit in the wallet.
  const syntheticSettlementGroup = syntheticAttributionKeyOf(job) !== null;
  if (settlementDustUsd > 0 && syntheticSettlementGroup && inputPriceUsd <= 0) {
    return {
      ...job,
      status: "confirmed" as const,
      attempts: job.attempts + 1,
      nextRetryAt: null,
      confirmedOutputAtomic: amountAtomic.toString(),
      outputUsd: atomicUsd(amountAtomic, inputDecimals, inputPriceUsd),
      executionCostUsd: 0,
      error: "settlement dust skipped (no USD price)",
      updatedAt: input.now,
    };
  }
  return null;
}

/** Fresh-submit path prerequisites: all four generic swap operations must exist. */
export function requireSettlementSwapOps(
  adapter: SettlementProcessorInput["adapter"],
): Effect.Effect<SettlementSwapOps, Error> {
  return Effect.gen(function* () {
    const ops: SettlementSwapOps | null =
      adapter.quoteSwap && adapter.prepareSwap && adapter.simulateSwap && adapter.submitSwap
        ? {
            quoteSwap: adapter.quoteSwap,
            prepareSwap: adapter.prepareSwap,
            simulateSwap: adapter.simulateSwap,
            submitSwap: adapter.submitSwap,
          }
        : null;
    if (!ops) {
      return yield* Effect.fail(new Error("Generic settlement swap operations unavailable"));
    }
    return ops;
  });
}

/** Jobs that need no further work: terminal rows, future-retry rows, and fully-recorded confirmed rows. */
export function isSkippableSettlementJob(job: SettlementJobRecord, now: number): boolean {
  if (job.status === "terminal") return true;
  if (job.nextRetryAt !== null && job.nextRetryAt > now) return true;
  return (
    job.status === "confirmed" &&
    job.chunkRemainderAtomic == null &&
    job.confirmedOutputAtomic !== null &&
    job.outputUsd !== null &&
    job.executionCostUsd !== null
  );
}

/**
 * Retries queueing the remainder of a chunked sale whose first persist failed.
 * Until the remainder job is durably queued the parent job stays unconfirmed,
 * so the settlement group can never finalize partial proceeds and leave the
 * remainder to an unattributed orphan sweep.
 */
export function retryPendingChunkRemainder(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
): Effect.Effect<SettlementJobRecord, never> {
  return Effect.gen(function* () {
    const marker = job.chunkRemainderAtomic;
    if (marker === null || marker === undefined) return job;
    // A durable remainder child proves the queue attempt already landed (a
    // later parent save failure can leave the marker on the stored parent);
    // recover the confirmed parent instead of terminalizing it at expiry,
    // which would strand the child outside group finalization.
    const durableChild = yield* input.db.getSettlementJob(`${job.id}:remainder`).pipe(
      Effect.map((child) => child !== null),
      Effect.catch((error) => {
        logger.warn("[settlement-impact-chunk] remainder lookup failed; queue attempt proceeds", {
          jobId: job.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return Effect.succeed(false);
      }),
    );
    if (durableChild) {
      return {
        ...job,
        status: "confirmed" as const,
        nextRetryAt: null,
        chunkRemainderAtomic: null,
        error: null,
        updatedAt: input.now,
      };
    }
    if (input.now >= job.expiresAt) {
      return {
        ...job,
        status: "terminal" as const,
        nextRetryAt: null,
        chunkRemainderAtomic: null,
        error: `Chunk remainder (${String(marker)} atomic) unqueued at expiry — requires operator reconciliation`,
        updatedAt: input.now,
      };
    }
    let remainderAtomic: bigint;
    try {
      remainderAtomic = BigInt(marker);
    } catch {
      return {
        ...job,
        status: "terminal" as const,
        nextRetryAt: null,
        chunkRemainderAtomic: null,
        error: `Invalid chunk remainder marker: ${String(marker)} — requires operator reconciliation`,
        updatedAt: input.now,
      };
    }
    const remainder = buildSettlementRemainderJob(job, remainderAtomic, input.now);
    const queued = yield* input.db.saveSettlementJob(remainder).pipe(
      Effect.as(true),
      Effect.catch((error) => {
        logger.warn(
          "[settlement-impact-chunk] remainder persist retry failed; holding group unconfirmed",
          {
            jobId: job.id,
            remainderJobId: remainder.id,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return Effect.succeed(false);
      }),
    );
    if (!queued) {
      return {
        ...job,
        attempts: job.attempts + 1,
        nextRetryAt: nextSettlementRetryAt(input.now, job.attempts + 1),
        updatedAt: input.now,
      };
    }
    return {
      ...job,
      status: "confirmed" as const,
      nextRetryAt: null,
      chunkRemainderAtomic: null,
      error: null,
      updatedAt: input.now,
    };
  });
}

/** Terminal/exhausted and SOL fast-path results for the fresh-settlement path; null means continue to quoting. */
export function earlySettlementResult(
  job: SettlementJobRecord,
  amountAtomic: bigint,
  solPriceUsd: number,
  now: number,
): SettlementJobRecord | null {
  if (amountAtomic <= 0n) {
    return {
      ...job,
      status: "terminal" as const,
      attempts: job.attempts + 1,
      nextRetryAt: null,
      error:
        "Settlement amount exhausted — wallet holds no balance of the mint (concurrent activity consumed it)",
      updatedAt: now,
    };
  }
  if (job.tokenMint === SOL_MINT) {
    return {
      ...job,
      status: "confirmed" as const,
      confirmedOutputAtomic: amountAtomic.toString(),
      outputUsd: atomicUsd(amountAtomic, 9, solPriceUsd),
      executionCostUsd: 0,
      attempts: job.attempts + 1,
      nextRetryAt: null,
      error: null,
      updatedAt: now,
    };
  }
  return null;
}

/** Builds the confirmed record from measured SOL balance-delta evidence. */
export function buildConfirmedSettlement(
  job: SettlementJobRecord,
  amountAtomic: bigint,
  confirmedOutputAtomic: bigint,
  solPriceUsd: number,
  inputDecimals: number,
  inputPriceUsd: number,
  signature: string,
  now: number,
): SettlementJobRecord {
  const outputUsd = atomicUsd(confirmedOutputAtomic, 9, solPriceUsd);
  const realizedInputUsd =
    inputPriceUsd > 0 ? atomicUsd(amountAtomic, inputDecimals, inputPriceUsd) : outputUsd;
  return {
    ...job,
    status: "confirmed" as const,
    attempts: job.attempts + 1,
    nextRetryAt: null,
    txSignature: signature,
    confirmedOutputAtomic: confirmedOutputAtomic.toString(),
    outputUsd,
    executionCostUsd: Math.max(0, realizedInputUsd - outputUsd),
    error: null,
    updatedAt: now,
  };
}

/**
 * Builds the pending remainder job for a chunked impact-guarded sale. The id
 * is deterministic (`<jobId>:remainder`) so a retry after a partial
 * persistence failure upserts the same row instead of double-queuing.
 */
export function buildSettlementRemainderJob(
  job: SettlementJobRecord,
  remainderAtomic: bigint,
  now: number,
): SettlementJobRecord {
  return {
    ...job,
    id: `${job.id}:remainder`,
    amountAtomic: remainderAtomic.toString(),
    status: "pending",
    attempts: job.attempts + 1,
    nextRetryAt: now,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    chunkRemainderAtomic: null,
    error: "settlement impact chunk sold; remainder pending",
    updatedAt: now,
  };
}
