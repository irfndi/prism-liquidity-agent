/**
 * The `prism export --tax` ledger reader: the Blood read-only `tax-export-ledger`
 * kernel is primary and the TypeScript `bun:sqlite` reads below are the
 * fallback and parity oracle.
 *
 * Kept separate from `tax-export.ts` so the pure report computation stays under
 * the file-size cap and the ledger read is one switchable boundary.
 */
import { Database } from "bun:sqlite";
import { z } from "zod";
import {
  readTaxExportLedgerKernel,
  type TaxExportEventDbRow,
  type TaxExportFeeClaimDbRow,
  type TaxExportLedgerKernelDeps,
  type TaxExportPositionDbRow,
  type TaxExportSettlementJobDbRow,
} from "./blood-tax-export-ledger-kernel.js";

// ─── Normalized DB rows ──────────────────────────────────────────────────────
export interface PositionRow {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly positionPubKey: string | null;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  readonly depositedUsd: number | null;
  readonly timestamp: number | null;
  readonly closedAt: number | null;
  readonly paperExitedAt: number | null;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  readonly entrySolPriceUsd: number | null;
  readonly entryOverheadUsd: number | null;
  readonly cumulativeFeesClaimedUsd: number | null;
  readonly cumulativeRewardsClaimedUsd: number | null;
}
export interface EventRow {
  readonly id: string;
  readonly poolAddress: string;
  readonly positionPubkey: string | null;
  readonly positionId: string | null;
  readonly event: string;
  readonly valueUsd: number | null;
  readonly feesUsd: number | null;
  readonly valueSol: number | null;
  readonly feesSol: number | null;
  readonly solPriceUsd: number | null;
  readonly metadata: string | null;
  readonly createdAt: number;
}
export interface FeeClaimRow {
  readonly id: string;
  readonly poolAddress: string;
  readonly positionPubkey: string | null;
  readonly netFeesUsd: number | null;
  readonly solPriceUsd: number | null;
  readonly txSignature: string | null;
  readonly feeTransferTxSignature: string | null;
  readonly createdAt: number;
}
export interface SettlementJobRow {
  readonly id: string;
  readonly positionId: string;
  readonly poolAddress: string;
  readonly status: string;
  readonly txSignature: string | null;
  readonly outputUsd: number | null;
  readonly executionCostUsd: number | null;
  readonly finalizedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number | null;
}
export interface LedgerRows {
  readonly positions: readonly PositionRow[];
  readonly events: readonly EventRow[];
  readonly feeClaims: readonly FeeClaimRow[];
  readonly settlementJobs: readonly SettlementJobRow[];
}

// ─── Read-only SQLite reader ─────────────────────────────────────────────────
const TableInfoRowSchema = z.object({ name: z.string() });
const NullableNumberSchema = z.number().finite().nullable();
const NullableStringSchema = z.string().nullable();
const PositionsDbRowSchema = z.object({
  position_id: NullableStringSchema,
  pool_address: NullableStringSchema,
  position_pubkey: NullableStringSchema,
  token_x_symbol: NullableStringSchema,
  token_y_symbol: NullableStringSchema,
  deposited_usd: NullableNumberSchema,
  timestamp: NullableNumberSchema,
  closed_at: NullableNumberSchema,
  paper_exited_at: NullableNumberSchema,
  realized_pnl_usd: NullableNumberSchema,
  realized_pnl_sol: NullableNumberSchema,
  entry_sol_price_usd: NullableNumberSchema,
  entry_overhead_usd: NullableNumberSchema,
  cumulative_fees_claimed_usd: NullableNumberSchema,
  cumulative_rewards_claimed_usd: NullableNumberSchema,
});
const EventsDbRowSchema = z.object({
  id: NullableStringSchema,
  pool_address: NullableStringSchema,
  position_pubkey: NullableStringSchema,
  position_id: NullableStringSchema,
  event: NullableStringSchema,
  value_usd: NullableNumberSchema,
  fees_usd: NullableNumberSchema,
  value_sol: NullableNumberSchema,
  fees_sol: NullableNumberSchema,
  sol_price_usd: NullableNumberSchema,
  metadata: NullableStringSchema,
  created_at: NullableNumberSchema,
});
const FeeClaimsDbRowSchema = z.object({
  id: NullableStringSchema,
  pool_address: NullableStringSchema,
  position_pubkey: NullableStringSchema,
  net_fees_usd: NullableNumberSchema,
  sol_price_usd: NullableNumberSchema,
  tx_signature: NullableStringSchema,
  fee_transfer_tx_signature: NullableStringSchema,
  created_at: NullableNumberSchema,
});
const SettlementJobsDbRowSchema = z.object({
  id: NullableStringSchema,
  position_id: NullableStringSchema,
  pool_address: NullableStringSchema,
  status: NullableStringSchema,
  tx_signature: NullableStringSchema,
  output_usd: NullableNumberSchema,
  execution_cost_usd: NullableNumberSchema,
  finalized_at: NullableNumberSchema,
  created_at: NullableNumberSchema,
  updated_at: NullableNumberSchema,
});
function tableColumns(db: Database, table: string): Set<string> {
  const rows = TableInfoRowSchema.array().parse(db.query(`PRAGMA table_info(${table})`).all());
  const columns = new Set<string>();
  for (const row of rows) {
    if (row.name.length > 0) columns.add(row.name);
  }
  return columns;
}
function selectColumn(columns: ReadonlySet<string>, alias: string, name: string): string {
  return columns.has(name) ? `${alias}.${name} AS ${name}` : `NULL AS ${name}`;
}
function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}
function textOrNull(value: string | null | undefined): string | null {
  return value != null && value.length > 0 ? value : null;
}
function readPositions(db: Database): PositionRow[] {
  const columns = tableColumns(db, "positions");
  if (columns.size === 0) throw new Error("ledger database has no positions table");
  const idExpr = columns.has("position_id")
    ? "p.position_id AS position_id"
    : "p.pool_address AS position_id";
  const poolExpr = columns.has("pool_address")
    ? "p.pool_address AS pool_address"
    : "'' AS pool_address";
  const fields = [
    idExpr,
    poolExpr,
    selectColumn(columns, "p", "position_pubkey"),
    selectColumn(columns, "p", "token_x_symbol"),
    selectColumn(columns, "p", "token_y_symbol"),
    selectColumn(columns, "p", "deposited_usd"),
    selectColumn(columns, "p", "timestamp"),
    selectColumn(columns, "p", "closed_at"),
    selectColumn(columns, "p", "paper_exited_at"),
    selectColumn(columns, "p", "realized_pnl_usd"),
    selectColumn(columns, "p", "realized_pnl_sol"),
    selectColumn(columns, "p", "entry_sol_price_usd"),
    selectColumn(columns, "p", "entry_overhead_usd"),
    selectColumn(columns, "p", "cumulative_fees_claimed_usd"),
    selectColumn(columns, "p", "cumulative_rewards_claimed_usd"),
  ];
  const orderBy = columns.has("position_id")
    ? "ORDER BY p.timestamp ASC, p.position_id ASC"
    : "ORDER BY p.timestamp ASC, p.pool_address ASC";
  const sql = `SELECT ${fields.join(", ")} FROM positions p ${orderBy}`;
  const rows = PositionsDbRowSchema.array().parse(db.query(sql).all());
  return mapPositionRows(rows);
}
function mapPositionRows(rows: readonly TaxExportPositionDbRow[]): PositionRow[] {
  return rows.map((row, index) => ({
    positionId: textOrNull(row.position_id) ?? `position-${index}`,
    poolAddress: textOrNull(row.pool_address) ?? "",
    positionPubKey: textOrNull(row.position_pubkey),
    tokenXSymbol: textOrNull(row.token_x_symbol) ?? "",
    tokenYSymbol: textOrNull(row.token_y_symbol) ?? "",
    depositedUsd: finiteOrNull(row.deposited_usd),
    timestamp: finiteOrNull(row.timestamp),
    closedAt: finiteOrNull(row.closed_at),
    paperExitedAt: finiteOrNull(row.paper_exited_at),
    realizedPnlUsd: finiteOrNull(row.realized_pnl_usd),
    realizedPnlSol: finiteOrNull(row.realized_pnl_sol),
    entrySolPriceUsd: finiteOrNull(row.entry_sol_price_usd),
    entryOverheadUsd: finiteOrNull(row.entry_overhead_usd),
    cumulativeFeesClaimedUsd: finiteOrNull(row.cumulative_fees_claimed_usd),
    cumulativeRewardsClaimedUsd: finiteOrNull(row.cumulative_rewards_claimed_usd),
  }));
}
function readEvents(db: Database): EventRow[] {
  const columns = tableColumns(db, "position_events");
  if (columns.size === 0) return [];
  const fields = [
    selectColumn(columns, "e", "id"),
    selectColumn(columns, "e", "pool_address"),
    selectColumn(columns, "e", "position_pubkey"),
    selectColumn(columns, "e", "position_id"),
    selectColumn(columns, "e", "event"),
    selectColumn(columns, "e", "value_usd"),
    selectColumn(columns, "e", "fees_usd"),
    selectColumn(columns, "e", "value_sol"),
    selectColumn(columns, "e", "fees_sol"),
    selectColumn(columns, "e", "sol_price_usd"),
    selectColumn(columns, "e", "metadata"),
    selectColumn(columns, "e", "created_at"),
  ];
  const orderBy = columns.has("id")
    ? "ORDER BY e.created_at ASC, e.id ASC"
    : "ORDER BY e.created_at ASC, e.rowid ASC";
  const sql = `SELECT ${fields.join(", ")} FROM position_events e ${orderBy}`;
  const rows = EventsDbRowSchema.array().parse(db.query(sql).all());
  return mapEventRows(rows);
}
function mapEventRows(rows: readonly TaxExportEventDbRow[]): EventRow[] {
  return rows.map((row, index) => ({
    id: textOrNull(row.id) ?? `event-${index}`,
    poolAddress: textOrNull(row.pool_address) ?? "",
    positionPubkey: textOrNull(row.position_pubkey),
    positionId: textOrNull(row.position_id),
    event: textOrNull(row.event) ?? "",
    valueUsd: finiteOrNull(row.value_usd),
    feesUsd: finiteOrNull(row.fees_usd),
    valueSol: finiteOrNull(row.value_sol),
    feesSol: finiteOrNull(row.fees_sol),
    solPriceUsd: finiteOrNull(row.sol_price_usd),
    metadata: textOrNull(row.metadata),
    createdAt: finiteOrNull(row.created_at) ?? 0,
  }));
}
function readFeeClaims(db: Database): FeeClaimRow[] {
  const columns = tableColumns(db, "fee_claims");
  if (columns.size === 0) return [];
  const fields = [
    selectColumn(columns, "f", "id"),
    selectColumn(columns, "f", "pool_address"),
    selectColumn(columns, "f", "position_pubkey"),
    selectColumn(columns, "f", "net_fees_usd"),
    selectColumn(columns, "f", "sol_price_usd"),
    selectColumn(columns, "f", "tx_signature"),
    selectColumn(columns, "f", "fee_transfer_tx_signature"),
    selectColumn(columns, "f", "created_at"),
  ];
  const orderBy = columns.has("id")
    ? "ORDER BY f.created_at ASC, f.id ASC"
    : "ORDER BY f.created_at ASC, f.rowid ASC";
  const sql = `SELECT ${fields.join(", ")} FROM fee_claims f ${orderBy}`;
  const rows = FeeClaimsDbRowSchema.array().parse(db.query(sql).all());
  return mapFeeClaimRows(rows);
}
function mapFeeClaimRows(rows: readonly TaxExportFeeClaimDbRow[]): FeeClaimRow[] {
  return rows.map((row, index) => ({
    id: textOrNull(row.id) ?? `fee-claim-${index}`,
    poolAddress: textOrNull(row.pool_address) ?? "",
    positionPubkey: textOrNull(row.position_pubkey),
    netFeesUsd: finiteOrNull(row.net_fees_usd),
    solPriceUsd: finiteOrNull(row.sol_price_usd),
    txSignature: textOrNull(row.tx_signature),
    feeTransferTxSignature: textOrNull(row.fee_transfer_tx_signature),
    createdAt: finiteOrNull(row.created_at) ?? 0,
  }));
}
function readSettlementJobs(db: Database): SettlementJobRow[] {
  const columns = tableColumns(db, "settlement_jobs");
  if (columns.size === 0) return [];
  const fields = [
    selectColumn(columns, "j", "id"),
    selectColumn(columns, "j", "position_id"),
    selectColumn(columns, "j", "pool_address"),
    selectColumn(columns, "j", "status"),
    selectColumn(columns, "j", "tx_signature"),
    selectColumn(columns, "j", "output_usd"),
    selectColumn(columns, "j", "execution_cost_usd"),
    selectColumn(columns, "j", "finalized_at"),
    selectColumn(columns, "j", "created_at"),
    selectColumn(columns, "j", "updated_at"),
  ];
  const orderBy = columns.has("id")
    ? "ORDER BY j.created_at ASC, j.id ASC"
    : "ORDER BY j.created_at ASC, j.rowid ASC";
  const sql = `SELECT ${fields.join(", ")} FROM settlement_jobs j ${orderBy}`;
  const rows = SettlementJobsDbRowSchema.array().parse(db.query(sql).all());
  return mapSettlementJobRows(rows);
}
function mapSettlementJobRows(rows: readonly TaxExportSettlementJobDbRow[]): SettlementJobRow[] {
  return rows.map((row, index) => ({
    id: textOrNull(row.id) ?? `settlement-${index}`,
    positionId: textOrNull(row.position_id) ?? "",
    poolAddress: textOrNull(row.pool_address) ?? "",
    status: textOrNull(row.status) ?? "",
    txSignature: textOrNull(row.tx_signature),
    outputUsd: finiteOrNull(row.output_usd),
    executionCostUsd: finiteOrNull(row.execution_cost_usd),
    finalizedAt: finiteOrNull(row.finalized_at),
    createdAt: finiteOrNull(row.created_at) ?? 0,
    updatedAt: finiteOrNull(row.updated_at),
  }));
}
export function readLedgerRowsFromDb(db: Database): LedgerRows {
  return {
    positions: readPositions(db),
    events: readEvents(db),
    feeClaims: readFeeClaims(db),
    settlementJobs: readSettlementJobs(db),
  };
}

/**
 * Load the export ledger rows: Blood `tax-export-ledger` primary, the
 * TypeScript `bun:sqlite` read on kernel outage or malformed document.
 */
export function loadTaxExportLedger(
  dbPath: string,
  deps: TaxExportLedgerKernelDeps = {},
): LedgerRows {
  const kernel = readTaxExportLedgerKernel(dbPath, deps);
  if (kernel !== null) {
    return {
      positions: mapPositionRows(kernel.positions),
      events: mapEventRows(kernel.events),
      feeClaims: mapFeeClaimRows(kernel.feeClaims),
      settlementJobs: mapSettlementJobRows(kernel.settlementJobs),
    };
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    return readLedgerRowsFromDb(db);
  } finally {
    db.close();
  }
}
