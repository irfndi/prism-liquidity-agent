import * as Schema from "effect/Schema";

/**
 * Runtime invariant assertions for core money and position-state boundaries.
 *
 * Leaf module: imports only `effect` (no engine/service/cycle imports) so any
 * module — pure math, DB stores, risk gates — can fail closed on an impossible
 * value without creating an import cycle.
 */

/**
 * Typed invariant failure (Effect v4 schema-backed tagged error). Carries the
 * violated invariant name, a serializable context object, and a human message.
 */
export class InvariantViolationError extends Schema.TaggedError<
  InvariantViolationError,
  { readonly brand: unique symbol }
>()("InvariantViolationError", {
  invariant: Schema.String,
  context: Schema.Unknown,
  message: Schema.String,
}) {}

export type InvariantContext = Readonly<
  Record<string, string | number | boolean | null | undefined>
>;

function fail(invariant: string, label: string, detail: string, context?: InvariantContext): never {
  throw new InvariantViolationError({
    invariant,
    context: context ?? {},
    message: `[${invariant}] ${label}: ${detail}`,
  });
}

/** `value` must be a finite number (NaN/±Infinity fail closed). */
export function assertFiniteNumber(
  value: number | null | undefined,
  label: string,
  context?: InvariantContext,
): asserts value is number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    fail("finite_number", label, `must be a finite number (received ${String(value)})`, context);
  }
}

/** `value` must be a finite number >= 0. */
export function assertFiniteNonNegative(
  value: number | null | undefined,
  label: string,
  context?: InvariantContext,
): asserts value is number {
  assertFiniteNumber(value, label, context);
  if (value < 0) {
    fail(
      "finite_non_negative",
      label,
      `must be a finite non-negative number (received ${String(value)})`,
      context,
    );
  }
}

/** `value` must be a finite number > 0. */
export function assertFinitePositive(
  value: number | null | undefined,
  label: string,
  context?: InvariantContext,
): asserts value is number {
  assertFiniteNumber(value, label, context);
  if (value <= 0) {
    fail(
      "finite_positive",
      label,
      `must be a finite positive number (received ${String(value)})`,
      context,
    );
  }
}

/** `value` must be a string with at least one non-whitespace character. */
export function assertNonEmptyString(
  value: string | null | undefined,
  label: string,
  context?: InvariantContext,
): asserts value is string {
  if (value === null || value === undefined || value.trim().length === 0) {
    fail("non_empty_string", label, "must be a non-empty string", context);
  }
}

/**
 * Structural position record accepted by the position invariant. Supports the
 * DB record's canonical names (`positionId` / `depositedUsd`) and the generic
 * shape (`id` / `entryValueUsd`) used by pure callers.
 */
export interface PositionInvariantRecord {
  readonly positionId?: string | undefined;
  readonly id?: string | undefined;
  readonly poolAddress: string;
  readonly depositedUsd?: number | undefined;
  readonly entryValueUsd?: number | undefined;
  readonly currentValueUsd?: number | null | undefined;
  readonly realizedPnlUsd?: number | null | undefined;
  readonly lowerBinId?: number | undefined;
  readonly upperBinId?: number | undefined;
}

/**
 * Position-state boundary invariant: identity is present, cost basis is a
 * finite non-negative USD amount, persisted marks/PnL are finite when known,
 * and a known bin range is ordered (`lowerBinId <= upperBinId`).
 */
export function assertValidPositionRecord(
  record: PositionInvariantRecord,
  context?: InvariantContext,
): void {
  assertNonEmptyString(record.positionId ?? record.id, "position.id", context);
  assertNonEmptyString(record.poolAddress, "position.poolAddress", context);
  assertFiniteNonNegative(
    record.depositedUsd ?? record.entryValueUsd,
    "position.entryValueUsd",
    context,
  );
  if (record.currentValueUsd !== null && record.currentValueUsd !== undefined) {
    assertFiniteNumber(record.currentValueUsd, "position.currentValueUsd", context);
  }
  if (record.realizedPnlUsd !== null && record.realizedPnlUsd !== undefined) {
    assertFiniteNumber(record.realizedPnlUsd, "position.realizedPnlUsd", context);
  }
  assertOrderedBinRange(record, context);
}

function assertOrderedBinRange(record: PositionInvariantRecord, context?: InvariantContext): void {
  if (record.lowerBinId === undefined || record.upperBinId === undefined) return;
  assertFiniteNumber(record.lowerBinId, "position.lowerBinId", context);
  assertFiniteNumber(record.upperBinId, "position.upperBinId", context);
  if (record.lowerBinId > record.upperBinId) {
    fail(
      "valid_position_record",
      "position.binRange",
      `lowerBinId ${record.lowerBinId} must be <= upperBinId ${record.upperBinId}`,
      context,
    );
  }
}

/**
 * Entry-size output invariant: finite and non-negative, and bounded by the
 * resolved hard cap when that cap is itself a finite non-negative number.
 */
export function assertValidEntrySizeOutput(
  sizeUsd: number | null | undefined,
  maxSizeUsd?: number | null,
  context?: InvariantContext,
): asserts sizeUsd is number {
  assertFiniteNonNegative(sizeUsd, "entrySize.sizeUsd", context);
  if (
    maxSizeUsd !== null &&
    maxSizeUsd !== undefined &&
    Number.isFinite(maxSizeUsd) &&
    maxSizeUsd >= 0 &&
    sizeUsd > maxSizeUsd + 1e-9
  ) {
    fail(
      "valid_entry_size_output",
      "entrySize.sizeUsd",
      `must be <= cap ${String(maxSizeUsd)} (received ${String(sizeUsd)})`,
      context,
    );
  }
}

/** Settlement-group boundary invariant: identity present, realized finite when known. */
export function assertValidSettlementInput(
  groupId: string | null | undefined,
  realizedUsd: number | null | undefined,
  context?: InvariantContext,
): void {
  assertNonEmptyString(groupId, "settlement.groupId", context);
  if (realizedUsd !== null && realizedUsd !== undefined) {
    assertFiniteNumber(realizedUsd, "settlement.realizedUsd", context);
  }
}

function isBigIntOutput(value: number | bigint): value is bigint {
  return Object.prototype.toString.call(value) === "[object BigInt]";
}

/**
 * Fee-conversion output invariant: when known (non-null), the output must be
 * non-negative and finite. Accepts USD numbers and atomic bigint totals.
 */
export function assertValidFeeConversionOutput(
  output: number | bigint | null | undefined,
  context?: InvariantContext,
): void {
  if (output === null || output === undefined) return;
  if (isBigIntOutput(output)) {
    if (output < 0n) {
      fail(
        "valid_fee_conversion_output",
        "feeConversion.outputAtomic",
        `must be non-negative (received ${String(output)})`,
        context,
      );
    }
    return;
  }
  if (!Number.isFinite(output) || output < 0) {
    fail(
      "valid_fee_conversion_output",
      "feeConversion.outputUsd",
      `must be a finite non-negative number (received ${String(output)})`,
      context,
    );
  }
}
