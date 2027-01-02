import * as Schema from "effect/Schema";
import { stringifySafe } from "./bigint-json.js";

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

/**
 * A live ENTER was aborted BEFORE the position transaction was built/signed
 * because the funded range would initialize new DLMM bin-array accounts. The
 * rent is paid by the entry that creates the shared pool account and is never
 * refunded when the position closes, so the gate refuses the burn outright.
 * The caller classifies this as a capacity-style skip (audited, never an
 * execution failure) and keeps the full rent estimate on the audit row.
 */
export class EntryBinArrayRentError extends Schema.TaggedError<
  EntryBinArrayRentError,
  { readonly brand: unique symbol }
>()("EntryBinArrayRentError", {
  message: Schema.String,
  poolAddress: Schema.String,
  newBinArrayCount: Schema.Number,
  binArrayIndices: Schema.Array(Schema.Number),
  rentLamports: Schema.Number,
  rentSol: Schema.Number,
  rentUsd: Schema.NullOr(Schema.Number),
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

/**
 * Narrow message fallback for the adapter's price-impact ceiling refusal.
 *
 * The typed contract is `SwapValidationError` with reason
 * `price_impact_exceeded`; a few legacy/test fixtures construct a bare Error
 * carrying the adapter's exact `Swap price impact exceeds <N>bps` message, so
 * this single regex keeps those classified without duplicating the predicate
 * across modules.
 */
const PRICE_IMPACT_EXCEEDED_MESSAGE = /Swap price impact exceeds \d+bps/i;

/**
 * True when `error` (or a wrapped `cause`) is the adapter's confirmed
 * price-impact ceiling refusal (`SwapValidationError` with reason
 * `price_impact_exceeded`, or the adapter's exact message shape). Shared by
 * the exit-impact probe, settlement unwind fallback and settlement retry
 * classification. Walks the cause chain with a cycle guard.
 */
// oxlint-disable-next-line complexity -- typed/message refusal check + cause chain walk + cycle guard.
export function isPriceImpactExceededError<T>(error: T): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current instanceof Object && !seen.has(current)) {
    seen.add(current);
    if (current instanceof SwapValidationError && current.reason === "price_impact_exceeded") {
      return true;
    }
    if (current instanceof Error && PRICE_IMPACT_EXCEEDED_MESSAGE.test(current.message)) {
      return true;
    }
    if (current instanceof Function || !("cause" in current)) break;
    // SAFETY: the `in` guard above proves this object carries a `cause` member.
    current = (current as { readonly cause: unknown }).cause;
  }
  return false;
}

const JUPITER_V6_PROGRAM_ID = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SIMULATION_FAILED_MESSAGE = /^Swap simulation failed\b/i;
/** Jupiter v6 `SlippageToleranceExceeded` custom code (6001 = 0x1771). */
const SIMULATION_SLIPPAGE_CODE =
  /\bCustom\b["']?\s*[:=]\s*6001\b|\bcustom program error:\s*0x1771\b|\b0x1771\b/i;
const SIMULATION_SLIPPAGE_SYMBOL = /SlippageToleranceExceeded|ExceededSlippage/i;
/**
 * Pre-broadcast simulation RPC state failures: a stale blockhash or a node
 * lagging the cluster tip clears on the next retry with a fresh quote.
 */
const TRANSIENT_SIMULATION_RPC =
  /BlockhashNotFound|Blockhash not found|node (?:is )?behind|behind (?:by \d+ slots|the (?:slot|tip))/i;

/**
 * True only for the NARROW set of simulation failures that clear on a fresh
 * quote: Jupiter v6 slippage (Custom: 6001 / 0x1771 scoped to the Jupiter v6
 * program or the SlippageToleranceExceeded symbols) and transient simulation
 * RPC state (BlockhashNotFound / node-behind). Every other simulation failure
 * — InsufficientFunds, inner-instruction/balance-delta verifier rejections,
 * unknown or non-Jupiter custom codes, a bare "Swap simulation failed" — is
 * deterministic and returns false (fail-closed).
 */
// oxlint-disable-next-line complexity -- cause-chain walk, cycle guard and fail-closed classification.
export function isTransientSimulationError<T>(error: T): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  let simulationFailure = false;
  const texts: string[] = [];
  while (current instanceof Object && !seen.has(current)) {
    seen.add(current);
    if (current instanceof SwapValidationError) {
      if (current.reason === "simulation_failed") simulationFailure = true;
      texts.push(current.message);
    } else if (current instanceof Error) {
      if (SIMULATION_FAILED_MESSAGE.test(current.message)) simulationFailure = true;
      texts.push(current.message);
    } else if (current instanceof Function) {
      break;
    } else {
      const detail = errorDetailText(current);
      if (detail !== null) texts.push(detail);
    }
    if (current instanceof Function || !("cause" in current)) break;
    // SAFETY: the `in` guard above proves this object carries a `cause` member.
    current = (current as { readonly cause: unknown }).cause;
  }
  const text = texts.join(" | ");
  if (TRANSIENT_SIMULATION_RPC.test(text)) return true;
  if (!simulationFailure) return false;
  if (!SIMULATION_SLIPPAGE_CODE.test(text)) return false;
  return text.includes(JUPITER_V6_PROGRAM_ID) || SIMULATION_SLIPPAGE_SYMBOL.test(text);
}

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

/** Maximum characters one structural failure detail may occupy in a log line. */
const MAX_ERROR_DETAIL_CHARS = 400;
/** Maximum characters one program log line may occupy in a failure message. */
const MAX_LOG_LINE_CHARS = 200;
const STRING_TAG = "[object String]";

/**
 * Diagnostic text for ONE failure value.
 *
 * Solana reports on-chain failures as PLAIN objects — most commonly
 * `{ InstructionError: [2, { Custom: 6001 }] }` — and `String()` renders any
 * such object as the literal "[object Object]". That is how a failed
 * rebalance/simulation reached the log with no diagnosis at all. Errors keep
 * their message; every other object renders as BIGINT-SAFE JSON, truncated to
 * a fixed budget (so it is diagnostic text, not guaranteed-parseable JSON); a
 * value that cannot be serialized at all (cyclic) keeps its `message`/`error`
 * field when it has one, else its prototype tag.
 */
export function errorDetailText<T>(value: T): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Error) return value.message.length > 0 ? value.message : null;
  if (value instanceof Object && !(value instanceof Function)) return objectDetailText(value);
  const text = String(value);
  return text.length > 0 ? text : null;
}

function boundedDetail(serialized: string): string {
  return serialized.length > MAX_ERROR_DETAIL_CHARS
    ? `${serialized.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
    : serialized;
}

/** The first readable scalar reason field of an unserializable object. */
function reasonFieldText<T extends object>(value: T): string | null {
  // SAFETY: the `in` guard proves the key exists; the tag check proves a string.
  const record = value as { readonly message?: unknown; readonly error?: unknown };
  for (const field of [record.message, record.error]) {
    if (Object.prototype.toString.call(field) === STRING_TAG && field !== "") {
      // SAFETY: the tag check above proves a string primitive.
      return String(field as string);
    }
  }
  return null;
}

/** Structural JSON for a failure object, bounded; a reason field or tag if unserializable. */
function objectDetailText<T extends object>(value: T): string {
  try {
    const serialized = stringifySafe(value);
    if (serialized !== undefined && serialized.length > 0) return boundedDetail(serialized);
  } catch {
    // Cyclic failure object: fall through to the reason field / tag.
  }
  return reasonFieldText(value) ?? Object.prototype.toString.call(value);
}

/**
 * Human-facing text for one failure at an adapter boundary: an Error keeps its
 * type name (`SwapQuoteError: Cannot quote swap …`), and a plain failure object
 * renders structurally instead of "[object Object]".
 */
export function describeError<T>(err: T): string {
  if (err instanceof Error) {
    return err.message.length > 0 ? `${err.name}: ${err.message}` : err.name;
  }
  return errorDetailText(err) ?? String(err);
}

interface FailureEvidence {
  readonly message: string | null;
  readonly messageDepth: number;
  readonly structural: string | null;
  readonly structuralDepth: number;
}

const NO_EVIDENCE: FailureEvidence = {
  message: null,
  messageDepth: -1,
  structural: null,
  structuralDepth: -1,
};

/** Fold one cause-chain node into the running evidence. */
function mergeEvidence<T>(evidence: FailureEvidence, node: T, depth: number): FailureEvidence {
  if (node instanceof Error) {
    if (node.message.length === 0) return evidence;
    return { ...evidence, message: node.message, messageDepth: depth };
  }
  const detail = errorDetailText(node);
  return detail === null ? evidence : { ...evidence, structural: detail, structuralDepth: depth };
}

/**
 * Deepest readable detail of a failure and its `.cause` chain.
 *
 * Effect.tryPromise wraps rejections in UnknownException, whose `message` is a
 * generic "An error has occurred" wrapper — `String(err)` renders only that
 * wrapper and hides the real failure (e.g. "Gateway 1008: ..."). The walker
 * keeps the DEEPEST Error message and, separately, the deepest structural
 * detail of a plain failure object (see `errorDetailText`). A structural cause
 * BEYOND the deepest message is appended, so an enriched outer message (a swap
 * simulation message carrying the program log tail) is never replaced by the
 * bare instruction error it already describes. A `seen` set guards cycles.
 */
export function underlyingErrorMessage<T>(err: T): string {
  let evidence = NO_EVIDENCE;
  let current: unknown = err;
  let depth = 0;
  const seen = new Set<unknown>();
  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);
    evidence = mergeEvidence(evidence, current, depth);
    if (!(current instanceof Object) || current instanceof Function) break;
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    current = "cause" in current ? (current as { readonly cause: unknown }).cause : undefined;
    depth += 1;
  }
  return composeFailureText(evidence, err);
}

/** An empty JSON object/array or a bare prototype tag carries no reason. */
function hasNoStructuralDetail(detail: string): boolean {
  return detail === "{}" || detail === "[]" || detail === "[object Object]";
}

/** Compose the deepest message with any structural cause that lies beyond it. */
function composeFailureText<T>(evidence: FailureEvidence, err: T): string {
  const { message, messageDepth, structural, structuralDepth } = evidence;
  if (message === null) {
    return structural ?? (err instanceof Error ? err.message : String(err));
  }
  const addsDetail =
    structural !== null &&
    structuralDepth > messageDepth &&
    !hasNoStructuralDetail(structural) &&
    !message.includes(structural);
  return addsDetail ? `${message}; cause: ${structural}` : message;
}

/**
 * Last few program log lines from a failed simulation, joined for one log
 * line. Solana's `logs` array is the ONLY place a simulation failure explains
 * itself (custom program error, anchor constraint, missing account), so the
 * tail is what makes a swap/rebalance failure diagnosable. Cursor-style noise
 * ("Program return: …", "…consumed … compute units") is dropped, entries that
 * are not strings are rendered through `errorDetailText` instead of throwing,
 * and every line is bounded — this runs while BUILDING the failure message, so
 * it must never throw and never emit an unbounded line.
 */
export function programLogTail(
  logs: ReadonlyArray<string> | null | undefined,
  maxLines = 6,
): string | null {
  if (!Array.isArray(logs)) return null;
  const tail: string[] = [];
  for (let index = logs.length - 1; index >= 0 && tail.length < maxLines; index -= 1) {
    const line = (errorDetailText(logs[index]) ?? "").trim();
    if (isLogNoise(line)) continue;
    tail.unshift(line.length > MAX_LOG_LINE_CHARS ? `${line.slice(0, MAX_LOG_LINE_CHARS)}…` : line);
  }
  return tail.length > 0 ? tail.join(" / ") : null;
}

/** Empty lines and compute-unit/return trailers carry no failure reason. */
function isLogNoise(line: string): boolean {
  return (
    line === "" ||
    line.startsWith("Program return: ") ||
    (line.includes("consumed ") && line.includes("compute units"))
  );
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

/**
 * Find an `EntryBinArrayRentError` through adapter/Effect error wrappers.
 * Mirrors `positionEnterErrorFrom`: the adapter wraps the structural pre-entry
 * abort in an `AdapterError` (and Effect may wrap that again), so the caller
 * must walk the `cause` chain to classify it as a capacity-style skip.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- error boundary: adapter/Effect failures arrive as arbitrary wrapped values (AdapterError, UnknownException, plain Errors), each checked structurally below.
export function entryBinArrayRentErrorFrom(err: unknown): EntryBinArrayRentError | null {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (
    current !== null &&
    current !== undefined &&
    current instanceof Object &&
    !seen.has(current)
  ) {
    seen.add(current);
    if (current instanceof EntryBinArrayRentError) return current;
    if (!("cause" in current)) {
      current = undefined;
      continue;
    }
    // SAFETY: the `in` guard above proves this object carries a `cause` member.
    current = (current as { readonly cause: unknown }).cause;
  }
  return null;
}
