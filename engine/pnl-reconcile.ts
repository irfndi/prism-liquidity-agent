import { createHash } from "node:crypto";
import { Schema } from "effect";
import type { Database } from "bun:sqlite";
import { SOL_MINT } from "./constants.js";
import {
  computeWalletTransactionDelta,
  type EnhancedTransaction,
  type WalletTransactionDelta,
} from "./helius-transactions.js";
import {
  classifyLedgerRow,
  summarizeQuarantine,
  type LedgerQuarantineSummary,
  type QuarantineReason,
} from "./ledger-classification.js";
import type { HistoricalPrice } from "./pyth-historical-price.js";
import { auditRows, type AuditRow, type AuditStatus, type PnlAudit } from "./pnl-audit.js";
import { hasMeasuredEntryOverhead } from "./pnl.js";

const SIGNATURES_JSON = Schema.fromJsonString(Schema.Array(Schema.String));
const DEFAULT_TOLERANCE_PCT = 0.02;
const DEFAULT_ABSOLUTE_TOLERANCE_USD = 0.01;

export interface ReconciliationChain {
  fetchTransactions(signatures: readonly string[]): Promise<readonly EnhancedTransaction[]>;
  getPriceUsd(mint: string, timestampMs: number): Promise<HistoricalPrice | null>;
}

export interface ReconcilePositionRow extends AuditRow {
  readonly entrySignatures: readonly string[];
  readonly exitSignatures: readonly string[];
  readonly activitySignatures: readonly string[];
  readonly enterEventCount: number;
  readonly exitEventCount: number;
  readonly activityEventCount: number;
  readonly activitySignedEventCount: number;
  readonly paper: boolean;
}

export interface TokenDeltaEvidence {
  readonly mint: string;
  readonly amountAtomic: string;
  readonly decimals: number;
  readonly valueUsd: number | null;
  readonly price: HistoricalPrice | null;
}

export interface TransactionEvidence {
  readonly signature: string;
  readonly timestampMs: number;
  readonly feeLamports: string;
  readonly nativeDeltaLamports: string;
  readonly nativeValueUsd: number | null;
  readonly nativePrice: HistoricalPrice | null;
  readonly tokenDeltas: readonly TokenDeltaEvidence[];
  readonly valueUsd: number | null;
  readonly complete: boolean;
  readonly reasons: readonly string[];
}

export type ReconciliationStatus =
  | "matched"
  | "drift"
  | "incomplete"
  | "not-applicable"
  | "quarantined";

export interface PositionReconciliation {
  readonly positionId: string;
  readonly positionPubKey: string | null;
  readonly paper: boolean;
  readonly closedAt: number | null;
  readonly dbRealizedUsd: number | null;
  readonly chainPnlUsd: number | null;
  readonly driftUsd: number | null;
  readonly status: ReconciliationStatus;
  readonly reasons: readonly string[];
  readonly entrySignatures: readonly string[];
  readonly exitSignatures: readonly string[];
  readonly activitySignatures: readonly string[];
  readonly transactions: readonly TransactionEvidence[];
  /** Quarantine reason when status is "quarantined" (additive). */
  readonly quarantineReason?: QuarantineReason | null;
}

export interface ReconciliationReport {
  readonly schemaVersion: 1;
  readonly kind: "prism.forensics.reconcile";
  readonly generatedAt: number;
  readonly window: { readonly fromMs: number; readonly toMs: number; readonly allHistory: boolean };
  readonly database: {
    readonly closedCount: number;
    readonly pricedCount: number;
    readonly auditCounts: Readonly<Record<AuditStatus, number>>;
    readonly reportedRealizedUsd: number;
    readonly adjustedRealizedUsd: number;
    readonly rentBackfill: readonly string[];
    /** Non-economic rows excluded from comparison (additive). */
    readonly quarantined: LedgerQuarantineSummary;
  };
  readonly chain: {
    readonly walletAddress: string;
    readonly transactionSource: "helius-enhanced";
    readonly priceSource: "pyth-historical";
    readonly transactionCount: number;
  };
  readonly positions: readonly PositionReconciliation[];
  readonly comparison: {
    readonly status: "matched" | "drift" | "incomplete";
    readonly dbRealizedUsd: number | null;
    readonly chainPnlUsd: number | null;
    readonly driftUsd: number | null;
    readonly driftPct: number | null;
    readonly tolerancePct: number;
    readonly absoluteToleranceUsd: number;
    readonly reasons: readonly string[];
  };
}

export type ReconciliationArtifact = ReconciliationReport & { readonly artifactSha256: string };

interface PositionDbRow {
  readonly position_id: string;
  readonly closed_at: number | null;
  readonly position_pubkey: string | null;
  readonly deposited_usd: number | null;
  readonly realized_pnl_usd: number | null;
  readonly entry_overhead_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly cumulative_rewards_claimed_usd: number | null;
  readonly withdrawn_usd: number | null;
  readonly gross_withdrawn_usd: number | null;
  readonly modeled_costs_usd: number | null;
  readonly sweep_fee_usd: number | null;
  readonly entry_tx_signature: string | null;
  readonly exit_tx_signature: string | null;
  readonly exit_tx_signatures_json: string | null;
  readonly activity_tx_signatures_json: string | null;
  readonly enter_event_count: number;
  readonly exit_event_count: number;
  readonly activity_event_count: number;
  readonly activity_signed_event_count: number;
  readonly exit_kind: string | null;
  readonly enter_kind: string | null;
  readonly empty_reap: number | null;
  readonly repaired_flag: number | null;
}

function cleanSignatures(signatures: readonly string[]): string[] {
  return [
    ...new Set(
      signatures.filter(
        (signature) =>
          signature.length > 0 &&
          signature !== "batch-confirmed" &&
          signature !== "empty-reap" &&
          !signature.startsWith("exit-sweep:"),
      ),
    ),
  ];
}

function readSignatureList(json: string | null): string[] {
  if (json === null) return [];
  try {
    return cleanSignatures(Schema.decodeUnknownSync(SIGNATURES_JSON)(json));
  } catch {
    return [];
  }
}

function toAuditRow(row: PositionDbRow): AuditRow {
  return {
    positionId: row.position_id,
    closedAt: row.closed_at,
    positionPubKey: row.position_pubkey,
    depositedUsd: row.deposited_usd,
    realizedPnlUsd: row.realized_pnl_usd,
    entryOverheadUsd: row.entry_overhead_usd,
    withdrawnUsd: row.withdrawn_usd,
    grossWithdrawnUsd: row.gross_withdrawn_usd,
    modeledCostsUsd: row.modeled_costs_usd,
    feesUsd: row.cumulative_fees_claimed_usd ?? 0,
    rewardsUsd: row.cumulative_rewards_claimed_usd ?? 0,
    sweepFeeUsd: row.sweep_fee_usd ?? 0,
    provenanceKind: row.exit_kind ?? row.enter_kind,
    emptyReap: row.empty_reap === null ? null : row.empty_reap === 1,
    repaired: row.repaired_flag === 1,
  };
}

function toReconcilePosition(row: PositionDbRow): ReconcilePositionRow {
  const fallbackExit = row.exit_tx_signature === null ? [] : [row.exit_tx_signature];
  return {
    ...toAuditRow(row),
    entrySignatures: cleanSignatures(
      row.entry_tx_signature === null ? [] : [row.entry_tx_signature],
    ),
    exitSignatures: cleanSignatures([
      ...readSignatureList(row.exit_tx_signatures_json),
      ...fallbackExit,
    ]),
    activitySignatures: readSignatureList(row.activity_tx_signatures_json),
    enterEventCount: row.enter_event_count,
    exitEventCount: row.exit_event_count,
    activityEventCount: row.activity_event_count,
    activitySignedEventCount: row.activity_signed_event_count,
    paper: row.position_pubkey === null || row.position_id.startsWith("paper-"),
  };
}

export function readReconciliationPositions(
  db: Database,
  options: { readonly windowMs: number; readonly cutoff: number; readonly now: number },
): ReconcilePositionRow[] {
  const where =
    options.windowMs > 0 ? "WHERE p.closed_at >= ? AND p.closed_at <= ?" : "WHERE p.closed_at <= ?";
  const args = options.windowMs > 0 ? [options.cutoff, options.now] : [options.now];
  // SAFETY: the SELECT projects the declared columns and the dynamic WHERE only
  // chooses between two fixed predicates with bound numeric arguments.
  const rows = db
    .query(
      `SELECT p.position_id, p.closed_at, p.position_pubkey, p.deposited_usd,
              p.realized_pnl_usd, p.entry_overhead_usd,
              p.cumulative_fees_claimed_usd, p.cumulative_rewards_claimed_usd,
              (SELECT e.value_usd FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS withdrawn_usd,
              (SELECT json_extract(e.metadata, '$.grossWithdrawnUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS gross_withdrawn_usd,
              (SELECT json_extract(e.metadata, '$.modeledCostsUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS modeled_costs_usd,
              (SELECT COALESCE(SUM(e.fees_usd), 0) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep') AS sweep_fee_usd,
              (SELECT json_extract(e.metadata, '$.txSignature') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'ENTER'
                 ORDER BY e.created_at, e.id LIMIT 1) AS entry_tx_signature,
              (SELECT json_extract(e.metadata, '$.txSignature') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS exit_tx_signature,
              (SELECT json_extract(e.metadata, '$.txSignatures') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS exit_tx_signatures_json,
               (SELECT COALESCE(json_group_array(tx_signature), '[]') FROM (
                  SELECT json_extract(e.metadata, '$.txSignature') AS tx_signature
                    FROM position_events e
                   WHERE e.position_id = p.position_id AND e.event IN ('CLAIM', 'COMPOUND')
                     AND COALESCE(json_extract(e.metadata, '$.kind'), '') NOT IN ('exit_sweep', 'exit_sweep_reward', 'fee_conversion_failure')
                  UNION ALL
                  SELECT json_extract(e.metadata, '$.feeTransferTxSignature')
                    FROM position_events e
                   WHERE e.position_id = p.position_id AND e.event IN ('CLAIM', 'COMPOUND')
                     AND COALESCE(json_extract(e.metadata, '$.kind'), '') NOT IN ('exit_sweep', 'exit_sweep_reward', 'fee_conversion_failure')
                  UNION ALL
                  SELECT j.value
                    FROM position_events e, json_each(e.metadata, '$.txSignatures') j
                   WHERE e.position_id = p.position_id AND e.event IN ('CLAIM', 'COMPOUND')
                     AND COALESCE(json_extract(e.metadata, '$.kind'), '') NOT IN ('exit_sweep', 'exit_sweep_reward', 'fee_conversion_failure')
                ) WHERE tx_signature IS NOT NULL) AS activity_tx_signatures_json,
              (SELECT json_extract(e.metadata, '$.kind') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS exit_kind,
               (SELECT json_extract(e.metadata, '$.kind') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'ENTER'
                 ORDER BY e.created_at, e.id LIMIT 1) AS enter_kind,
               (SELECT json_extract(e.metadata, '$.emptyReap') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS empty_reap,
               (SELECT json_extract(e.metadata, '$.chainLedgerRepaired') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS repaired_flag,
              (SELECT COUNT(*) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'ENTER') AS enter_event_count,
              (SELECT COUNT(*) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT') AS exit_event_count,
               (SELECT COUNT(*) FROM position_events e
                  WHERE e.position_id = p.position_id AND e.event IN ('CLAIM', 'COMPOUND')
                    AND COALESCE(json_extract(e.metadata, '$.kind'), '') NOT IN ('exit_sweep', 'exit_sweep_reward', 'fee_conversion_failure')) AS activity_event_count,
               (SELECT COUNT(*) FROM position_events e
                  WHERE e.position_id = p.position_id AND e.event IN ('CLAIM', 'COMPOUND')
                    AND COALESCE(json_extract(e.metadata, '$.kind'), '') NOT IN ('exit_sweep', 'exit_sweep_reward', 'fee_conversion_failure')
                    AND (
                      COALESCE(json_extract(e.metadata, '$.txSignature'), '') NOT IN ('', 'batch-confirmed', 'empty-reap')
                        AND json_extract(e.metadata, '$.txSignature') NOT LIKE 'exit-sweep:%'
                      OR COALESCE(json_extract(e.metadata, '$.feeTransferTxSignature'), '') NOT IN ('', 'batch-confirmed', 'empty-reap')
                        AND json_extract(e.metadata, '$.feeTransferTxSignature') NOT LIKE 'exit-sweep:%'
                      OR EXISTS (
                        SELECT 1 FROM json_each(e.metadata, '$.txSignatures') j
                         WHERE COALESCE(j.value, '') NOT IN ('', 'batch-confirmed', 'empty-reap')
                           AND j.value NOT LIKE 'exit-sweep:%'
                      )
                    )) AS activity_signed_event_count
         FROM positions p
         ${where}
         ORDER BY p.closed_at, p.position_id`,
    )
    .all(...args) as PositionDbRow[];
  return rows.map(toReconcilePosition);
}

function atomicToNumber(amountAtomic: bigint, decimals: number): number | null {
  const value = Number(amountAtomic) / 10 ** decimals;
  return Number.isFinite(value) ? value : null;
}

async function valueNativeDelta(
  delta: WalletTransactionDelta,
  chain: ReconciliationChain,
): Promise<{ valueUsd: number | null; price: HistoricalPrice | null; reason: string | null }> {
  if (delta.nativeDeltaLamports === 0n) return { valueUsd: 0, price: null, reason: null };
  const price = await chain.getPriceUsd(SOL_MINT, delta.timestampMs);
  const sol = atomicToNumber(delta.nativeDeltaLamports, 9);
  if (price === null)
    return { valueUsd: null, price: null, reason: "historical SOL price is missing" };
  if (sol === null) return { valueUsd: null, price, reason: "native SOL delta is not finite" };
  return { valueUsd: sol * price.priceUsd, price, reason: null };
}

async function valueTokenDelta(
  delta: WalletTransactionDelta["tokenDeltas"][number],
  timestampMs: number,
  chain: ReconciliationChain,
): Promise<TokenDeltaEvidence> {
  const price = await chain.getPriceUsd(delta.mint, timestampMs);
  const amount = atomicToNumber(delta.amountAtomic, delta.decimals);
  const valueUsd = price === null || amount === null ? null : amount * price.priceUsd;
  return {
    mint: delta.mint,
    amountAtomic: delta.amountAtomic.toString(),
    decimals: delta.decimals,
    valueUsd,
    price,
  };
}

async function toTransactionEvidence(
  delta: WalletTransactionDelta,
  chain: ReconciliationChain,
): Promise<TransactionEvidence> {
  const native = await valueNativeDelta(delta, chain);
  const tokenDeltas = await Promise.all(
    delta.tokenDeltas.map((token) => valueTokenDelta(token, delta.timestampMs, chain)),
  );
  const reasons = [...delta.reasons];
  if (native.reason !== null) reasons.push(native.reason);
  for (const token of tokenDeltas) {
    if (token.valueUsd === null) reasons.push(`historical price is missing for ${token.mint}`);
  }
  const complete = reasons.length === 0;
  const valueUsd = complete
    ? (native.valueUsd ?? 0) + tokenDeltas.reduce((sum, token) => sum + (token.valueUsd ?? 0), 0)
    : null;
  return {
    signature: delta.signature,
    timestampMs: delta.timestampMs,
    feeLamports: delta.feeLamports.toString(),
    nativeDeltaLamports: delta.nativeDeltaLamports.toString(),
    nativeValueUsd: native.valueUsd,
    nativePrice: native.price,
    tokenDeltas,
    valueUsd,
    complete,
    reasons,
  };
}

function positionSignatures(row: ReconcilePositionRow): string[] {
  return cleanSignatures([
    ...row.entrySignatures,
    ...row.exitSignatures,
    ...row.activitySignatures,
  ]);
}

function missingSignatureReasons(row: ReconcilePositionRow): string[] {
  const reasons: string[] = [];
  if (row.enterEventCount === 0) reasons.push("ENTER event is missing");
  if (row.enterEventCount > 1) reasons.push("multiple ENTER events make the entry ambiguous");
  if (row.exitEventCount === 0) reasons.push("EXIT event is missing");
  if (row.exitEventCount > 1) reasons.push("multiple EXIT events make the close ambiguous");
  if (row.entrySignatures.length === 0) reasons.push("ENTER transaction signature is missing");
  if (row.exitSignatures.length === 0) reasons.push("EXIT transaction signature is missing");
  if (row.activitySignedEventCount < row.activityEventCount) {
    reasons.push(
      `${row.activityEventCount - row.activitySignedEventCount} CLAIM/COMPOUND event(s) lack transaction signatures`,
    );
  }
  return reasons;
}

function rowClassification(row: ReconcilePositionRow): ReturnType<typeof classifyLedgerRow> {
  return classifyLedgerRow({
    depositedUsd: row.depositedUsd,
    realizedPnlUsd: row.realizedPnlUsd,
    provenanceKind: row.provenanceKind,
    emptyReap: row.emptyReap,
    entryFillVerified: row.entryFillVerified,
    repaired: row.repaired,
  });
}

function quarantinedPosition(
  row: ReconcilePositionRow,
  reason: QuarantineReason,
): PositionReconciliation {
  return {
    positionId: row.positionId,
    positionPubKey: row.positionPubKey,
    paper: row.paper,
    closedAt: row.closedAt,
    dbRealizedUsd: row.realizedPnlUsd,
    chainPnlUsd: null,
    driftUsd: null,
    status: "quarantined",
    reasons: [`quarantined (${reason}): non-economic ledger history excluded from comparison`],
    entrySignatures: row.entrySignatures,
    exitSignatures: row.exitSignatures,
    activitySignatures: row.activitySignatures,
    transactions: [],
    quarantineReason: reason,
  };
}

function notApplicable(row: ReconcilePositionRow): PositionReconciliation {
  return {
    positionId: row.positionId,
    positionPubKey: row.positionPubKey,
    paper: row.paper,
    closedAt: row.closedAt,
    dbRealizedUsd: row.realizedPnlUsd,
    chainPnlUsd: null,
    driftUsd: null,
    status: "not-applicable",
    reasons: ["paper position has no on-chain transaction evidence"],
    entrySignatures: row.entrySignatures,
    exitSignatures: row.exitSignatures,
    activitySignatures: row.activitySignatures,
    transactions: [],
  };
}

function incompletePosition(
  row: ReconcilePositionRow,
  reasons: readonly string[],
  transactions: readonly TransactionEvidence[] = [],
): PositionReconciliation {
  return {
    positionId: row.positionId,
    positionPubKey: row.positionPubKey,
    paper: row.paper,
    closedAt: row.closedAt,
    dbRealizedUsd: row.realizedPnlUsd,
    chainPnlUsd: null,
    driftUsd: null,
    status: "incomplete",
    reasons,
    entrySignatures: row.entrySignatures,
    exitSignatures: row.exitSignatures,
    activitySignatures: row.activitySignatures,
    transactions,
  };
}

export function withinTolerance(
  dbRealizedUsd: number,
  chainPnlUsd: number,
  tolerancePct = DEFAULT_TOLERANCE_PCT,
  absoluteToleranceUsd = DEFAULT_ABSOLUTE_TOLERANCE_USD,
): boolean {
  const driftUsd = Math.abs(dbRealizedUsd - chainPnlUsd);
  return driftUsd <= Math.max(absoluteToleranceUsd, Math.abs(chainPnlUsd) * tolerancePct);
}

async function reconcilePosition(
  row: ReconcilePositionRow,
  walletAddress: string,
  transactions: ReadonlyMap<string, EnhancedTransaction>,
  chain: ReconciliationChain,
): Promise<PositionReconciliation> {
  const missing = missingSignatureReasons(row);
  if (missing.length > 0) return incompletePosition(row, missing);
  if (row.realizedPnlUsd === null)
    return incompletePosition(row, ["database realized PnL is unknown"]);
  const evidence: TransactionEvidence[] = [];
  for (const signature of positionSignatures(row)) {
    const transaction = transactions.get(signature);
    if (transaction === undefined)
      return incompletePosition(row, [`transaction ${signature} is missing`]);
    evidence.push(
      await toTransactionEvidence(computeWalletTransactionDelta(transaction, walletAddress), chain),
    );
  }
  const failed = evidence.find((transaction) => !transaction.complete);
  if (failed !== undefined) {
    return incompletePosition(row, failed.reasons, evidence);
  }
  const chainPnlUsd = evidence.reduce((sum, transaction) => sum + (transaction.valueUsd ?? 0), 0);
  const driftUsd = row.realizedPnlUsd - chainPnlUsd;
  const matched = withinTolerance(row.realizedPnlUsd, chainPnlUsd);
  return {
    positionId: row.positionId,
    positionPubKey: row.positionPubKey,
    paper: false,
    closedAt: row.closedAt,
    dbRealizedUsd: row.realizedPnlUsd,
    chainPnlUsd,
    driftUsd,
    status: matched ? "matched" : "drift",
    reasons: matched ? [] : ["database and chain PnL differ beyond tolerance"],
    entrySignatures: row.entrySignatures,
    exitSignatures: row.exitSignatures,
    activitySignatures: row.activitySignatures,
    transactions: evidence,
  };
}

function aggregateComparison(
  positions: readonly PositionReconciliation[],
): ReconciliationReport["comparison"] {
  const dbRealizedUsd = positions.reduce((sum, position) => sum + (position.dbRealizedUsd ?? 0), 0);
  const chainPnlUsd = positions.reduce((sum, position) => sum + (position.chainPnlUsd ?? 0), 0);
  const driftUsd = dbRealizedUsd - chainPnlUsd;
  const aggregateMatched = withinTolerance(dbRealizedUsd, chainPnlUsd);
  const positionDrift = positions.some((position) => position.status === "drift");
  const reasons: string[] = [];
  if (positionDrift) reasons.push("one or more positions drift beyond tolerance");
  else if (!aggregateMatched)
    reasons.push("aggregate database and chain PnL differ beyond tolerance");
  return {
    status: positionDrift || !aggregateMatched ? "drift" : "matched",
    dbRealizedUsd,
    chainPnlUsd,
    driftUsd,
    driftPct: chainPnlUsd === 0 ? null : Math.abs(driftUsd) / Math.abs(chainPnlUsd),
    tolerancePct: DEFAULT_TOLERANCE_PCT,
    absoluteToleranceUsd: DEFAULT_ABSOLUTE_TOLERANCE_USD,
    reasons,
  };
}

function comparisonFor(
  rows: readonly ReconcilePositionRow[],
  positions: readonly PositionReconciliation[],
  audit: PnlAudit,
): ReconciliationReport["comparison"] {
  const applicable = positions.filter(
    (position) => !position.paper && position.status !== "quarantined",
  );
  const reasons: string[] = [];
  if (applicable.length === 0) reasons.push("no live closed positions have chain evidence");
  const incomplete = applicable.filter((position) => position.status === "incomplete");
  if (incomplete.length > 0) reasons.push(`${incomplete.length} live position(s) are incomplete`);
  const untrusted = rows.filter(
    (row) =>
      !row.paper &&
      rowClassification(row).economic &&
      (row.realizedPnlUsd === null || !hasMeasuredEntryOverhead(row.entryOverheadUsd)),
  );
  if (untrusted.length > 0)
    reasons.push(`${untrusted.length} live position(s) have untrusted DB PnL`);
  if (audit.counts.drift > 0)
    reasons.push(`${audit.counts.drift} position(s) fail the DB identity audit`);
  if (reasons.length > 0) {
    return {
      status: "incomplete",
      dbRealizedUsd: null,
      chainPnlUsd: null,
      driftUsd: null,
      driftPct: null,
      tolerancePct: DEFAULT_TOLERANCE_PCT,
      absoluteToleranceUsd: DEFAULT_ABSOLUTE_TOLERANCE_USD,
      reasons,
    };
  }
  return aggregateComparison(applicable);
}

export async function buildReconciliationReport(input: {
  readonly rows: readonly ReconcilePositionRow[];
  readonly walletAddress: string;
  readonly chain: ReconciliationChain;
  readonly generatedAt: number;
  readonly windowMs: number;
}): Promise<ReconciliationReport> {
  const audit = auditRows(input.rows);
  const liveRows = input.rows.filter((row) => !row.paper && rowClassification(row).economic);
  const signatures = [...new Set(liveRows.flatMap(positionSignatures))].sort();
  let transactions = new Map<string, EnhancedTransaction>();
  let fetchError: string | null = null;
  if (signatures.length > 0) {
    try {
      const fetched = await input.chain.fetchTransactions(signatures);
      transactions = new Map(fetched.map((transaction) => [transaction.signature, transaction]));
    } catch (error) {
      fetchError = error instanceof Error ? error.message : String(error);
    }
  }
  const positions = await Promise.all(
    input.rows.map(async (row) => {
      if (row.paper) return notApplicable(row);
      const classification = rowClassification(row);
      if (!classification.economic && classification.quarantineReason !== null) {
        return quarantinedPosition(row, classification.quarantineReason);
      }
      if (fetchError !== null) return incompletePosition(row, [fetchError]);
      return reconcilePosition(row, input.walletAddress, transactions, input.chain);
    }),
  );
  return {
    schemaVersion: 1,
    kind: "prism.forensics.reconcile",
    generatedAt: input.generatedAt,
    window: {
      fromMs: input.windowMs > 0 ? input.generatedAt - input.windowMs : 0,
      toMs: input.generatedAt,
      allHistory: input.windowMs === 0,
    },
    database: {
      closedCount: audit.closedCount,
      pricedCount: input.rows.filter((row) => row.realizedPnlUsd !== null).length,
      auditCounts: audit.counts,
      reportedRealizedUsd: audit.reportedUsd,
      adjustedRealizedUsd: audit.adjustedUsd,
      rentBackfill: audit.rentBackfill,
      quarantined: summarizeQuarantine(
        input.rows.map((row) => ({
          positionId: row.positionId,
          classification: rowClassification(row),
        })),
      ),
    },
    chain: {
      walletAddress: input.walletAddress,
      transactionSource: "helius-enhanced",
      priceSource: "pyth-historical",
      transactionCount: transactions.size,
    },
    positions,
    comparison: comparisonFor(input.rows, positions, audit),
  };
}

export function sealReconciliationArtifact(report: ReconciliationReport): ReconciliationArtifact {
  const artifactSha256 = createHash("sha256").update(JSON.stringify(report)).digest("hex");
  return { ...report, artifactSha256 };
}
