/**
 * Client for the Blood read-only `report-ledger` subcommand
 * (`native/blood/report_ledger.blood`): the ledger tables behind `prism report`.
 *
 * Blood opens the ledger database reader-only through `bsqlite` and emits the
 * report's ledger tables (closed/open positions, closed-position events,
 * metadata, settlement jobs, execution operations) plus snapshot reads bound
 * to the report's snapshot window and pool selection. Numeric cells travel as
 * `printf('%!.17g', ...)` text so IEEE-754 doubles round-trip exactly. Any
 * failure (missing binary, bsqlite error/timeout, malformed document,
 * pre-migration schema) returns null so the caller takes the TypeScript
 * fallback in `engine/report-analytics.ts` (logged at debug), which is also the
 * parity oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import type { DbRow } from "./db/context.js";
import { rowToPosition, rowToPositionEvent, type PositionRecord } from "./db/position-types.js";
import { rowToSnapshot } from "./db/snapshots.js";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";
import type { PositionEventRow } from "./contracts/db-positions.js";
import type { PoolSnapshot } from "./types.js";

const FAMILY = "report-ledger";
const logger = createLogger("blood-report-ledger-kernel");

const REPORT_KERNEL_CLOSED_POSITION_COLUMNS = [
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

const REPORT_KERNEL_POSITION_EVENT_COLUMNS = [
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

const REPORT_KERNEL_SNAPSHOT_COLUMNS = [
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

const REPORT_KERNEL_METADATA_COLUMNS = ["key", "value"] as const;

const REPORT_KERNEL_SETTLEMENT_JOB_COLUMNS = [
  "position_id",
  "status",
  "output_usd",
  "execution_cost_usd",
] as const;

const REPORT_KERNEL_EXECUTION_OPERATION_COLUMNS = ["operation_type", "status"] as const;

const SNAPSHOT_BOOLEAN_COLUMNS = new Set<string>(["has_farm", "reserves_known"]);

const tableDocSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.string().nullable())),
});

const reportLedgerDocSchema = z.object({
  closed_positions: tableDocSchema,
  open_positions: tableDocSchema,
  closed_events: tableDocSchema,
  metadata: tableDocSchema,
  settlement_jobs: tableDocSchema,
  execution_operations: tableDocSchema,
});

const reportSnapshotsDocSchema = z.object({
  snapshots: tableDocSchema,
  latest: tableDocSchema,
});

type TableDoc = z.infer<typeof tableDocSchema>;
type ReportLedgerDoc = z.infer<typeof reportLedgerDocSchema>;

interface ReportKernelSettlementJobRow {
  readonly positionId: string;
  readonly status: string;
  readonly outputUsd: number | null;
  readonly executionCostUsd: number | null;
}

interface ReportKernelExecutionOperationRow {
  readonly operationType: string;
  readonly status: string;
}

export interface ReportLedgerBaseKernelDoc {
  readonly closedPositions: ReadonlyArray<PositionRecord>;
  readonly openPositions: ReadonlyArray<PositionRecord>;
  readonly closedEvents: ReadonlyArray<PositionEventRow>;
  readonly metadata: ReadonlyMap<string, string>;
  readonly settlementJobs: ReadonlyArray<ReportKernelSettlementJobRow>;
  readonly executionOperations: ReadonlyArray<ReportKernelExecutionOperationRow>;
}

export interface ReportSnapshotsKernelDoc {
  readonly snapshots: ReadonlyArray<PoolSnapshot>;
  readonly latestByPool: ReadonlyMap<string, PoolSnapshot>;
}

export interface ReportLedgerKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

function resolveBinary(deps: ReportLedgerKernelDeps): string | null {
  if (deps.binary !== undefined) return deps.binary;
  const binary = bloodBinaryPath(deps.env ?? process.env);
  return binary !== null && binary.length > 0 ? binary : null;
}

type RawRow = Readonly<Record<string, string | null>>;

function columnsMatch(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((column, index) => column === right[index]);
}

function cellsToRow(cells: ReadonlyArray<string | null>, columns: ReadonlyArray<string>) {
  const row: Record<string, string | null> = {};
  for (let i = 0; i < columns.length; i += 1) {
    row[columns[i]!] = cells[i] ?? null;
  }
  return row;
}

function rowsOf(table: TableDoc, expectedColumns: ReadonlyArray<string>): Array<RawRow> | null {
  if (!columnsMatch(table.columns, expectedColumns)) return null;
  if (!table.rows.every((cells) => cells.length === expectedColumns.length)) return null;
  return table.rows.map((cells) => cellsToRow(cells, expectedColumns));
}

function positionRowObject(row: RawRow): DbRow {
  const dbRow: DbRow = { ...row };
  const launchRunner = row.launch_runner ?? null;
  dbRow["launch_runner"] = launchRunner === null ? null : Number(launchRunner);
  return dbRow;
}

function parseNumber(text: string | null, invalid: { ok: boolean }): number | null {
  if (text === null) return null;
  if (text.trim() === "") {
    invalid.ok = false;
    return null;
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    invalid.ok = false;
    return null;
  }
  return value;
}

function parseMetadata(rows: ReadonlyArray<RawRow>): Map<string, string> | null {
  const metadata = new Map<string, string>();
  for (const row of rows) {
    const key = row.key ?? null;
    const value = row.value ?? null;
    if (key === null || value === null) return null;
    metadata.set(key, value);
  }
  return metadata;
}

function parseSettlementJobs(rows: ReadonlyArray<RawRow>): ReportKernelSettlementJobRow[] | null {
  const jobs: ReportKernelSettlementJobRow[] = [];
  for (const row of rows) {
    const invalid = { ok: true };
    const job = {
      positionId: row.position_id ?? "",
      status: row.status ?? "",
      outputUsd: parseNumber(row.output_usd ?? null, invalid),
      executionCostUsd: parseNumber(row.execution_cost_usd ?? null, invalid),
    };
    if (!invalid.ok) return null;
    jobs.push(job);
  }
  return jobs;
}

function parseExecutionOperations(
  rows: ReadonlyArray<RawRow>,
): ReportKernelExecutionOperationRow[] {
  return rows.map((row) => ({
    operationType: row.operation_type ?? "",
    status: row.status ?? "",
  }));
}

interface ParsedPositionTables {
  readonly closedPositions: ReadonlyArray<PositionRecord>;
  readonly openPositions: ReadonlyArray<PositionRecord>;
  readonly closedEvents: ReadonlyArray<PositionEventRow>;
}

function mapPositionTable(
  table: TableDoc,
  columns: ReadonlyArray<string>,
): PositionRecord[] | null {
  const rows = rowsOf(table, columns);
  if (rows === null) return null;
  return rows.map((row) => rowToPosition(positionRowObject(row)));
}

function parsePositionTables(doc: ReportLedgerDoc): ParsedPositionTables | null {
  const closedPositions = mapPositionTable(
    doc.closed_positions,
    REPORT_KERNEL_CLOSED_POSITION_COLUMNS,
  );
  if (closedPositions === null) return null;
  const openPositions = mapPositionTable(doc.open_positions, REPORT_KERNEL_CLOSED_POSITION_COLUMNS);
  if (openPositions === null) return null;
  const eventRows = rowsOf(doc.closed_events, REPORT_KERNEL_POSITION_EVENT_COLUMNS);
  if (eventRows === null) return null;
  return {
    closedPositions,
    openPositions,
    closedEvents: eventRows.map((row) => rowToPositionEvent(row)),
  };
}

function parseBaseDoc(text: string): ReportLedgerBaseKernelDoc | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = reportLedgerDocSchema.safeParse(json);
  if (!parsed.success) return null;
  const doc = parsed.data;
  const tables = parsePositionTables(doc);
  if (tables === null) return null;
  const metadataRows = rowsOf(doc.metadata, REPORT_KERNEL_METADATA_COLUMNS);
  if (metadataRows === null) return null;
  const metadata = parseMetadata(metadataRows);
  if (metadata === null) return null;
  const jobRows = rowsOf(doc.settlement_jobs, REPORT_KERNEL_SETTLEMENT_JOB_COLUMNS);
  if (jobRows === null) return null;
  const settlementJobs = parseSettlementJobs(jobRows);
  if (settlementJobs === null) return null;
  const operationRows = rowsOf(doc.execution_operations, REPORT_KERNEL_EXECUTION_OPERATION_COLUMNS);
  if (operationRows === null) return null;
  return {
    ...tables,
    metadata,
    settlementJobs,
    executionOperations: parseExecutionOperations(operationRows),
  };
}

function parseSnapshotRows(table: TableDoc): PoolSnapshot[] | null {
  const rows = rowsOf(table, REPORT_KERNEL_SNAPSHOT_COLUMNS);
  if (rows === null) return null;
  return rows.map((row) => {
    const dbRow: DbRow = { ...row };
    for (const column of SNAPSHOT_BOOLEAN_COLUMNS) {
      const cell = row[column] ?? null;
      dbRow[column] = cell === null ? null : Number(cell);
    }
    return rowToSnapshot(dbRow, true);
  });
}

function parseSnapshotsDoc(text: string): ReportSnapshotsKernelDoc | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = reportSnapshotsDocSchema.safeParse(json);
  if (!parsed.success) return null;
  const snapshots = parseSnapshotRows(parsed.data.snapshots);
  if (snapshots === null) return null;
  const latest = parseSnapshotRows(parsed.data.latest);
  if (latest === null) return null;
  const latestByPool = new Map<string, PoolSnapshot>();
  for (const snapshot of latest) latestByPool.set(snapshot.poolAddress, snapshot);
  return { snapshots, latestByPool };
}

/**
 * Read the report's ledger base tables through the Blood kernel. Returns null
 * when the kernel is unavailable, fails, or emits a malformed document so the
 * caller can fall back to the TypeScript DB reads.
 */
export function readReportLedgerKernel(
  dbPath: string,
  wallet: string,
  agentInstanceId: string,
  deps: ReportLedgerKernelDeps = {},
): ReportLedgerBaseKernelDoc | null {
  const binary = resolveBinary(deps);
  if (binary === null) {
    logger.debug(`[${FAMILY}] Blood binary unavailable — using the TS report ledger read`);
    return null;
  }
  const text = bloodSqliteQueryText(binary, FAMILY, dbPath, deps.timeoutMs ?? 30_000, [
    wallet,
    agentInstanceId,
  ]);
  if (text === null) {
    logger.debug(`[${FAMILY}] Blood report ledger read failed — using the TS report ledger read`);
    return null;
  }
  const doc = parseBaseDoc(text);
  if (doc === null) {
    logger.debug(
      `[${FAMILY}] Blood report ledger document invalid — using the TS report ledger read`,
    );
    return null;
  }
  return doc;
}

/** Read snapshot window rows (and per-pool latest rows) through the Blood kernel. */
export function readReportSnapshotsKernel(
  dbPath: string,
  pools: ReadonlyArray<string>,
  startMs: number,
  endMs: number,
  deps: ReportLedgerKernelDeps = {},
): ReportSnapshotsKernelDoc | null {
  const binary = resolveBinary(deps);
  if (binary === null) {
    logger.debug(`[${FAMILY}] Blood binary unavailable — using the TS snapshot read`);
    return null;
  }
  const text = bloodSqliteQueryText(binary, FAMILY, dbPath, deps.timeoutMs ?? 30_000, [
    "snapshots",
    String(startMs),
    String(endMs),
    ...pools,
  ]);
  if (text === null) {
    logger.debug(`[${FAMILY}] Blood snapshot read failed — using the TS snapshot read`);
    return null;
  }
  const doc = parseSnapshotsDoc(text);
  if (doc === null) {
    logger.debug(`[${FAMILY}] Blood snapshot document invalid — using the TS snapshot read`);
    return null;
  }
  return doc;
}

/** Read the latest light snapshot per pool through the Blood kernel. */
export function readReportLatestSnapshotsKernel(
  dbPath: string,
  pools: ReadonlyArray<string>,
  deps: ReportLedgerKernelDeps = {},
): ReadonlyMap<string, PoolSnapshot> | null {
  if (pools.length === 0) return new Map();
  const binary = resolveBinary(deps);
  if (binary === null) {
    logger.debug(`[${FAMILY}] Blood binary unavailable — using the TS latest-snapshot read`);
    return null;
  }
  const text = bloodSqliteQueryText(binary, FAMILY, dbPath, deps.timeoutMs ?? 30_000, [
    "latest",
    ...pools,
  ]);
  if (text === null) {
    logger.debug(`[${FAMILY}] Blood latest-snapshot read failed — using the TS read`);
    return null;
  }
  const doc = parseSnapshotsDoc(text);
  if (doc === null) {
    logger.debug(`[${FAMILY}] Blood latest-snapshot document invalid — using the TS read`);
    return null;
  }
  return doc.latestByPool;
}
