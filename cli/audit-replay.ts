import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { Command } from "commander";
import { Effect } from "effect";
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

function readObservations(dbPath: string, days: number, nowMs: number): ObservationReadResult {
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
    const cutoff = nowMs - days * 24 * 60 * 60 * 1000;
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
          ORDER BY COALESCE(p.closed_at, p.paper_exited_at) DESC`,
      )
      .all(cutoff) as ClosedPositionRow[];
    const observations: CalibrationObservation[] = rows.map((row) => {
      const isLive = row.position_pubkey !== null && row.closed_at_ms !== null;
      return {
        positionId: row.position_id,
        kind: isLive ? "live" : "paper",
        realizedPnlUsd: row.realized_pnl_usd,
        feesClaimedUsd: row.cumulative_fees_claimed_usd ?? 0,
        depositedUsd: row.deposited_usd,
        exitValueUsd: row.exit_value_usd,
        exitMetadata: row.exit_metadata,
        closedAtMs: row.closed_at_ms ?? row.paper_exited_at,
      };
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
}): Promise<AuditReplayOutput> {
  const nowMs = input.nowMs ?? Date.now();
  const parityConfig = await loadParityProfile();
  const parity = isPaperParityProfile(parityConfig);
  const read = readObservations(input.dbPath, input.days, nowMs);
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

function pct(value: number | null): string {
  return value == null ? "n/a" : `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function money(value: number): string {
  return `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(2)}`;
}

function ratio(value: number | null): string {
  return value == null ? "n/a" : value.toFixed(2);
}

export function formatAuditReplayHuman(output: AuditReplayOutput): string {
  const r = output.report;
  const lines: string[] = [
    "Paper & Backtest vs Live Fidelity Calibration",
    "=============================================",
    `Banner: ${output.banner}`,
    `Database: ${output.dbPath}${output.dbMissing ? " (missing)" : ""}`,
    `Window: last ${output.days}d (${r.live.count} live, ${r.paper.count} paper/replay)`,
    "",
    `Live cohort:   net ${money(r.live.netPnlUsd)}, fees ${money(r.live.feesUsd)}, win rate ${pct((r.live.winRate ?? 0) * 100)}, PF ${ratio(r.live.profitFactor)}`,
    `Paper cohort:  net ${money(r.paper.netPnlUsd)}, fees ${money(r.paper.feesUsd)}, win rate ${pct((r.paper.winRate ?? 0) * 100)}, PF ${ratio(r.paper.profitFactor)}`,
    "",
    `Fee overestimation: mean ${pct(r.feeOverestimationPct.mean)}, median ${pct(r.feeOverestimationPct.median)} (samples ${r.feeOverestimationPct.samples}, basis ${r.feeOverestimationPct.basis})`,
    `Exit shortfall bps: actual ${ratio(r.exitShortfallBps.actualMean)} vs modeled ${ratio(r.exitShortfallBps.modeledMean)} (gap ${ratio(r.exitShortfallBps.gapBps)} bps)`,
    `Win-rate gap (paper - live): ${pct(r.winRateGap == null ? null : r.winRateGap * 100)}`,
    `Profit-factor gap (paper - live): ${r.profitFactorGap == null ? "n/a" : r.profitFactorGap.toFixed(2)}`,
  ];
  if (r.notes.length > 0) {
    lines.push("", "Notes:");
    for (const note of r.notes) lines.push(`  - ${note}`);
  }
  return lines.join("\n");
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
        console.log(formatAuditReplayHuman(output));
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });
