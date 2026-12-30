import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { Command } from "commander";
import * as Effect from "effect/Effect";
import { ConfigLive, ConfigService } from "../engine/config-service.js";
import {
  isPaperParityProfile,
  type PaperParityAssessment,
  type PaperParityConfigLike,
} from "../engine/execution-reality.js";
import {
  computeFidelityCalibration,
  type CalibrationObservation,
} from "../engine/fidelity-calibration.js";
import { getPrismDbPath } from "../engine/paths.js";
import { requireBloodFrame } from "../engine/blood-binary.js";
import {
  readAuditReplayLedgerRowsKernel,
  type AuditReplayLedgerKernelDeps,
  type AuditReplayLedgerPositionRow,
} from "../engine/blood-audit-replay-ledger-kernel.js";

interface AuditReplayArgs {
  readonly dbPath: string;
  readonly days: number;
  readonly json: boolean;
}

interface ClosedPositionRow {
  readonly position_id: string;
  readonly position_pubkey: string | null;
  readonly deposited_usd: number | null;
  readonly realized_pnl_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly closed_at_ms: number | null;
  readonly paper_exited_at: number | null;
  readonly exit_value_usd: number | null;
  readonly exit_metadata: string | null;
}

function parseDays(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 3650) {
    throw new Error(`Invalid --days value: ${value}. Must be a finite number between 1 and 3650.`);
  }
  return parsed;
}

function tableExists(db: Database, name: string): boolean {
  // SAFETY: sqlite_master rows always carry the selected `present` column.
  const row = db
    .query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { present?: number } | null;
  return row?.present === 1;
}

interface ObservationReadResult {
  readonly observations: CalibrationObservation[];
  readonly missing: boolean;
  readonly hadTable: boolean;
  readonly readError: string | null;
}

function observationFromRow(
  row: {
    readonly position_id: string;
    readonly position_pubkey: string | null;
    readonly deposited_usd: number | null;
    readonly realized_pnl_usd: number | null;
    readonly cumulative_fees_claimed_usd: number | null;
    readonly closed_at_ms: number | null;
    readonly paper_exited_at: number | null;
    readonly exit_value_usd: number | null;
    readonly exit_metadata: string | null;
  },
  closedAtMs: number,
): CalibrationObservation {
  const isLive = row.position_pubkey !== null && row.closed_at_ms !== null;
  return {
    positionId: row.position_id,
    kind: isLive ? "live" : "paper",
    realizedPnlUsd: row.realized_pnl_usd,
    feesClaimedUsd: row.cumulative_fees_claimed_usd ?? 0,
    depositedUsd: row.deposited_usd,
    exitValueUsd: row.exit_value_usd,
    exitMetadata: row.exit_metadata,
    closedAtMs,
  };
}

function observationsFromKernelRows(
  rows: ReadonlyArray<AuditReplayLedgerPositionRow>,
  cutoff: number,
): CalibrationObservation[] {
  const observations: CalibrationObservation[] = [];
  for (const row of rows) {
    const closedAtMs = row.closed_at_ms ?? row.paper_exited_at;
    if (closedAtMs === null || closedAtMs < cutoff) continue;
    observations.push(observationFromRow(row, closedAtMs));
  }
  return observations;
}

function readObservations(
  dbPath: string,
  days: number,
  nowMs: number,
  deps: AuditReplayLedgerKernelDeps = {},
): ObservationReadResult {
  const cutoff = nowMs - days * 24 * 60 * 60 * 1000;
  const kernelRows = readAuditReplayLedgerRowsKernel(dbPath, deps);
  if (kernelRows !== null) {
    return {
      observations: observationsFromKernelRows(kernelRows.positions, cutoff),
      missing: false,
      hadTable: true,
      readError: null,
    };
  }
  if (!existsSync(dbPath)) {
    return { observations: [], missing: true, hadTable: false, readError: null };
  }
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch (err) {
    return {
      observations: [],
      missing: false,
      hadTable: false,
      readError: err instanceof Error ? err.message : String(err),
    };
  }
  try {
    if (!tableExists(db, "positions")) {
      return { observations: [], missing: false, hadTable: false, readError: null };
    }
    // SAFETY: the SELECT projection matches ClosedPositionRow column names/types.
    const rows = db
      .query(
        `SELECT p.position_id, p.position_pubkey, p.deposited_usd, p.realized_pnl_usd,
                p.cumulative_fees_claimed_usd, p.closed_at AS closed_at_ms,
                p.paper_exited_at,
                (SELECT e.value_usd FROM position_events e
                   WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                   ORDER BY e.created_at LIMIT 1) AS exit_value_usd,
                (SELECT e.metadata FROM position_events e
                   WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                   ORDER BY e.created_at LIMIT 1) AS exit_metadata
           FROM positions p
          WHERE (p.closed_at IS NOT NULL OR p.paper_exited_at IS NOT NULL)
            AND COALESCE(p.closed_at, p.paper_exited_at) >= ?
          ORDER BY COALESCE(p.closed_at, p.paper_exited_at) DESC, p.rowid ASC`,
      )
      .all(cutoff) as ClosedPositionRow[];
    const observations: CalibrationObservation[] = rows.map((row) => {
      const closedAtMs = row.closed_at_ms ?? row.paper_exited_at;
      return observationFromRow(
        {
          position_id: row.position_id,
          position_pubkey: row.position_pubkey,
          deposited_usd: row.deposited_usd,
          realized_pnl_usd: row.realized_pnl_usd,
          cumulative_fees_claimed_usd: row.cumulative_fees_claimed_usd,
          closed_at_ms: row.closed_at_ms,
          paper_exited_at: row.paper_exited_at,
          exit_value_usd: row.exit_value_usd,
          exit_metadata: row.exit_metadata,
        },
        closedAtMs ?? 0,
      );
    });
    return { observations, missing: false, hadTable: true, readError: null };
  } catch (err) {
    return {
      observations: [],
      missing: false,
      hadTable: false,
      readError: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db.close();
  }
}

async function loadParityProfile(): Promise<PaperParityConfigLike> {
  try {
    const config = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return yield* ConfigService;
        }),
        ConfigLive,
      ),
    );
    return config;
  } catch {
    return { paperTrading: true };
  }
}

export interface AuditReplayOutput {
  readonly dbPath: string;
  readonly dbMissing: boolean;
  readonly days: number;
  readonly parity: PaperParityAssessment;
  readonly banner: string;
  readonly report: ReturnType<typeof computeFidelityCalibration>;
}

export async function buildAuditReplayOutput(input: {
  readonly dbPath: string;
  readonly days: number;
  readonly nowMs?: number;
  readonly kernelDeps?: AuditReplayLedgerKernelDeps;
}): Promise<AuditReplayOutput> {
  const nowMs = input.nowMs ?? Date.now();
  const parityConfig = await loadParityProfile();
  const parity = isPaperParityProfile(parityConfig);
  const read = readObservations(input.dbPath, input.days, nowMs, input.kernelDeps ?? {});
  const calibrated = computeFidelityCalibration(read.observations, {
    days: input.days,
    nowMs,
    parity,
  });
  const extraNotes = read.missing
    ? [`Database not found: ${input.dbPath} — zero cohort.`]
    : read.readError !== null
      ? [`Could not read ${input.dbPath} (${read.readError}) — zero cohort.`]
      : !read.hadTable
        ? [`No positions table in ${input.dbPath} — zero cohort (uninitialized/empty DB).`]
        : [];
  const report =
    extraNotes.length === 0
      ? calibrated
      : { ...calibrated, notes: [...calibrated.notes, ...extraNotes] };
  return {
    dbPath: input.dbPath,
    dbMissing: read.missing,
    days: input.days,
    parity,
    banner: parity.banner,
    report,
  };
}

/**
 * The human report: rendered in Blood (`native/blood/audit_replay_frame.blood`) from the
 * audit-replay document. Missing or failing Blood binaries fail with an actionable message.
 */
export function renderAuditReplayReport(
  output: AuditReplayOutput,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism audit-replay",
    "audit-replay",
    JSON.stringify(output),
    "Run `prism audit-replay --json` to emit the JSON document without the renderer.",
    env,
  );
}

export const auditReplayCommand = new Command("audit-replay")
  .description("Compare paper/backtest modeled PnL vs closed live positions (calibration bias)")
  .option("--days <number>", "Lookback window in days", "30")
  .option("-d, --db <path>", "SQLite database path")
  .option("-j, --json", "Emit the calibration report as JSON")
  .action(async (opts: { days?: string; db?: string; json?: boolean }) => {
    try {
      const args: AuditReplayArgs = {
        dbPath: opts.db ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath(),
        days: parseDays(opts.days ?? "30"),
        json: opts.json === true,
      };
      const output = await buildAuditReplayOutput({
        dbPath: args.dbPath,
        days: args.days,
      });
      if (args.json) {
        console.log(JSON.stringify(output, null, 2));
      } else {
        console.log(renderAuditReplayReport(output));
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });
