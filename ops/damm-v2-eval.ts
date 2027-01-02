#!/usr/bin/env bun
/**
 * Read-only evaluator for recorded Meteora DAMM v2 (`cp-amm`) paper cohorts.
 *
 * Reads either an `ops/damm-recorder.ts` SQLite capture (opened strictly
 * `readonly: true`) or a JSON snapshot file, runs the pure deterministic
 * simulator (`engine/venues/damm-v2-paper.ts`) and prints a text or `--json`
 * cohort + promotion-readiness report. Zero writes, zero wallet, zero network,
 * zero secrets.
 *
 * Recorder DB inputs fail closed on fee inputs unless the capture actually
 * recorded them:
 * - `bars.fees_usd`: the recorder's measured trailing-hour fee USD, attributed
 *   to the just-closed bar only when observed within its post-close alignment
 *   window (a near-close reading, not the bar's exact own fee), or
 * - `pools.fee_rate_ppm` (recorded STEADY-STATE/floor base fee rate in ppm,
 *   finite in `[0, 1_000_000]`, applied to recorded bar volume). The recorder
 *   never writes a transient launch sniper-tax rate here; the live-rate
 *   diagnostic lives in `fee_rate_current_ppm` and is not used for fees.
 * Without either, every candidate snapshot is rejected `fees-unknown` rather
 * than fabricating fees from heuristic turnover.
 *
 * Look-ahead caveat: `pools.dex_liquidity_usd` is a single static (latest)
 * DexScreener liquidity observation, applied as `tvlUsd` to every historical
 * bar of the pool. TVL admission and fee-APR math on recorder captures are
 * therefore look-ahead biased. `volume24hUsd` is the trailing 24h sum of the
 * recorded bar volumes (never the static Gecko 24h volume), and `fees24hUsd`
 * is the trailing 24h sum of measured per-bar fees (or `fee_rate_ppm *
 * volume_usd` when the capture has a valid fee rate and no per-bar fees).
 *
 * Usage:
 *   bun ops/damm-v2-eval.ts --db <recorder.db> [--json]
 *   bun ops/damm-v2-eval.ts --snapshots <snapshots.json> [--json]
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { Schema } from "effect";
import {
  evaluateDammV2PaperCohort,
  renderDammV2CohortReport,
  type DammV2PoolSeries,
  type DammV2PoolSnapshot,
} from "../engine/venues/damm-v2-paper.js";

const HOUR_SEC = 3_600;
const ROLLING_WINDOW_SEC = 24 * HOUR_SEC;
const RECORDER_LOOKAHEAD_WARNING =
  "recorder DB tvlUsd applies the static latest pools.dex_liquidity_usd to every historical bar (look-ahead bias); volume24hUsd is the trailing 24h sum of recorded bar volume.";

const SnapshotSchema = Schema.Struct({
  tsSec: Schema.Number,
  priceUsd: Schema.optional(Schema.NullOr(Schema.Number)),
  tvlUsd: Schema.optional(Schema.NullOr(Schema.Number)),
  volume24hUsd: Schema.optional(Schema.NullOr(Schema.Number)),
  fees24hUsd: Schema.optional(Schema.NullOr(Schema.Number)),
  poolCreatedAtMs: Schema.optional(Schema.NullOr(Schema.Number)),
});

const PoolSeriesSchema = Schema.Struct({
  poolAddress: Schema.String,
  snapshots: Schema.Array(SnapshotSchema),
});

const SnapshotFileArraySchema = Schema.Array(PoolSeriesSchema);
const SnapshotFileObjectSchema = Schema.Struct({ pools: Schema.Array(PoolSeriesSchema) });

interface CliArgs {
  readonly dbPath: string | null;
  readonly snapshotsPath: string | null;
  readonly jsonOutput: boolean;
}

interface PoolRow {
  readonly address: string;
  readonly created_at_ms: number | null;
  readonly dex_liquidity_usd: number | null;
  readonly fee_rate_ppm: number | null;
}

interface BarRow {
  readonly ts_sec: number;
  readonly close: number;
  readonly volume_usd: number;
  readonly fees_usd: number | null;
}

interface ColumnRow {
  readonly name: string;
}

class UsageError extends Error {}

function takeValue(argv: ReadonlyArray<string>, index: number, flag: string): string {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) throw new UsageError(`${flag} requires a value`);
  return next;
}

function parseArgs(argv: ReadonlyArray<string>): CliArgs {
  let dbPath: string | null = null;
  let snapshotsPath: string | null = null;
  let jsonOutput = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      jsonOutput = true;
      continue;
    }
    if (arg === "--db") {
      dbPath = takeValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--snapshots") {
      snapshotsPath = takeValue(argv, index, arg);
      index += 1;
      continue;
    }
    throw new UsageError(`Unknown argument: ${arg}`);
  }
  if ((dbPath === null) === (snapshotsPath === null)) {
    throw new UsageError("provide exactly one of --db <path> or --snapshots <path>");
  }
  return { dbPath, snapshotsPath, jsonOutput };
}

function tableColumns(db: Database, table: "pools" | "bars"): ReadonlySet<string> {
  const rows = db.query<ColumnRow, []>(`PRAGMA table_info(${table})`).all();
  return new Set(rows.map((row) => row.name));
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

function rollingSumAt(
  rows: ReadonlyArray<{ readonly tsSec: number; readonly amount: number }>,
  uptoIndex: number,
): number | null {
  const cutoff = rows[uptoIndex]?.tsSec;
  if (cutoff === undefined || !Number.isFinite(cutoff)) return null;
  const lowerBound = cutoff - ROLLING_WINDOW_SEC + 1;
  let sum = 0;
  for (let index = uptoIndex; index >= 0; index -= 1) {
    const row = rows[index];
    if (row === undefined || row.tsSec < lowerBound) break;
    if (!Number.isFinite(row.tsSec) || !Number.isFinite(row.amount) || row.amount < 0) {
      return null;
    }
    sum += row.amount;
  }
  return sum;
}

interface RawBar {
  readonly tsSec: number;
  readonly close: number;
  readonly volumeUsd: number;
  readonly feesUsd: number | null;
}

function readPoolSeries(db: Database, poolRow: PoolRow, hasBarFees: boolean): DammV2PoolSeries {
  const feeSelect = hasBarFees ? "fees_usd" : "NULL AS fees_usd";
  const rows = db
    .query<BarRow, [string]>(
      `SELECT ts_sec, close, volume_usd, ${feeSelect}
       FROM bars WHERE pool = ? ORDER BY ts_sec ASC`,
    )
    .all(poolRow.address);
  const bars: RawBar[] = rows.map((row) => ({
    tsSec: row.ts_sec,
    close: row.close,
    volumeUsd: row.volume_usd,
    feesUsd: finiteOrNull(row.fees_usd),
  }));
  const feeRatePpm = finiteOrNull(poolRow.fee_rate_ppm);
  const validFeeRatePpm =
    feeRatePpm !== null && feeRatePpm >= 0 && feeRatePpm <= 1_000_000 ? feeRatePpm : null;
  const volumePoints = bars.map((bar) => ({ tsSec: bar.tsSec, amount: bar.volumeUsd }));
  const feePoints = bars.map((bar) => ({
    tsSec: bar.tsSec,
    amount:
      bar.feesUsd !== null
        ? bar.feesUsd
        : validFeeRatePpm !== null
          ? bar.volumeUsd * (validFeeRatePpm / 1_000_000)
          : Number.NaN,
  }));
  const snapshots: DammV2PoolSnapshot[] = bars.map((bar, index) => {
    const rollingVolume = rollingSumAt(volumePoints, index);
    const rollingFees = rollingSumAt(feePoints, index);
    return {
      tsSec: bar.tsSec,
      priceUsd: finiteOrNull(bar.close),
      // Static latest DexScreener liquidity applied across every historical
      // bar: look-ahead biased by design for this read-only capture evaluator.
      tvlUsd: finiteOrNull(poolRow.dex_liquidity_usd),
      volume24hUsd: rollingVolume,
      fees24hUsd: rollingFees,
      poolCreatedAtMs: finiteOrNull(poolRow.created_at_ms),
    };
  });
  return { poolAddress: poolRow.address, snapshots };
}

function loadFromDatabase(dbPath: string): DammV2PoolSeries[] {
  if (!existsSync(dbPath)) throw new UsageError(`database not found: ${dbPath}`);
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const poolColumns = tableColumns(db, "pools");
    const barColumns = tableColumns(db, "bars");
    const requiredPoolColumns = ["address", "created_at_ms", "dex_liquidity_usd"] as const;
    const requiredBarColumns = ["pool", "ts_sec", "close", "volume_usd"] as const;
    const missingColumns = [
      ...requiredPoolColumns
        .filter((column) => !poolColumns.has(column))
        .map((column) => `pools.${column}`),
      ...requiredBarColumns
        .filter((column) => !barColumns.has(column))
        .map((column) => `bars.${column}`),
    ];
    if (missingColumns.length > 0) {
      throw new UsageError(
        `database is not a damm-recorder capture (missing columns: ${missingColumns.join(", ")})`,
      );
    }
    const feeRateSelect = poolColumns.has("fee_rate_ppm") ? "fee_rate_ppm" : "NULL AS fee_rate_ppm";
    const poolRows = db
      .query<PoolRow, []>(
        `SELECT address, created_at_ms, dex_liquidity_usd, ${feeRateSelect}
         FROM pools ORDER BY address ASC`,
      )
      .all();
    const hasBarFees = barColumns.has("fees_usd");
    return poolRows.map((poolRow) => readPoolSeries(db, poolRow, hasBarFees));
  } finally {
    db.close();
  }
}

function decodeSnapshotFile<T>(raw: T): ReadonlyArray<Schema.Schema.Type<typeof PoolSeriesSchema>> {
  try {
    if (Array.isArray(raw)) {
      return Schema.decodeUnknownSync(SnapshotFileArraySchema)(raw);
    }
    return Schema.decodeUnknownSync(SnapshotFileObjectSchema)(raw).pools;
  } catch (error) {
    throw new UsageError(
      `snapshot file failed schema validation: ${error instanceof Error ? error.message : "invalid"}`,
    );
  }
}

function loadFromSnapshotsFile(path: string): DammV2PoolSeries[] {
  if (!existsSync(path)) throw new UsageError(`snapshot file not found: ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(
      `snapshot file is not valid JSON: ${error instanceof Error ? error.message : "parse failed"}`,
    );
  }
  const pools = decodeSnapshotFile(raw);
  return pools.map((pool) => ({
    poolAddress: pool.poolAddress,
    snapshots: pool.snapshots.map((snapshot) => ({
      tsSec: snapshot.tsSec,
      priceUsd: snapshot.priceUsd ?? null,
      tvlUsd: snapshot.tvlUsd ?? null,
      volume24hUsd: snapshot.volume24hUsd ?? null,
      fees24hUsd: snapshot.fees24hUsd ?? null,
      poolCreatedAtMs: snapshot.poolCreatedAtMs ?? null,
    })),
  }));
}

function main(): void {
  const args = parseArgs(Bun.argv.slice(2));
  const pools =
    args.dbPath !== null
      ? loadFromDatabase(args.dbPath)
      : loadFromSnapshotsFile(args.snapshotsPath ?? "");
  const warnings = args.dbPath !== null ? [RECORDER_LOOKAHEAD_WARNING] : [];
  const report = evaluateDammV2PaperCohort({ pools, warnings });
  if (args.jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(renderDammV2CohortReport(report));
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`[damm-v2-eval] ${error instanceof Error ? error.message : "evaluation failed"}`);
    process.exitCode = 1;
  }
}
