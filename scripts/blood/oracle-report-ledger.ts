// TypeScript oracle for the Blood read-only `report-ledger` subcommand
// (`native/blood/report_ledger.blood`): the ledger read behind `prism report`.
//
// Blood opens the ledger database reader-only through `bsqlite` and emits the
// report's ledger tables as typed column/row documents. Every numeric cell is
// projected with `printf('%!.17g', ...)` (17 significant digits round-trips
// every IEEE-754 double through JS `Number`) and every text cell with
// `CAST(... AS TEXT)`, so the transport document compares byte-for-byte without
// depending on either side's float formatting. This oracle runs the exact same
// queries through `bun:sqlite` over the same database.
import { Database } from "bun:sqlite";
import { z } from "zod";

export const CLOSED_POSITION_COLUMNS = [
  "position_id",
  "pool_address",
  "position_pubkey",
  "deposited_usd",
  "current_value_usd",
  "token_x_symbol",
  "token_y_symbol",
  "active_bin_id",
  "lower_bin_id",
  "upper_bin_id",
  "timestamp",
  "out_of_range_since",
  "oor_cycle_count",
  "last_fee_claim_at",
  "trailing_stop_threshold",
  "highest_value_usd",
  "last_rebalance_at",
  "paper_exited_at",
  "entry_signal_timestamp",
  "entry_signal_snapshot_id",
  "entry_price_usd",
  "entry_amount_x_usd",
  "entry_amount_y_usd",
  "cumulative_fees_claimed_usd",
  "cumulative_rewards_claimed_usd",
  "closed_at",
  "realized_pnl_usd",
  "position_mode",
  "tp_ladder_json",
  "invalidation_stop_price",
  "launch_runner",
  "launch_runner_steps",
  "launch_runner_anchor_price",
  "valuation_anchor_price_usd",
  "valuation_anchor_bin_id",
  "valuation_anchor_value_usd",
  "entry_overhead_usd",
  "close_pending_verification_at",
  "entry_sol_price_usd",
  "realized_pnl_sol",
  "settlement_close_sol_proceeds_usd",
  "valuation_anchor_quote_price_usd",
  "settlement_direct_leg_proceeds_usd",
  "entry_distribution",
  "redistribution_anchor_bin_id",
  "venue",
  "position_kind",
  "nft_mint",
  "nft_token_account",
  "lp_mint",
  "lower_tick",
  "upper_tick",
  "tick_spacing",
  "liquidity_atomic",
  "locked_liquidity_atomic",
  "exit_blocked_reason",
  "token_x_mint",
  "token_y_mint",
  "settlement_direct_leg_atomics_json",
  "cumulative_fees_claimed_sol",
  "cumulative_rewards_claimed_sol",
  "entry_mcap_usd",
  "chain_id",
] as const;

export const POSITION_EVENT_COLUMNS = [
  "id",
  "pool_address",
  "position_pubkey",
  "event",
  "value_usd",
  "fees_usd",
  "price",
  "metadata",
  "created_at",
  "position_id",
  "value_sol",
  "fees_sol",
  "sol_price_usd",
] as const;

export const SNAPSHOT_COLUMNS = [
  "pool_address",
  "timestamp",
  "active_bin_id",
  "tvl_usd",
  "volume_24h_usd",
  "fees_24h_usd",
  "apr",
  "current_price",
  "bin_step",
  "token_x_symbol",
  "token_y_symbol",
  "stats_source",
  "stats_provider",
  "token_x_mint",
  "token_y_mint",
  "has_farm",
  "farm_apr_pct",
  "fee_tvl_ratio_30m",
  "fee_tvl_ratio_1h",
  "fee_tvl_ratio_2h",
  "fee_tvl_ratio_4h",
  "fee_tvl_ratio_12h",
  "fee_tvl_ratio_24h",
  "base_fee_pct",
  "bin_utilization",
  "reserves_known",
  "venue",
] as const;

export const METADATA_COLUMNS = ["key", "value"] as const;

export const SETTLEMENT_JOB_COLUMNS = [
  "position_id",
  "status",
  "output_usd",
  "execution_cost_usd",
] as const;

export const EXECUTION_OPERATION_COLUMNS = ["operation_type", "status"] as const;

const POSITION_TEXT_COLUMNS = new Set<string>([
  "position_id",
  "pool_address",
  "position_pubkey",
  "token_x_symbol",
  "token_y_symbol",
  "position_mode",
  "tp_ladder_json",
  "entry_distribution",
  "venue",
  "position_kind",
  "nft_mint",
  "nft_token_account",
  "lp_mint",
  "liquidity_atomic",
  "locked_liquidity_atomic",
  "exit_blocked_reason",
  "settlement_direct_leg_atomics_json",
  "token_x_mint",
  "token_y_mint",
  "chain_id",
]);

const POSITION_EVENT_TEXT_COLUMNS = new Set<string>([
  "id",
  "pool_address",
  "position_pubkey",
  "event",
  "metadata",
  "position_id",
]);

const SNAPSHOT_TEXT_COLUMNS = new Set<string>([
  "pool_address",
  "token_x_symbol",
  "token_y_symbol",
  "stats_source",
  "stats_provider",
  "token_x_mint",
  "token_y_mint",
  "venue",
]);

function project(columns: ReadonlyArray<string>, textColumns: ReadonlySet<string>): string {
  return columns
    .map((column) =>
      textColumns.has(column)
        ? `CAST(${column} AS TEXT) AS ${column}`
        : `CASE WHEN ${column} IS NULL THEN NULL ELSE printf('%!.17g', ${column}) END AS ${column}`,
    )
    .join(", ");
}

export const CLOSED_POSITIONS_SQL = `SELECT ${project(CLOSED_POSITION_COLUMNS, POSITION_TEXT_COLUMNS)} FROM positions WHERE closed_at IS NOT NULL OR paper_exited_at IS NOT NULL ORDER BY COALESCE(closed_at, paper_exited_at) DESC`;

export const OPEN_POSITIONS_SQL = `SELECT ${project(CLOSED_POSITION_COLUMNS, POSITION_TEXT_COLUMNS)} FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL AND close_pending_verification_at IS NULL`;

export const CLOSED_POSITION_EVENTS_SQL = `SELECT ${project(POSITION_EVENT_COLUMNS, POSITION_EVENT_TEXT_COLUMNS)} FROM position_events e WHERE e.position_id IN (SELECT position_id FROM positions WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL) AND position_id IS NOT NULL) ORDER BY e.created_at ASC, e.rowid ASC`;

export const METADATA_SQL = `SELECT ${project(METADATA_COLUMNS, new Set(METADATA_COLUMNS))} FROM metadata ORDER BY key ASC`;

export const SETTLEMENT_JOBS_SQL = `SELECT ${project(SETTLEMENT_JOB_COLUMNS, new Set(["position_id", "status"]))} FROM settlement_jobs WHERE wallet_address = ? AND agent_instance_id = ? ORDER BY created_at ASC, id ASC`;

export const EXECUTION_OPERATIONS_SQL = `SELECT ${project(EXECUTION_OPERATION_COLUMNS, new Set(EXECUTION_OPERATION_COLUMNS))} FROM execution_operations WHERE wallet_address = ? AND agent_instance_id = ? ORDER BY created_at ASC, id ASC`;

export const SNAPSHOT_PROJECTION_SQL = project(SNAPSHOT_COLUMNS, SNAPSHOT_TEXT_COLUMNS);

export const SNAPSHOT_WINDOW_PREFIX_SQL = `SELECT ${SNAPSHOT_PROJECTION_SQL} FROM pool_snapshots WHERE timestamp >= ? AND timestamp <= ? AND pool_address IN (`;

export const SNAPSHOT_WINDOW_SUFFIX_SQL = ") ORDER BY timestamp ASC";

export const SNAPSHOT_LATEST_SQL = `SELECT ${SNAPSHOT_PROJECTION_SQL} FROM pool_snapshots WHERE pool_address = ? ORDER BY timestamp DESC LIMIT 1`;

export function snapshotWindowSql(poolCount: number): string {
  const placeholders = Array.from({ length: poolCount }, () => "?").join(", ");
  return `${SNAPSHOT_WINDOW_PREFIX_SQL}${placeholders}${SNAPSHOT_WINDOW_SUFFIX_SQL}`;
}

const tableDocSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.string().nullable())),
});

export const reportLedgerDocSchema = z.object({
  closed_positions: tableDocSchema,
  open_positions: tableDocSchema,
  closed_events: tableDocSchema,
  metadata: tableDocSchema,
  settlement_jobs: tableDocSchema,
  execution_operations: tableDocSchema,
});

export const reportSnapshotsDocSchema = z.object({
  snapshots: tableDocSchema,
  latest: tableDocSchema,
});

export type ReportTableDoc = z.infer<typeof tableDocSchema>;
export type ReportLedgerDoc = z.infer<typeof reportLedgerDocSchema>;
export type ReportSnapshotsDoc = z.infer<typeof reportSnapshotsDocSchema>;

function tableWithColumns(
  columns: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string | null>>,
): ReportTableDoc {
  return {
    columns: [...columns],
    rows: rows.map((row) => [...row]),
  };
}

function emptyTable(columns: ReadonlyArray<string>): ReportTableDoc {
  return tableWithColumns(columns, []);
}

function allRows(db: Database, sql: string, params: ReadonlyArray<string | number> = []) {
  return z.array(z.array(z.string().nullable())).parse(db.query(sql).values(...params));
}

export function readReportLedgerDoc(
  dbPath: string,
  wallet: string,
  agentInstanceId: string,
): ReportLedgerDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const closed = allRows(db, CLOSED_POSITIONS_SQL);
    const open = allRows(db, OPEN_POSITIONS_SQL);
    const events = allRows(db, CLOSED_POSITION_EVENTS_SQL);
    const metadata = allRows(db, METADATA_SQL);
    const jobs =
      wallet.length > 0 ? allRows(db, SETTLEMENT_JOBS_SQL, [wallet, agentInstanceId]) : [];
    const operations =
      wallet.length > 0 ? allRows(db, EXECUTION_OPERATIONS_SQL, [wallet, agentInstanceId]) : [];
    return {
      closed_positions: tableWithColumns(CLOSED_POSITION_COLUMNS, closed),
      open_positions: tableWithColumns(CLOSED_POSITION_COLUMNS, open),
      closed_events: tableWithColumns(POSITION_EVENT_COLUMNS, events),
      metadata: tableWithColumns(METADATA_COLUMNS, metadata),
      settlement_jobs: tableWithColumns(SETTLEMENT_JOB_COLUMNS, jobs),
      execution_operations: tableWithColumns(EXECUTION_OPERATION_COLUMNS, operations),
    };
  } finally {
    db.close();
  }
}

export function readReportSnapshotsDoc(
  dbPath: string,
  pools: ReadonlyArray<string>,
  startMs: number,
  endMs: number,
): ReportSnapshotsDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    if (pools.length === 0) {
      return {
        snapshots: emptyTable(SNAPSHOT_COLUMNS),
        latest: emptyTable(SNAPSHOT_COLUMNS),
      };
    }
    const snapshots = allRows(db, snapshotWindowSql(pools.length), [startMs, endMs, ...pools]);
    const latestRows: Array<ReadonlyArray<string | null>> = [];
    for (const pool of pools) {
      const rows = allRows(db, SNAPSHOT_LATEST_SQL, [pool]);
      for (const row of rows) latestRows.push(row);
    }
    return {
      snapshots: tableWithColumns(SNAPSHOT_COLUMNS, snapshots),
      latest: tableWithColumns(SNAPSHOT_COLUMNS, latestRows),
    };
  } finally {
    db.close();
  }
}

export function readReportLatestSnapshotsDoc(
  dbPath: string,
  pools: ReadonlyArray<string>,
): ReportSnapshotsDoc {
  const db = new Database(dbPath, { readonly: true });
  try {
    const latestRows: Array<ReadonlyArray<string | null>> = [];
    for (const pool of pools) {
      const rows = allRows(db, SNAPSHOT_LATEST_SQL, [pool]);
      for (const row of rows) latestRows.push(row);
    }
    return {
      snapshots: emptyTable(SNAPSHOT_COLUMNS),
      latest: tableWithColumns(SNAPSHOT_COLUMNS, latestRows),
    };
  } finally {
    db.close();
  }
}

function canonicalTable(doc: ReportTableDoc): ReportTableDoc {
  return {
    columns: [...doc.columns],
    rows: doc.rows.map((row) => [...row]),
  };
}

/** Canonical JSON text for byte comparison of a report-ledger document. */
export function canonicalReportLedgerDocument(doc: ReportLedgerDoc): string {
  return JSON.stringify({
    closed_positions: canonicalTable(doc.closed_positions),
    open_positions: canonicalTable(doc.open_positions),
    closed_events: canonicalTable(doc.closed_events),
    metadata: canonicalTable(doc.metadata),
    settlement_jobs: canonicalTable(doc.settlement_jobs),
    execution_operations: canonicalTable(doc.execution_operations),
  });
}

/** Canonical JSON text for byte comparison of a report-snapshots document. */
export function canonicalReportSnapshotsDocument(doc: ReportSnapshotsDoc): string {
  return JSON.stringify({
    snapshots: canonicalTable(doc.snapshots),
    latest: canonicalTable(doc.latest),
  });
}
