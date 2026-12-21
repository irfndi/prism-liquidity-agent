/**
 * Synthetic settlement recovery visibility (read-only).
 *
 * Failed ENTER preparations and stranded-wallet sweeps create settlement jobs
 * under `rollback:<entryOpId>` / `orphan:<uuid>` position ids. Those jobs sell
 * recovered tokens back to SOL, but have no position row, so their proceeds
 * and swap spread (outputUsd vs sale-time spot, persisted as
 * `execution_cost_usd`) never enter realized PnL. This read-only summary makes
 * that unbooked recovery and spread visible in `prism forensics` without
 * changing accounting.
 */

import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";

interface SyntheticSettlementBreakdown {
  readonly totalJobs: number;
  readonly confirmedJobs: number;
  readonly outputUsd: number;
  readonly spreadUsd: number;
}

interface RollbackOperationBreakdown {
  readonly total: number;
  readonly failed: number;
  readonly retryable: number;
}

export interface SyntheticSettlementSummary {
  readonly totalJobs: number;
  readonly confirmedJobs: number;
  readonly outputUsd: number;
  readonly spreadUsd: number;
  readonly rollback: SyntheticSettlementBreakdown;
  readonly orphan: SyntheticSettlementBreakdown;
  readonly rollbackOperations: RollbackOperationBreakdown;
}

interface SyntheticSettlementJobInput {
  readonly positionId: string;
  readonly status: string;
  readonly outputUsd: number | null;
  readonly executionCostUsd: number | null;
}

interface RollbackOperationInput {
  readonly status: string;
}

function emptyBreakdown(): SyntheticSettlementBreakdown {
  return { totalJobs: 0, confirmedJobs: 0, outputUsd: 0, spreadUsd: 0 };
}

function finiteNumber(value: number | null): number {
  return value !== null && Number.isFinite(value) ? value : 0;
}

function accumulateBreakdown(
  breakdown: SyntheticSettlementBreakdown,
  job: SyntheticSettlementJobInput,
): SyntheticSettlementBreakdown {
  const totalJobs = breakdown.totalJobs + 1;
  if (job.status !== "confirmed") {
    return { ...breakdown, totalJobs };
  }
  return {
    totalJobs,
    confirmedJobs: breakdown.confirmedJobs + 1,
    outputUsd: breakdown.outputUsd + finiteNumber(job.outputUsd),
    spreadUsd: breakdown.spreadUsd + finiteNumber(job.executionCostUsd),
  };
}

/** Pure aggregation over synthetic settlement jobs (rollback + orphan groups). */
export function summarizeSyntheticSettlements(
  jobs: ReadonlyArray<SyntheticSettlementJobInput>,
  operations: ReadonlyArray<RollbackOperationInput> = [],
): SyntheticSettlementSummary {
  let rollback = emptyBreakdown();
  let orphan = emptyBreakdown();
  for (const job of jobs) {
    if (job.positionId.startsWith("rollback:")) {
      rollback = accumulateBreakdown(rollback, job);
    } else if (job.positionId.startsWith("orphan:")) {
      orphan = accumulateBreakdown(orphan, job);
    }
  }
  let failed = 0;
  let retryable = 0;
  for (const operation of operations) {
    if (operation.status === "failed") failed += 1;
    else if (operation.status === "retryable") retryable += 1;
  }
  return {
    totalJobs: rollback.totalJobs + orphan.totalJobs,
    confirmedJobs: rollback.confirmedJobs + orphan.confirmedJobs,
    outputUsd: rollback.outputUsd + orphan.outputUsd,
    spreadUsd: rollback.spreadUsd + orphan.spreadUsd,
    rollback,
    orphan,
    rollbackOperations: {
      total: operations.length,
      failed,
      retryable,
    },
  };
}

function tableExists(db: Database, table: string): boolean {
  // SAFETY: sqlite_master rows carry the projected `present` INTEGER column; no row means absent.
  const row = db
    .query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { present?: number } | null;
  return row !== null && row.present === 1;
}

interface SettlementJobDbRow {
  readonly position_id: string;
  readonly status: string;
  readonly output_usd: number | null;
  readonly execution_cost_usd: number | null;
}

interface OperationDbRow {
  readonly status: string;
}

export interface SyntheticSettlementReadOptions {
  readonly all?: boolean | undefined;
  readonly windowDays?: number | undefined;
  readonly now?: number | undefined;
}

/** Read synthetic settlement recovery from a readonly database file. */
export function readSyntheticSettlementSummary(
  dbPath: string,
  options: SyntheticSettlementReadOptions = {},
): SyntheticSettlementSummary {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    return readSyntheticSettlementSummaryFromDb(db, options);
  } finally {
    db.close();
  }
}

/** Database-level variant for callers that already hold a readonly connection. */
function readSyntheticSettlementSummaryFromDb(
  db: Database,
  options: SyntheticSettlementReadOptions = {},
): SyntheticSettlementSummary {
  if (!tableExists(db, "settlement_jobs")) {
    return summarizeSyntheticSettlements([], []);
  }
  const now = options.now ?? Date.now();
  const windowMs =
    options.all === true
      ? 0
      : Math.max(1, Math.trunc(options.windowDays ?? 30)) * 24 * 60 * 60 * 1000;
  const cutoff = windowMs > 0 ? now - windowMs : 0;
  // SAFETY: the SELECT projects exactly SettlementJobDbRow's columns with SQLite REAL/TEXT affinities.
  const jobRows = db
    .query(
      `SELECT position_id, status, output_usd, execution_cost_usd
         FROM settlement_jobs
        WHERE (position_id LIKE 'rollback:%' OR position_id LIKE 'orphan:%')
          AND (? = 0 OR created_at >= ?)
        ORDER BY created_at, position_id`,
    )
    .all(cutoff, cutoff) as SettlementJobDbRow[];
  const jobs: SyntheticSettlementJobInput[] = jobRows.map((row) => ({
    positionId: row.position_id,
    status: row.status,
    outputUsd: row.output_usd,
    executionCostUsd: row.execution_cost_usd,
  }));
  // SAFETY: the SELECT projects the single TEXT `status` column on rows of the existing table.
  const operations = tableExists(db, "execution_operations")
    ? (db
        .query(
          `SELECT status FROM execution_operations
            WHERE operation_type = 'rollback' AND (? = 0 OR created_at >= ?)`,
        )
        .all(cutoff, cutoff) as OperationDbRow[])
    : [];
  return summarizeSyntheticSettlements(jobs, operations);
}
