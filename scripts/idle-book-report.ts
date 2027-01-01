#!/usr/bin/env bun
/**
 * Idle-book report: how much of a window was the book flat, and which ENTER
 * gates rejected candidates during each flat gap.
 *
 * Read-only: opens the SQLite ledger with `readonly: true` and never writes.
 * Diagnostic only — no config defaults, gates, or strategy paths change.
 *
 * Usage:
 *   bun run idle-book -- --db /path/to/prism.db --days 7
 *   bun scripts/idle-book-report.ts --db prism.db --days 7 --json
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  buildIdleBookReport,
  type DeploymentEnterRejection,
  type DeploymentPositionInterval,
  type IdleBookReport,
} from "../engine/deployment-cadence.js";

const DAY_MS = 86_400_000;

function defaultDbPath(): string {
  const dataDir = process.env.PRISM_DATA_DIR ?? join(homedir(), ".local", "share", "prism");
  return join(dataDir, "prism.db");
}

interface Args {
  readonly dbPath: string;
  readonly days: number;
  readonly nowMs: number | null;
  readonly json: boolean;
}

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}

function parsePositiveHours(value: string): number {
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0) throw new Error("--days requires a positive number");
  return days;
}

function parseNowMs(value: string): number {
  const iso = Date.parse(value);
  if (Number.isFinite(iso)) return iso;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) throw new Error("--now is not a valid timestamp");
  return numeric;
}

function parseArgs(argv: readonly string[]): Args {
  let dbPath = defaultDbPath();
  let days = 7;
  let nowMs: number | null = null;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--db") {
      dbPath = nextValue(argv, index, "--db");
      index += 1;
    } else if (arg === "--days") {
      days = parsePositiveHours(nextValue(argv, index, "--days"));
      index += 1;
    } else if (arg === "--now") {
      nowMs = parseNowMs(nextValue(argv, index, "--now"));
      index += 1;
    } else if (arg !== "--") {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dbPath, days, nowMs, json };
}

function readLedger(dbPath: string, days: number, nowArg: number | null): IdleBookReport {
  const db = new Database(dbPath, { readonly: true });
  try {
    const latest = db
      .query<{ ts: number | null }, []>("SELECT max(timestamp) AS ts FROM audit")
      .get();
    const latestPosition = db
      .query<{ ts: number | null }, []>("SELECT max(closed_at) AS ts FROM positions")
      .get();
    const windowEndMs = nowArg ?? latest?.ts ?? latestPosition?.ts ?? Date.now();
    const windowStartMs = windowEndMs - days * DAY_MS;

    interface PositionRow {
      readonly position_id: string;
      readonly pool_address: string | null;
      readonly timestamp: number;
      readonly closed_at: number | null;
      readonly realized_pnl_usd: number | null;
      readonly token_x_symbol: string | null;
    }
    interface RejectionRow {
      readonly timestamp: number;
      readonly pool_address: string | null;
      readonly reasoning: string | null;
    }

    const positionRows = db
      .query<PositionRow, [number, number]>(
        `SELECT position_id, pool_address, timestamp, closed_at, realized_pnl_usd, token_x_symbol
           FROM positions
          WHERE timestamp IS NOT NULL
            AND timestamp <= ?
            AND (closed_at IS NULL OR closed_at >= ?)
          ORDER BY timestamp`,
      )
      .all(windowEndMs, windowStartMs);

    const rejectionRows = db
      .query<RejectionRow, [number, number]>(
        `SELECT timestamp, pool_address, reasoning
           FROM audit
          WHERE action = 'ENTER'
            AND executed = 0
            AND timestamp >= ?
            AND timestamp < ?
            AND timestamp IS NOT NULL`,
      )
      .all(windowStartMs, windowEndMs);

    const positions: DeploymentPositionInterval[] = positionRows.map((row) => ({
      positionId: row.position_id,
      poolAddress: row.pool_address,
      openedAtMs: row.timestamp,
      closedAtMs: row.closed_at,
      realizedPnlUsd: row.realized_pnl_usd,
      symbol: row.token_x_symbol,
    }));
    const rejections: DeploymentEnterRejection[] = rejectionRows.map((row) => ({
      timestampMs: row.timestamp,
      poolAddress: row.pool_address,
      reasoning: row.reasoning ?? "",
    }));

    return buildIdleBookReport({ positions, rejections, windowStartMs, windowEndMs });
  } finally {
    db.close();
  }
}

const iso = (ms: number): string => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z";

function printReport(report: IdleBookReport): void {
  console.log(
    `window ${iso(report.windowStartMs)} -> ${iso(report.windowEndMs)} (${report.windowHours.toFixed(1)}h)`,
  );
  console.log(
    `flat ${report.flatHours.toFixed(2)}h (${report.flatSharePct.toFixed(1)}%) | ` +
      `1 open ${report.occupancyPct.one.toFixed(1)}% | 2+ open ${report.occupancyPct.twoPlus.toFixed(1)}%`,
  );
  console.log(
    `gaps ${report.gapCount}, median ${report.medianGapHours.toFixed(2)}h; ` +
      `cadence-dominated gaps ${report.cadenceDominatedGapCount} (${report.cadenceDominatedGapHours.toFixed(1)}h)`,
  );
  console.log(`ENTER rejections ${report.rejectionsTotal}`);
  const categories = Object.entries(report.rejectionsByCategory);
  if (categories.length > 0) {
    console.log(`  by category: ${categories.map(([key, value]) => `${key}=${value}`).join(", ")}`);
  }
  console.log("  top gates (all / while flat):");
  const gates = Object.entries(report.rejectionsByGate)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12);
  for (const [gate, count] of gates) {
    console.log(
      `    ${gate.padEnd(22)} ${String(count).padStart(6)} / ${String(report.flatRejectionsByGate[gate] ?? 0).padStart(6)}`,
    );
  }
  const topGaps = report.gaps.slice(0, 8);
  if (topGaps.length > 0) {
    console.log("  largest flat gaps:");
    for (const gap of topGaps) {
      console.log(
        `    ${iso(gap.startMs)} -> ${iso(gap.endMs)} ${gap.durationHours.toFixed(2)}h ` +
          `dominant=${gap.dominantGate ?? "none"} (${gap.dominantCategory ?? "none"}) ` +
          `rejections=${gap.rejections} cadenceOnlyPools=${gap.cadenceOnlyBlockedPools}`,
      );
    }
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (!existsSync(args.dbPath)) {
    console.error(`ledger not found: ${args.dbPath}`);
    process.exit(1);
  }
  const report = readLedger(args.dbPath, args.days, args.nowMs);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
