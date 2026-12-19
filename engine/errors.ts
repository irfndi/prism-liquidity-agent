import { Data } from "effect";
import type { EntryPreparationOutcome, FeeConversionLegResult } from "./services.js";

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly message: string;
  readonly issues?: ReadonlyArray<{ readonly path: string; readonly message: string }>;
}> {}

export class AdapterError extends Data.TaggedError("AdapterError")<{
  readonly message: string;
  readonly poolAddress?: string;
  readonly cause?: unknown;
  /**
   * Per-leg fee-conversion evidence when the conversion produced no output:
   * the caller records every attempted leg instead of a mint-less aggregate.
   */
  readonly legResults?: ReadonlyArray<FeeConversionLegResult>;
}> {}

/**
 * A transaction was BROADCAST but its landing could not be established (the
 * landing monitor could not prove execution or expiry). It may still land, so
 * callers must never resubmit a replacement — the signature is carried so the
 * outcome can be persisted as pending verification.
 */
export class TxUnresolvedError extends Data.TaggedError("TxUnresolvedError")<{
  readonly message: string;
  readonly signature: string;
  readonly cause?: unknown;
}> {}

/**
 * A multi-provider send operation ended without a definitive outcome because an
 * EARLIER attempt may already have forwarded the signed bytes (timeout, reset,
 * 5xx) even though the LAST provider answered with a definite refusal or a
 * circuit-breaker error. The bytes may still land, so this is a stronger form
 * of {@link TxUnresolvedError}: callers must keep the signature and never
 * resubmit a replacement, and a later provider-local refusal must not erase the
 * earlier ambiguous submission.
 */
export class TxSendAmbiguityError extends Data.TaggedError("TxSendAmbiguityError")<{
  readonly message: string;
  readonly cause?: unknown;
  /**
   * The FINAL provider answered with a definite refusal (not a transport error
   * or breaker): the outcome stays unresolved because an earlier attempt may
   * have forwarded the bytes, but the refused payload must not be handed to the
   * read pool. Separate bit from the ambiguity itself so neither routing rule
   * erases the other.
   */
  readonly readPoolWithheld?: boolean;
}> {}

/**
 * Confirmation did not settle. `expired` is a PROVEN non-landing (safe to
 * retry), `execution_failed` is a PROVEN on-chain failure, and `timeout` is
 * ambiguous (the transaction may still land) and callers must upgrade it to
 * `TxUnresolvedError` rather than resubmit.
 */
export class TxConfirmError extends Data.TaggedError("TxConfirmError")<{
  readonly message: string;
  readonly signature: string;
  readonly reason: "expired" | "timeout" | "execution_failed";
}> {}

/**
 * A live ENTER was submitted but not resolved. Mirrors `PositionCloseError`'s
 * contract on the entry side: `unknown` means the position may exist on-chain
 * (never roll back, never resubmit); `not_submitted` means nothing left the
 * wallet. `positionPubKey` is the pre-generated position identity.
 */
export class PositionEnterError extends Data.TaggedError("PositionEnterError")<{
  readonly message: string;
  readonly poolAddress: string;
  readonly positionPubKey: string;
  readonly outcome: "unknown" | "not_submitted";
  readonly stage: "build" | "send" | "confirm" | "post_broadcast";
  readonly submittedTxSignature: string | null;
  readonly cause?: unknown;
}> {}

/** Pre/post wallet token deltas captured on a multi-tx partial close failure. */
export interface PartialCloseWithdrawalEvidence {
  readonly tokenXMint?: string | undefined;
  readonly tokenYMint?: string | undefined;
  readonly withdrawnXAtomic?: string | undefined;
  readonly withdrawnYAtomic?: string | undefined;
  readonly withdrawnXMeasured?: boolean | undefined;
  readonly withdrawnYMeasured?: boolean | undefined;
}

export class PositionCloseError extends Data.TaggedError("PositionCloseError")<{
  readonly message: string;
  readonly poolAddress: string;
  readonly positionPubKey: string;
  readonly outcome: "unknown" | "not_submitted";
  readonly stage: "build" | "send" | "confirm" | "post_broadcast";
  readonly confirmedTxSignatures: readonly string[];
  readonly submittedTxSignature: string | null;
  readonly failedIndex: number | null;
  readonly transactionCount: number;
  readonly partialWithdrawal?: PartialCloseWithdrawalEvidence | undefined;
  readonly cause?: unknown;
}> {}

export class SwapQuoteError extends Data.TaggedError("SwapQuoteError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class SwapValidationError extends Data.TaggedError("SwapValidationError")<{
  readonly stage: "quote" | "prepare" | "simulate" | "submit" | "status";
  readonly reason:
    | "malformed_payload"
    | "mint_mismatch"
    | "amount_mismatch"
    | "route_mismatch"
    | "stale_quote"
    | "slippage_exceeded"
    | "price_impact_exceeded"
    | "simulation_failed"
    | "simulation_required";
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class BlacklistError extends Data.TaggedError("BlacklistError")<{
  readonly message: string;
  readonly poolAddress?: string;
}> {}

export class DiscoverPoolsError extends Data.TaggedError("DiscoverPoolsError")<{
  readonly message: string;
  readonly url: string;
  readonly status?: number;
  readonly cause?: unknown;
}> {}

export class EntryPrepError extends Data.TaggedError("EntryPrepError")<{
  readonly code:
    | "PRICE_UNAVAILABLE"
    | "SWAP_QUOTE_FAILED"
    | "SWAP_TRANSACTION_FAILED"
    | "INSUFFICIENT_BALANCE_AFTER_SWAP"
    | "INSUFFICIENT_USDC_BALANCE"
    | "BALANCE_READ_FAILED"
    | "NO_WALLET";
  readonly message: string;
  readonly poolAddress?: string;
  readonly cause?: unknown;
  readonly partialPreparation?: EntryPreparationOutcome;
}> {}

export class PersistenceContractError extends Data.TaggedError("PersistenceContractError")<{
  readonly entity: "token_candidate" | "execution_operation" | "settlement_job";
  readonly field: "state" | "operation_type" | "status" | "destination_asset";
  readonly value: string;
}> {}

// Effect.tryPromise wraps rejections in UnknownException, whose `message` is a
// generic "An error has occurred" wrapper — `String(err)` renders only that
// wrapper and hides the real failure (e.g. "Gateway 1008: ..."). Walk the `.cause`
// chain to the deepest non-empty Error message; fall back to `String(err)` when the
// chain holds no Error with a message. A `seen` set guards self-referential causes.
export function underlyingErrorMessage<T>(err: T): string {
  let deepest: string | null = null;
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (
    current !== null &&
    current instanceof Object &&
    !(current instanceof Function) &&
    !seen.has(current)
  ) {
    seen.add(current);
    if (current instanceof Error && current.message.length > 0) {
      deepest = current.message;
    }
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    current = "cause" in current ? (current as { readonly cause: unknown }).cause : undefined;
  }
  if (deepest !== null) return deepest;
  return err instanceof Error ? err.message : String(err);
}

/**
 * Find a `PositionEnterError` through adapter/Effect error wrappers.
 *
 * The production adapter may surface the structural ENTER outcome inside an
 * `AdapterError` (or an Effect `UnknownException`), so checking only the outer
 * error would send an ambiguous funded ENTER down the definite-failure path
 * (rollback + retry → duplicate entry). Walk the `cause` chain; a cycle is
 * guarded by `seen`.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- error boundary: adapter/Effect failures arrive as arbitrary wrapped values (AdapterError, UnknownException, plain Errors), each checked structurally below.
export function positionEnterErrorFrom(err: unknown): PositionEnterError | null {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (
    current !== null &&
    current !== undefined &&
    current instanceof Object &&
    !seen.has(current)
  ) {
    seen.add(current);
    if (current instanceof PositionEnterError) return current;
    if (!("cause" in current)) {
      current = undefined;
      continue;
    }
    // SAFETY: the `in` guard above proves this object carries a `cause` member.
    current = (current as { readonly cause: unknown }).cause;
  }
  return null;
}
