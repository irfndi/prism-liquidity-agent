/**
 * Closed-ledger row classification: economic vs quarantined.
 *
 * Some closed rows are ledger history, not trades: synthetic
 * `tx_history_backfill` rows (stored with a zero deposit and NULL realized
 * because the sweep only decoded chain deltas) and empty reaps (the on-chain
 * position account proved empty — nothing was withdrawn, realized is unknown
 * or a manual-close 0). Counting either in closed-trade performance, the
 * LP-score cohort, lane/fee metrics, or attribution makes every downstream
 * number lie about a trade that never economically happened.
 *
 * Quarantined rows stay in the ledger and the audit trail untouched; every
 * consumer excludes them from economic cohorts and reports their count and
 * reason instead. A backfill row repaired from chain evidence (measured
 * deposit + overhead + realized, stamped `chainLedgerRepaired`) flips back
 * to economic — the repair, not the classification, decides.
 *
 * Pure module (like rule-attribution.ts): no I/O. Callers supply the fields
 * they already read from the position row and its EXIT/ENTER event metadata.
 */

export type QuarantineReason =
  | "tx_history_backfill"
  | "empty_reap"
  | "zero_fill_unverified"
  | "zero_deposit";

export interface LedgerClassificationInput {
  /** Stored cost basis; null/non-finite/non-positive = no measured basis. */
  readonly depositedUsd?: number | null | undefined;
  readonly realizedPnlUsd?: number | null | undefined;
  /** EXIT (or ENTER) event metadata `kind`, e.g. "tx_history_backfill". */
  readonly provenanceKind?: string | null | undefined;
  /** EXIT event metadata `emptyReap` (proven-empty on-chain account). */
  readonly emptyReap?: boolean | null | undefined;
  /** ENTER event metadata `fillVerified`; false = unverified fill read. */
  readonly entryFillVerified?: boolean | null | undefined;
  /** True when chain-ledger repair stamped measured realized/overhead. */
  readonly repaired?: boolean | null | undefined;
}

export interface LedgerClassification {
  readonly economic: boolean;
  /** Null for economic rows; the quarantine reason otherwise. */
  readonly quarantineReason: QuarantineReason | null;
}

const ECONOMIC: LedgerClassification = { economic: true, quarantineReason: null };

function quarantined(reason: QuarantineReason): LedgerClassification {
  return { economic: false, quarantineReason: reason };
}

function finitePositive(value: number | null | undefined): boolean {
  return value != null && Number.isFinite(value) && value > 0;
}

function finiteNumber(value: number | null | undefined): boolean {
  return value != null && Number.isFinite(value);
}

/**
 * Classify one closed ledger row.
 *
 * Order matters — most specific provenance first:
 * 1. `emptyReap` proves nothing was withdrawn; the row is non-economic even
 *    when a manual close booked a realized 0 or a deposit was stored.
 * 2. A synthetic `tx_history_backfill` row quarantines until chain repair
 *    stamps a measured deposit + realized figure (`repaired` with a positive
 *    finite deposit and finite realized) — then it is a real measured trade.
 * 3. An unverified-fill row with no positive deposit and no realized figure
 *    is a zero-fill artifact, never a trade.
 * 4. A row with no positive finite deposit and no realized figure has no
 *    economic basis to score (the stored zero-deposit shape).
 *
 * A priced row with an unknown deposit is NOT quarantined here: it stays
 * economic-but-incomplete for its consumer (LP-score "incomplete", audit
 * identity checks), which is the pre-existing honest treatment.
 */
function isRepairedEconomic(input: LedgerClassificationInput): boolean {
  return (
    input.repaired === true &&
    finitePositive(input.depositedUsd) &&
    finiteNumber(input.realizedPnlUsd)
  );
}

function isZeroFillArtifact(input: LedgerClassificationInput): boolean {
  return (
    input.entryFillVerified === false &&
    !finitePositive(input.depositedUsd) &&
    !finiteNumber(input.realizedPnlUsd)
  );
}

function hasNoEconomicBasis(input: LedgerClassificationInput): boolean {
  return !finitePositive(input.depositedUsd) && !finiteNumber(input.realizedPnlUsd);
}

export function classifyLedgerRow(input: LedgerClassificationInput): LedgerClassification {
  if (input.emptyReap === true) return quarantined("empty_reap");
  // A repaired backfill row (measured deposit + realized) is economic again.
  if (input.provenanceKind === "tx_history_backfill" && !isRepairedEconomic(input)) {
    return quarantined("tx_history_backfill");
  }
  if (isZeroFillArtifact(input)) return quarantined("zero_fill_unverified");
  if (hasNoEconomicBasis(input)) return quarantined("zero_deposit");
  return ECONOMIC;
}

export interface LedgerQuarantineSummary {
  readonly count: number;
  readonly byReason: Readonly<Record<QuarantineReason, number>>;
  readonly positionIds: readonly string[];
  /** One entry per quarantined row, so callers never have to re-derive reasons. */
  readonly entries: ReadonlyArray<{
    readonly positionId: string;
    readonly reason: QuarantineReason;
  }>;
}

export function emptyQuarantineByReason(): Record<QuarantineReason, number> {
  return { tx_history_backfill: 0, empty_reap: 0, zero_fill_unverified: 0, zero_deposit: 0 };
}

/** Tally quarantined rows (with reasons + ids) over a classified population. */
export function summarizeQuarantine(
  rows: ReadonlyArray<{
    readonly positionId: string;
    readonly classification: LedgerClassification;
  }>,
): LedgerQuarantineSummary {
  const byReason = emptyQuarantineByReason();
  const positionIds: string[] = [];
  const entries: Array<{ positionId: string; reason: QuarantineReason }> = [];
  for (const row of rows) {
    const reason = row.classification.quarantineReason;
    if (reason !== null) {
      byReason[reason] += 1;
      positionIds.push(row.positionId);
      entries.push({ positionId: row.positionId, reason });
    }
  }
  return { count: positionIds.length, byReason, positionIds, entries };
}
