import { Schema } from "effect";

export { InvariantViolationError } from "./invariants.js";

const FeeConversionLegResultSchema = Schema.Struct({
  mint: Schema.String,
  amountAtomic: Schema.String,
  status: Schema.Literals(["converted", "skipped", "failed", "unresolved"]),
  outputAtomic: Schema.NullOr(Schema.String),
  signature: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  passthrough: Schema.optionalKey(Schema.Boolean),
  inputUsd: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

const PartialCloseWithdrawalEvidenceSchema = Schema.Struct({
  tokenXMint: Schema.optionalKey(Schema.String),
  tokenYMint: Schema.optionalKey(Schema.String),
  withdrawnXAtomic: Schema.optionalKey(Schema.String),
  withdrawnYAtomic: Schema.optionalKey(Schema.String),
  withdrawnXMeasured: Schema.optionalKey(Schema.Boolean),
  withdrawnYMeasured: Schema.optionalKey(Schema.Boolean),
});

const EntryPreparationReceiptSchema = Schema.Struct({
  inputMint: Schema.String,
  outputMint: Schema.String,
  inputAmountAtomic: Schema.BigInt,
  acquiredAmountAtomic: Schema.BigInt,
  txSignature: Schema.String,
  inputUsd: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  acquiredUsd: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  feeUsd: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

const EntryPreparationOutcomeSchema = Schema.Struct({
  status: Schema.Literals(["complete", "partial"]),
  receipts: Schema.Array(EntryPreparationReceiptSchema),
});

export class ConfigError extends Schema.TaggedError<
  ConfigError,
  { readonly brand: unique symbol }
>()("ConfigError", {
  message: Schema.String,
  issues: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.String,
        message: Schema.String,
      }),
    ),
  ),
}) {}

export class AdapterError extends Schema.TaggedError<
  AdapterError,
  { readonly brand: unique symbol }
>()("AdapterError", {
  message: Schema.String,
  poolAddress: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Unknown),
  /**
   * Per-leg fee-conversion evidence when the conversion produced no output:
   * the caller records every attempted leg instead of a mint-less aggregate.
   */
  legResults: Schema.optionalKey(Schema.Array(FeeConversionLegResultSchema)),
}) {}

/**
 * A promise-returning seam rejected. Carries the seam label so the fail-open
 * handler can name the module+operation instead of logging a bare stack, and
 * gives the seam a real error type: `Effect.promise` types its error `never`,
 * which turns the same rejection into an unreportable fiber defect.
 */
export class PromiseSeamError extends Schema.TaggedError<
  PromiseSeamError,
  { readonly brand: unique symbol }
>()("PromiseSeamError", {
  message: Schema.String,
  seam: Schema.String,
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

/**
 * A transaction was BROADCAST but its landing could not be established (the
 * landing monitor could not prove execution or expiry). It may still land, so
 * callers must never resubmit a replacement — the signature is carried so the
 * outcome can be persisted as pending verification.
 */
export class TxUnresolvedError extends Schema.TaggedError<
  TxUnresolvedError,
  { readonly brand: unique symbol }
>()("TxUnresolvedError", {
  message: Schema.String,
  signature: Schema.String,
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

/**
 * A multi-provider send operation ended without a definitive outcome because an
 * EARLIER attempt may already have forwarded the signed bytes (timeout, reset,
 * 5xx) even though the LAST provider answered with a definite refusal or a
 * circuit-breaker error. The bytes may still land, so this is a stronger form
 * of {@link TxUnresolvedError}: callers must keep the signature and never
 * resubmit a replacement, and a later provider-local refusal must not erase the
 * earlier ambiguous submission.
 */
export class TxSendAmbiguityError extends Schema.TaggedError<
  TxSendAmbiguityError,
  { readonly brand: unique symbol }
>()("TxSendAmbiguityError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Unknown),
  /**
   * The FINAL provider answered with a definite refusal (not a transport error
   * or breaker): the outcome stays unresolved because an earlier attempt may
   * have forwarded the bytes, but the refused payload must not be handed to the
   * read pool. Separate bit from the ambiguity itself so neither routing rule
   * erases the other.
   */
  readPoolWithheld: Schema.optionalKey(Schema.Boolean),
}) {}

/**
 * Confirmation did not settle. `expired` is a PROVEN non-landing (safe to
 * retry), `execution_failed` is a PROVEN on-chain failure, and `timeout` is
 * ambiguous (the transaction may still land) and callers must upgrade it to
 * `TxUnresolvedError` rather than resubmit.
 */
export class TxConfirmError extends Schema.TaggedError<
  TxConfirmError,
  { readonly brand: unique symbol }
>()("TxConfirmError", {
  message: Schema.String,
  signature: Schema.String,
  reason: Schema.Literals(["expired", "timeout", "execution_failed"]),
}) {}

/**
 * A live ENTER was submitted but not resolved. Mirrors `PositionCloseError`'s
 * contract on the entry side: `unknown` means the position may exist on-chain
 * (never roll back, never resubmit); `not_submitted` means nothing left the
 * wallet. `positionPubKey` is the pre-generated position identity.
 */
export class PositionEnterError extends Schema.TaggedError<
  PositionEnterError,
  { readonly brand: unique symbol }
>()("PositionEnterError", {
  message: Schema.String,
  poolAddress: Schema.String,
  positionPubKey: Schema.String,
  outcome: Schema.Literals(["unknown", "not_submitted"]),
  stage: Schema.Literals(["build", "send", "confirm", "post_broadcast"]),
  submittedTxSignature: Schema.NullOr(Schema.String),
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

/** Pre/post wallet token deltas captured on a multi-tx partial close failure. */
export interface PartialCloseWithdrawalEvidence {
  readonly tokenXMint?: string | undefined;
  readonly tokenYMint?: string | undefined;
  readonly withdrawnXAtomic?: string | undefined;
  readonly withdrawnYAtomic?: string | undefined;
  readonly withdrawnXMeasured?: boolean | undefined;
  readonly withdrawnYMeasured?: boolean | undefined;
}

export class PositionCloseError extends Schema.TaggedError<
  PositionCloseError,
  { readonly brand: unique symbol }
>()("PositionCloseError", {
  message: Schema.String,
  poolAddress: Schema.String,
  positionPubKey: Schema.String,
  outcome: Schema.Literals(["unknown", "not_submitted"]),
  stage: Schema.Literals(["build", "send", "confirm", "post_broadcast"]),
  confirmedTxSignatures: Schema.Array(Schema.String),
  submittedTxSignature: Schema.NullOr(Schema.String),
  failedIndex: Schema.NullOr(Schema.Number),
  transactionCount: Schema.Number,
  partialWithdrawal: Schema.optionalKey(PartialCloseWithdrawalEvidenceSchema),
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

export class SwapQuoteError extends Schema.TaggedError<
  SwapQuoteError,
  { readonly brand: unique symbol }
>()("SwapQuoteError", {
  message: Schema.String,
  /** HTTP status of the failed Jupiter quote response (absent on transport failures). */
  status: Schema.optionalKey(Schema.Number),
  /** Provider error code/detail extracted from a failed Jupiter quote body. */
  errorCode: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

export class SwapValidationError extends Schema.TaggedError<
  SwapValidationError,
  { readonly brand: unique symbol }
>()("SwapValidationError", {
  stage: Schema.Literals(["quote", "prepare", "simulate", "submit", "status"]),
  reason: Schema.Literals([
    "malformed_payload",
    "mint_mismatch",
    "amount_mismatch",
    "route_mismatch",
    "stale_quote",
    "slippage_exceeded",
    "price_impact_exceeded",
    "simulation_failed",
    "simulation_required",
  ]),
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

export class BlacklistError extends Schema.TaggedError<
  BlacklistError,
  { readonly brand: unique symbol }
>()("BlacklistError", {
  message: Schema.String,
  poolAddress: Schema.optionalKey(Schema.String),
}) {}

export class DiscoverPoolsError extends Schema.TaggedError<
  DiscoverPoolsError,
  { readonly brand: unique symbol }
>()("DiscoverPoolsError", {
  message: Schema.String,
  url: Schema.String,
  status: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

export class EntryPrepError extends Schema.TaggedError<
  EntryPrepError,
  { readonly brand: unique symbol }
>()("EntryPrepError", {
  code: Schema.Literals([
    "PRICE_UNAVAILABLE",
    "SWAP_QUOTE_FAILED",
    "SWAP_TRANSACTION_FAILED",
    "INSUFFICIENT_BALANCE_AFTER_SWAP",
    "INSUFFICIENT_USDC_BALANCE",
    "BALANCE_READ_FAILED",
    "NO_WALLET",
  ]),
  message: Schema.String,
  poolAddress: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Unknown),
  partialPreparation: Schema.optionalKey(EntryPreparationOutcomeSchema),
}) {}

export class PersistenceContractError extends Schema.TaggedError<
  PersistenceContractError,
  { readonly brand: unique symbol }
>()("PersistenceContractError", {
  entity: Schema.Literals(["token_candidate", "execution_operation", "settlement_job"]),
  field: Schema.Literals(["state", "operation_type", "status", "destination_asset"]),
  value: Schema.String,
}) {}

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
