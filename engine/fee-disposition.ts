/**
 * Fee-disposition reporting: where claimed fees actually went.
 *
 * `FEE_DESTINATION=compound` + `AUTO_COMPOUND_FEES=false` used to claim fees
 * into the wallet and stop there — neither compounded nor converted. This
 * module is the pure read side of the fix: it classifies the durable
 * `position_events` stream into idle fee tokens, compounded fees, SOL/quote
 * conversions and exit sweeps so retention/efficiency is measurable without
 * querying ad-hoc JSON in SQL.
 *
 * Definitions (all from `position_events`, no fabricated values):
 * - claimed fees: periodic CLAIM rows (`feesUsd`, including paper accruals),
 *   excluding exit sweeps, rewards, conversion receipts and failure markers.
 * - exit-swept fees: CLAIM rows tagged `kind: "exit_sweep"` (swept at close).
 * - compounded: COMPOUND rows (`valueUsd`, live or `paper_compound`).
 * - converted: `fee_accumulation` CLAIM rows; `valueUsd` is the post-swap
 *   output actually received, `metadata.bookedNetFeesUsd` the pre-swap input
 *   value of the converted legs.
 * - idle fee tokens: claimed fees not compounded and not converted
 *   (`claimed - compounded - converted input value`, floored at 0). Failed or
 *   unresolved conversion legs land here until a later disposition moves them.
 * - feeRetentionPct: fee income kept after recorded conversion shortfall.
 * - feeEfficiencyPct: share of fee income converted, compounded or swept at
 *   exit (idle wallet tokens count as zero).
 */

import * as Schema from "effect/Schema";

export interface FeeDispositionEvent {
  readonly event: string;
  readonly valueUsd: number | null;
  readonly feesUsd: number | null;
  readonly metadata: string | null;
}

export interface FeeDispositionSummary {
  /** Periodic swap-fee claims (including paper accruals), excluding exit sweeps. */
  readonly claimedFeesUsd: number;
  /** Fees swept into the withdrawal at close (`kind: "exit_sweep"`). */
  readonly exitSweptFeesUsd: number;
  /** Claimed fees re-deployed into the position (live or paper compound). */
  readonly compoundedFeesUsd: number;
  /** Post-swap USD proceeds from `accumulate-sol` conversions. */
  readonly convertedToSolUsd: number;
  /** Post-swap USD proceeds from `accumulate-quote` conversions. */
  readonly convertedToQuoteUsd: number;
  /** Pre-swap USD value of the legs that converted (output + shortfall). */
  readonly convertedFeesBookedUsd: number;
  /** Conversion slippage/swap-fee debit recorded on conversion events. */
  readonly conversionShortfallUsd: number;
  /** Claimed fees still sitting in the wallet as tokens (not compounded/converted). */
  readonly idleFeeTokensUsd: number;
  readonly conversionFailureEvents: number;
  readonly conversionUnresolvedEvents: number;
  /** Fee income kept after conversion shortfall (0-100, null when no fee income). */
  readonly feeRetentionPct: number | null;
  /** Share of fee income converted, compounded or exit-swept (0-100, null when none). */
  readonly feeEfficiencyPct: number | null;
  readonly note: string;
}

const FEE_DISPOSITION_NOTE =
  "derived from position_events: idleFeeTokensUsd = periodic claimed fees not compounded or converted (includes failed/unresolved conversion legs); feeRetentionPct = fee income net of conversion shortfall; feeEfficiencyPct = share compounded, converted to SOL/quote or swept at exit";

const FeeDispositionMetadataSchema = Schema.Struct({
  kind: Schema.optional(Schema.String),
  destination: Schema.optional(Schema.String),
  outputUsd: Schema.optional(Schema.Number),
  bookedNetFeesUsd: Schema.optional(Schema.Number),
  conversionShortfallUsd: Schema.optional(Schema.Number),
  compoundedFeesUsd: Schema.optional(Schema.Number),
});

type FeeDispositionMetadata = typeof FeeDispositionMetadataSchema.Type;

function parseMetadata(raw: string | null): FeeDispositionMetadata | null {
  if (raw === null || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  try {
    return Schema.decodeUnknownSync(FeeDispositionMetadataSchema)(parsed);
  } catch {
    return null;
  }
}

function finiteNumber(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function nonNegative(value: number | null): number {
  return value !== null && value > 0 ? value : 0;
}

function clampPct(value: number): number {
  return Math.min(Math.max(value, 0), 100);
}

interface DispositionAccumulator {
  claimedFeesUsd: number;
  exitSweptFeesUsd: number;
  compoundedFeesUsd: number;
  convertedToSolUsd: number;
  convertedToQuoteUsd: number;
  convertedFeesBookedUsd: number;
  conversionShortfallUsd: number;
  conversionFailureEvents: number;
  conversionUnresolvedEvents: number;
}

function emptyAccumulator(): DispositionAccumulator {
  return {
    claimedFeesUsd: 0,
    exitSweptFeesUsd: 0,
    compoundedFeesUsd: 0,
    convertedToSolUsd: 0,
    convertedToQuoteUsd: 0,
    convertedFeesBookedUsd: 0,
    conversionShortfallUsd: 0,
    conversionFailureEvents: 0,
    conversionUnresolvedEvents: 0,
  };
}

function isRewardKind(kind: string | undefined): boolean {
  return kind === "exit_sweep_reward" || kind === "lm_reward" || kind === "paper_farm_accrual";
}

function addFeeAccumulation(
  acc: DispositionAccumulator,
  event: FeeDispositionEvent,
  meta: FeeDispositionMetadata,
): void {
  const outputUsd = nonNegative(finiteNumber(event.valueUsd) ?? finiteNumber(meta.outputUsd));
  const shortfall = nonNegative(finiteNumber(meta.conversionShortfallUsd));
  const booked = nonNegative(finiteNumber(meta.bookedNetFeesUsd) ?? outputUsd + shortfall);
  acc.convertedFeesBookedUsd += booked;
  acc.conversionShortfallUsd += shortfall;
  if (meta.destination === "accumulate-quote") acc.convertedToQuoteUsd += outputUsd;
  else acc.convertedToSolUsd += outputUsd;
}

function accumulateClaimEvent(
  acc: DispositionAccumulator,
  event: FeeDispositionEvent,
  meta: FeeDispositionMetadata | null,
): void {
  const kind = meta?.kind;
  if (kind === "exit_sweep") {
    acc.exitSweptFeesUsd += nonNegative(
      finiteNumber(event.feesUsd) ?? finiteNumber(event.valueUsd),
    );
    return;
  }
  if (isRewardKind(kind)) return;
  if (kind === "fee_accumulation" && meta !== null) {
    addFeeAccumulation(acc, event, meta);
    return;
  }
  if (kind === "fee_conversion_failure") {
    acc.conversionFailureEvents += 1;
    return;
  }
  if (kind === "fee_conversion_unresolved") {
    acc.conversionUnresolvedEvents += 1;
    return;
  }
  // Periodic live claim (no kind or periodic_claim) or paper accrual: gross fee.
  acc.claimedFeesUsd += nonNegative(finiteNumber(event.feesUsd) ?? finiteNumber(event.valueUsd));
}

export function summarizeFeeDisposition(
  events: ReadonlyArray<FeeDispositionEvent>,
): FeeDispositionSummary {
  const acc = emptyAccumulator();
  for (const event of events) {
    const meta = parseMetadata(event.metadata);
    if (event.event === "COMPOUND") {
      acc.compoundedFeesUsd += nonNegative(
        finiteNumber(event.valueUsd) ?? finiteNumber(meta?.compoundedFeesUsd),
      );
      continue;
    }
    if (event.event === "CLAIM") accumulateClaimEvent(acc, event, meta);
  }
  const idleFeeTokensUsd = Math.max(
    0,
    acc.claimedFeesUsd - acc.compoundedFeesUsd - acc.convertedFeesBookedUsd,
  );
  const totalFeeIncomeUsd = acc.claimedFeesUsd + acc.exitSweptFeesUsd;
  const productiveFeesUsd =
    acc.compoundedFeesUsd + acc.convertedToSolUsd + acc.convertedToQuoteUsd + acc.exitSweptFeesUsd;
  const feeRetentionPct =
    totalFeeIncomeUsd > 0
      ? clampPct(((totalFeeIncomeUsd - acc.conversionShortfallUsd) / totalFeeIncomeUsd) * 100)
      : null;
  const feeEfficiencyPct =
    totalFeeIncomeUsd > 0 ? clampPct((productiveFeesUsd / totalFeeIncomeUsd) * 100) : null;
  return {
    claimedFeesUsd: acc.claimedFeesUsd,
    exitSweptFeesUsd: acc.exitSweptFeesUsd,
    compoundedFeesUsd: acc.compoundedFeesUsd,
    convertedToSolUsd: acc.convertedToSolUsd,
    convertedToQuoteUsd: acc.convertedToQuoteUsd,
    convertedFeesBookedUsd: acc.convertedFeesBookedUsd,
    conversionShortfallUsd: acc.conversionShortfallUsd,
    idleFeeTokensUsd,
    conversionFailureEvents: acc.conversionFailureEvents,
    conversionUnresolvedEvents: acc.conversionUnresolvedEvents,
    feeRetentionPct,
    feeEfficiencyPct,
    note: FEE_DISPOSITION_NOTE,
  };
}
