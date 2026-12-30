// TypeScript oracle for the Blood read-only `tax-export-ledger` subcommand
// (`native/blood/tax_export_ledger.blood`): the positions, events, fee-claim
// and settlement-job reads behind `prism export --tax`.
//
// Blood opens the database reader-only through `bsqlite`, introspects each
// ledger table with PRAGMA table_info and projects the same columns as this
// oracle through `bun:sqlite`. Absent columns are projected as NULL; numeric
// cells use `printf('%!.17g', ...)` so both documents compare byte-for-byte as
// canonical JSON.
import { Database } from "bun:sqlite";
import { z } from "zod";

const nullableText = z.string().nullable();

export const taxExportPositionsRowSchema = z.object({
  position_id: nullableText,
  pool_address: nullableText,
  position_pubkey: nullableText,
  token_x_symbol: nullableText,
  token_y_symbol: nullableText,
  deposited_usd: nullableText,
  timestamp: nullableText,
  closed_at: nullableText,
  paper_exited_at: nullableText,
  realized_pnl_usd: nullableText,
  realized_pnl_sol: nullableText,
  entry_sol_price_usd: nullableText,
  entry_overhead_usd: nullableText,
  cumulative_fees_claimed_usd: nullableText,
  cumulative_rewards_claimed_usd: nullableText,
});

export const taxExportEventsRowSchema = z.object({
  id: nullableText,
  pool_address: nullableText,
  position_pubkey: nullableText,
  position_id: nullableText,
  event: nullableText,
  value_usd: nullableText,
  fees_usd: nullableText,
  value_sol: nullableText,
  fees_sol: nullableText,
  sol_price_usd: nullableText,
  metadata: nullableText,
  created_at: nullableText,
});

export const taxExportFeeClaimsRowSchema = z.object({
  id: nullableText,
  pool_address: nullableText,
  position_pubkey: nullableText,
  net_fees_usd: nullableText,
  sol_price_usd: nullableText,
  tx_signature: nullableText,
  fee_transfer_tx_signature: nullableText,
  created_at: nullableText,
});

export const taxExportSettlementJobsRowSchema = z.object({
  id: nullableText,
  position_id: nullableText,
  pool_address: nullableText,
  status: nullableText,
  tx_signature: nullableText,
  output_usd: nullableText,
  execution_cost_usd: nullableText,
  finalized_at: nullableText,
  created_at: nullableText,
  updated_at: nullableText,
});

export const taxExportLedgerDocSchema = z.object({
  positions: z.array(taxExportPositionsRowSchema),
  events: z.array(taxExportEventsRowSchema),
  fee_claims: z.array(taxExportFeeClaimsRowSchema),
  settlement_jobs: z.array(taxExportSettlementJobsRowSchema),
});

export type TaxExportLedgerDoc = z.infer<typeof taxExportLedgerDocSchema>;

function tableColumns(db: Database, table: string): string[] {
  const rows = z
    .array(z.object({ name: z.string() }))
    .parse(db.query(`PRAGMA table_info(${table})`).all());
  const columns: string[] = [];
  for (const row of rows) {
    if (row.name.length > 0 && !columns.includes(row.name)) columns.push(row.name);
  }
  return columns;
}

function hasColumn(columns: readonly string[], name: string): boolean {
  return columns.includes(name);
}

function textColumn(alias: string, name: string, columns: readonly string[]): string {
  return hasColumn(columns, name) ? `CAST(${alias}.${name} AS TEXT) AS ${name}` : `NULL AS ${name}`;
}

function numColumn(alias: string, name: string, columns: readonly string[]): string {
  return hasColumn(columns, name)
    ? `CASE WHEN ${alias}.${name} IS NULL THEN NULL ELSE printf('%!.17g', ${alias}.${name}) END AS ${name}`
    : `NULL AS ${name}`;
}

function readRows(db: Database, sql: string): ReadonlyArray<ReadonlyArray<string | null>> {
  return z.array(z.array(z.string().nullable())).parse(db.query(sql).values());
}

function positionsRowsFromCells(
  cells: ReadonlyArray<ReadonlyArray<string | null>>,
): TaxExportLedgerDoc["positions"] {
  // oxlint-disable-next-line complexity -- positional row projection from the selected columns.
  return cells.map((row) => ({
    position_id: row[0] ?? null,
    pool_address: row[1] ?? null,
    position_pubkey: row[2] ?? null,
    token_x_symbol: row[3] ?? null,
    token_y_symbol: row[4] ?? null,
    deposited_usd: row[5] ?? null,
    timestamp: row[6] ?? null,
    closed_at: row[7] ?? null,
    paper_exited_at: row[8] ?? null,
    realized_pnl_usd: row[9] ?? null,
    realized_pnl_sol: row[10] ?? null,
    entry_sol_price_usd: row[11] ?? null,
    entry_overhead_usd: row[12] ?? null,
    cumulative_fees_claimed_usd: row[13] ?? null,
    cumulative_rewards_claimed_usd: row[14] ?? null,
  }));
}

function eventsRowsFromCells(
  cells: ReadonlyArray<ReadonlyArray<string | null>>,
): TaxExportLedgerDoc["events"] {
  // oxlint-disable-next-line complexity -- positional row projection from the selected columns.
  return cells.map((row) => ({
    id: row[0] ?? null,
    pool_address: row[1] ?? null,
    position_pubkey: row[2] ?? null,
    position_id: row[3] ?? null,
    event: row[4] ?? null,
    value_usd: row[5] ?? null,
    fees_usd: row[6] ?? null,
    value_sol: row[7] ?? null,
    fees_sol: row[8] ?? null,
    sol_price_usd: row[9] ?? null,
    metadata: row[10] ?? null,
    created_at: row[11] ?? null,
  }));
}

function feeClaimsRowsFromCells(
  cells: ReadonlyArray<ReadonlyArray<string | null>>,
): TaxExportLedgerDoc["fee_claims"] {
  // oxlint-disable-next-line complexity -- positional row projection from the selected columns.
  return cells.map((row) => ({
    id: row[0] ?? null,
    pool_address: row[1] ?? null,
    position_pubkey: row[2] ?? null,
    net_fees_usd: row[3] ?? null,
    sol_price_usd: row[4] ?? null,
    tx_signature: row[5] ?? null,
    fee_transfer_tx_signature: row[6] ?? null,
    created_at: row[7] ?? null,
  }));
}

function settlementJobsRowsFromCells(
  cells: ReadonlyArray<ReadonlyArray<string | null>>,
): TaxExportLedgerDoc["settlement_jobs"] {
  // oxlint-disable-next-line complexity -- positional row projection from the selected columns.
  return cells.map((row) => ({
    id: row[0] ?? null,
    position_id: row[1] ?? null,
    pool_address: row[2] ?? null,
    status: row[3] ?? null,
    tx_signature: row[4] ?? null,
    output_usd: row[5] ?? null,
    execution_cost_usd: row[6] ?? null,
    finalized_at: row[7] ?? null,
    created_at: row[8] ?? null,
    updated_at: row[9] ?? null,
  }));
}

// oxlint-disable-next-line complexity -- dynamic projection across four optional ledger tables.
export function readTaxExportLedgerDoc(dbPath: string): TaxExportLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const posCols = tableColumns(db, "positions");
    if (posCols.length === 0) throw new Error("ledger database has no positions table");
    const posFields = [
      hasColumn(posCols, "position_id")
        ? textColumn("p", "position_id", posCols)
        : "CAST(p.pool_address AS TEXT) AS position_id",
      hasColumn(posCols, "pool_address")
        ? textColumn("p", "pool_address", posCols)
        : "'' AS pool_address",
      textColumn("p", "position_pubkey", posCols),
      textColumn("p", "token_x_symbol", posCols),
      textColumn("p", "token_y_symbol", posCols),
      numColumn("p", "deposited_usd", posCols),
      numColumn("p", "timestamp", posCols),
      numColumn("p", "closed_at", posCols),
      numColumn("p", "paper_exited_at", posCols),
      numColumn("p", "realized_pnl_usd", posCols),
      numColumn("p", "realized_pnl_sol", posCols),
      numColumn("p", "entry_sol_price_usd", posCols),
      numColumn("p", "entry_overhead_usd", posCols),
      numColumn("p", "cumulative_fees_claimed_usd", posCols),
      numColumn("p", "cumulative_rewards_claimed_usd", posCols),
    ];
    const posOrder = hasColumn(posCols, "position_id")
      ? "ORDER BY p.timestamp ASC, p.position_id ASC"
      : "ORDER BY p.timestamp ASC, p.pool_address ASC";
    const positions = z
      .array(taxExportPositionsRowSchema)
      .parse(
        positionsRowsFromCells(
          readRows(db, `SELECT ${posFields.join(", ")} FROM positions p ${posOrder}`),
        ),
      );

    const eventCols = tableColumns(db, "position_events");
    let events: z.infer<typeof taxExportLedgerDocSchema>["events"] = [];
    if (eventCols.length > 0) {
      const fields = [
        textColumn("e", "id", eventCols),
        textColumn("e", "pool_address", eventCols),
        textColumn("e", "position_pubkey", eventCols),
        textColumn("e", "position_id", eventCols),
        textColumn("e", "event", eventCols),
        numColumn("e", "value_usd", eventCols),
        numColumn("e", "fees_usd", eventCols),
        numColumn("e", "value_sol", eventCols),
        numColumn("e", "fees_sol", eventCols),
        numColumn("e", "sol_price_usd", eventCols),
        textColumn("e", "metadata", eventCols),
        numColumn("e", "created_at", eventCols),
      ];
      const order = hasColumn(eventCols, "id")
        ? "ORDER BY e.created_at ASC, e.id ASC"
        : "ORDER BY e.created_at ASC, e.rowid ASC";
      events = z
        .array(taxExportEventsRowSchema)
        .parse(
          eventsRowsFromCells(
            readRows(db, `SELECT ${fields.join(", ")} FROM position_events e ${order}`),
          ),
        );
    }

    const claimCols = tableColumns(db, "fee_claims");
    let feeClaims: z.infer<typeof taxExportLedgerDocSchema>["fee_claims"] = [];
    if (claimCols.length > 0) {
      const fields = [
        textColumn("f", "id", claimCols),
        textColumn("f", "pool_address", claimCols),
        textColumn("f", "position_pubkey", claimCols),
        numColumn("f", "net_fees_usd", claimCols),
        numColumn("f", "sol_price_usd", claimCols),
        textColumn("f", "tx_signature", claimCols),
        textColumn("f", "fee_transfer_tx_signature", claimCols),
        numColumn("f", "created_at", claimCols),
      ];
      const order = hasColumn(claimCols, "id")
        ? "ORDER BY f.created_at ASC, f.id ASC"
        : "ORDER BY f.created_at ASC, f.rowid ASC";
      feeClaims = z
        .array(taxExportFeeClaimsRowSchema)
        .parse(
          feeClaimsRowsFromCells(
            readRows(db, `SELECT ${fields.join(", ")} FROM fee_claims f ${order}`),
          ),
        );
    }

    const jobCols = tableColumns(db, "settlement_jobs");
    let settlementJobs: z.infer<typeof taxExportLedgerDocSchema>["settlement_jobs"] = [];
    if (jobCols.length > 0) {
      const fields = [
        textColumn("j", "id", jobCols),
        textColumn("j", "position_id", jobCols),
        textColumn("j", "pool_address", jobCols),
        textColumn("j", "status", jobCols),
        textColumn("j", "tx_signature", jobCols),
        numColumn("j", "output_usd", jobCols),
        numColumn("j", "execution_cost_usd", jobCols),
        numColumn("j", "finalized_at", jobCols),
        numColumn("j", "created_at", jobCols),
        numColumn("j", "updated_at", jobCols),
      ];
      const order = hasColumn(jobCols, "id")
        ? "ORDER BY j.created_at ASC, j.id ASC"
        : "ORDER BY j.created_at ASC, j.rowid ASC";
      settlementJobs = z
        .array(taxExportSettlementJobsRowSchema)
        .parse(
          settlementJobsRowsFromCells(
            readRows(db, `SELECT ${fields.join(", ")} FROM settlement_jobs j ${order}`),
          ),
        );
    }

    return {
      positions,
      events,
      fee_claims: feeClaims,
      settlement_jobs: settlementJobs,
    };
  } finally {
    db.close();
  }
}

/** Canonical JSON text (schema key order, no whitespace) for byte comparison. */
export function canonicalTaxExportLedgerDocument(doc: TaxExportLedgerDoc): string {
  return JSON.stringify(doc);
}
