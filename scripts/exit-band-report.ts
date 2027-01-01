#!/usr/bin/env bun
/**
 * Exit-band counterfactual report: replay alternative exit thresholds over the
 * closed live book and print the sensitivity tables.
 *
 * Read-only: opens the SQLite ledger with `readonly: true` and never writes.
 * Diagnostic only — no config default, risk gate, or live path changes, and the
 * shipped thresholds stay exactly as they are unless the operator opts in
 * through a separate, reviewed change.
 *
 * Reconstruction (the ledger keeps no per-poll position marks):
 *   - the mark at each pool snapshot is the live heuristic mark
 *     (`computeHodlValueUsd` over the position's recorded entry legs and the
 *     snapshot price), the same identity `estimatePositionValue` uses;
 *   - claimed fees/rewards accrue from `fee_claims` by `position_pubkey` when
 *     present, otherwise linearly from entry to close;
 *   - the 1h fee input for the fee-decay trigger comes from the snapshot's
 *     datapi `fee_tvl_ratio_1h` × TVL;
 *   - the runner net-bleed input is not reconstructable from snapshots and is
 *     left null, so a net-bleed threshold change can only be sized by the
 *     positions it would have kept holding — it never fires in this replay.
 *
 * Usage:
 *   bun run exit-band -- --db /path/to/prism.db
 *   bun scripts/exit-band-report.ts --db prism.db --post-close-hours 4 --json
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { computeHodlValueUsd } from "../engine/pnl.js";
import {
  DEFAULT_EXIT_BAND_THRESHOLDS,
  DEFAULT_SAVED_LOSER_ADVERSE_FRACTION,
  buildExitBandSensitivity,
  replayExitBandPositions,
  simulateExitBandReplay,
  type ExitBandAxis,
  type ExitBandObservation,
  type ExitBandPosition,
  type ExitBandReplayResult,
  type ExitBandSensitivityRow,
  type ExitBandSummary,
  type ExitBandThresholds,
  type ExitBandTrigger,
} from "../engine/exit-band-policy.js";

const HOUR_MS = 3_600_000;

function defaultDbPath(): string {
  const dataDir = process.env.PRISM_DATA_DIR ?? join(homedir(), ".local", "share", "prism");
  return join(dataDir, "prism.db");
}

interface Args {
  readonly dbPath: string;
  readonly postCloseHours: number;
  readonly adverseBandFraction: number;
  readonly json: boolean;
}

function nextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}

function parsePositiveNumber(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0)
    throw new Error(`${flag} requires a positive number`);
  return parsed;
}

function parseArgs(argv: readonly string[]): Args {
  let dbPath = defaultDbPath();
  let postCloseHours = 4;
  let adverseBandFraction = DEFAULT_SAVED_LOSER_ADVERSE_FRACTION;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--db") {
      dbPath = nextValue(argv, index, "--db");
      index += 1;
    } else if (arg === "--post-close-hours") {
      postCloseHours = parsePositiveNumber(
        nextValue(argv, index, "--post-close-hours"),
        "--post-close-hours",
      );
      index += 1;
    } else if (arg === "--adverse-band-pct") {
      adverseBandFraction =
        parsePositiveNumber(nextValue(argv, index, "--adverse-band-pct"), "--adverse-band-pct") /
        100;
      index += 1;
    } else if (arg !== "--") {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dbPath, postCloseHours, adverseBandFraction, json };
}

interface PositionRow {
  readonly position_id: string;
  readonly pool_address: string | null;
  readonly position_pubkey: string | null;
  readonly deposited_usd: number | null;
  readonly timestamp: number | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  readonly entry_price_usd: number | null;
  readonly entry_amount_x_usd: number | null;
  readonly entry_amount_y_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly cumulative_rewards_claimed_usd: number | null;
  readonly position_mode: string | null;
}

interface SnapshotRow {
  readonly timestamp: number;
  readonly current_price: number | null;
  readonly fee_tvl_ratio_1h: number | null;
  readonly tvl_usd: number | null;
  readonly stats_source: string | null;
}

interface ClaimRow {
  readonly created_at: number;
  readonly net_fees_usd: number | null;
}

function readExitReason(db: Database, positionId: string): string {
  const row = db
    .query<{ metadata: string | null }, [string]>(
      "SELECT metadata FROM position_events WHERE position_id = ? AND event = 'EXIT' LIMIT 1",
    )
    .get(positionId);
  if (!row?.metadata) return "";
  try {
    const parsed: unknown = JSON.parse(row.metadata);
    // SAFETY: EXIT metadata is written by buildExitMetadata, which stores the
    // exit reason under "exitReason" as a string; anything else reads as absent.
    const record = parsed as { exitReason?: unknown } | null;
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- DB-sourced metadata JSON boundary.
    return typeof record?.exitReason === "string" ? record.exitReason : "";
  } catch {
    return "";
  }
}

interface PositionClaimRow extends ClaimRow {
  readonly position_pubkey: string | null;
}

/** One materialized pass over fee_claims instead of a per-position scan. */
function readClaimsByPubkey(db: Database): Map<string, ClaimRow[]> {
  const grouped = new Map<string, ClaimRow[]>();
  let rows: PositionClaimRow[];
  try {
    rows = db
      .query<PositionClaimRow, []>(
        "SELECT position_pubkey, created_at, net_fees_usd FROM fee_claims ORDER BY created_at",
      )
      .all();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A ledger without the table falls back to linear accrual; any other read
    // failure is a real error and must not masquerade as a clean reconstruction.
    if (message.includes("no such table")) return grouped;
    throw error;
  }
  for (const row of rows) {
    if (!row.position_pubkey) continue;
    const bucket = grouped.get(row.position_pubkey);
    const claim: ClaimRow = { created_at: row.created_at, net_fees_usd: row.net_fees_usd };
    if (bucket) bucket.push(claim);
    else grouped.set(row.position_pubkey, [claim]);
  }
  return grouped;
}

function readClaims(
  claimsByPubkey: ReadonlyMap<string, ClaimRow[]>,
  positionPubkey: string | null,
): ClaimRow[] {
  if (!positionPubkey) return [];
  return claimsByPubkey.get(positionPubkey) ?? [];
}

function readSnapshots(
  db: Database,
  poolAddress: string,
  fromMs: number,
  toMs: number,
): SnapshotRow[] {
  try {
    return db
      .query<SnapshotRow, [string, number, number]>(
        `SELECT timestamp, current_price, fee_tvl_ratio_1h, tvl_usd, stats_source
           FROM pool_snapshots
          WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
          ORDER BY timestamp`,
      )
      .all(poolAddress, fromMs, toMs);
  } catch {
    return db
      .query<SnapshotRow, [string, number, number]>(
        `SELECT timestamp, current_price, NULL AS fee_tvl_ratio_1h, tvl_usd, NULL AS stats_source
           FROM pool_snapshots
          WHERE pool_address = ? AND timestamp >= ? AND timestamp <= ?
          ORDER BY timestamp`,
      )
      .all(poolAddress, fromMs, toMs);
  }
}

function linearAccrualUsd(
  totalUsd: number,
  atMs: number,
  openedAtMs: number,
  closedAtMs: number,
): number {
  if (atMs >= closedAtMs) return totalUsd;
  const span = closedAtMs - openedAtMs;
  if (span <= 0) return totalUsd;
  return (totalUsd * Math.max(0, atMs - openedAtMs)) / span;
}

function cumulativeClaimedUsd(
  claims: readonly ClaimRow[],
  atMs: number,
  rewardsUsd: number,
  totalClaimedUsd: number,
  openedAtMs: number,
  closedAtMs: number,
): number {
  const rewards = linearAccrualUsd(rewardsUsd, atMs, openedAtMs, closedAtMs);
  if (claims.length === 0) {
    // No per-claim attribution in this ledger: accrue linearly to the close so
    // early observations are never credited with fees claimed later.
    return linearAccrualUsd(totalClaimedUsd, atMs, openedAtMs, closedAtMs);
  }
  let claimed = 0;
  for (const claim of claims) {
    if (claim.created_at <= atMs) claimed += claim.net_fees_usd ?? 0;
  }
  return claimed + rewards;
}

interface EntryLegs {
  readonly priceUsd: number;
  readonly amountXUsd: number;
  readonly amountYUsd: number;
}

function snapshotMarkUsd(legs: EntryLegs, currentPrice: number | null): number | null {
  if (currentPrice === null || !Number.isFinite(currentPrice) || currentPrice <= 0) return null;
  const markValueUsd = computeHodlValueUsd(
    legs.amountXUsd,
    legs.amountYUsd,
    legs.priceUsd,
    currentPrice,
  );
  if (markValueUsd === null || !Number.isFinite(markValueUsd) || markValueUsd <= 0) return null;
  return markValueUsd;
}

function snapshotFee1hUsd(snapshot: SnapshotRow): number | null {
  if (snapshot.stats_source !== "datapi") return null;
  const feeRatio = snapshot.fee_tvl_ratio_1h;
  if (feeRatio === null || !Number.isFinite(feeRatio) || feeRatio < 0) return null;
  const tvlUsd = snapshot.tvl_usd ?? 0;
  if (tvlUsd <= 0) return null;
  return (feeRatio / 100) * tvlUsd;
}

function buildObservationPath(
  db: Database,
  row: PositionRow,
  claimsByPubkey: ReadonlyMap<string, ClaimRow[]>,
  openedAtMs: number,
  closedAtMs: number,
  postCloseHours: number,
): ExitBandObservation[] {
  if (!row.pool_address) return [];
  const snapshots = readSnapshots(
    db,
    row.pool_address,
    openedAtMs,
    closedAtMs + postCloseHours * HOUR_MS,
  );
  const claims = readClaims(claimsByPubkey, row.position_pubkey);
  const rewardsUsd = row.cumulative_rewards_claimed_usd ?? 0;
  const totalClaimedUsd = (row.cumulative_fees_claimed_usd ?? 0) + rewardsUsd;
  const legs: EntryLegs = {
    priceUsd: row.entry_price_usd ?? 0,
    amountXUsd: row.entry_amount_x_usd ?? 0,
    amountYUsd: row.entry_amount_y_usd ?? 0,
  };
  const observations: ExitBandObservation[] = [];
  for (const snapshot of snapshots) {
    const markValueUsd = snapshotMarkUsd(legs, snapshot.current_price);
    if (markValueUsd === null) continue;
    observations.push({
      atMs: snapshot.timestamp,
      markValueUsd,
      feesClaimedUsd: cumulativeClaimedUsd(
        claims,
        snapshot.timestamp,
        rewardsUsd,
        totalClaimedUsd,
        openedAtMs,
        closedAtMs,
      ),
      fee1hUsd: snapshotFee1hUsd(snapshot),
      signedNetPctPerDay: null,
    });
  }
  return observations;
}

interface LedgerPosition {
  readonly position: ExitBandPosition;
  readonly observationCount: number;
}

function readPositions(db: Database, postCloseHours: number): LedgerPosition[] {
  const rows = db
    .query<PositionRow, []>(
      `SELECT position_id, pool_address, position_pubkey, deposited_usd, timestamp, closed_at,
              realized_pnl_usd, entry_price_usd, entry_amount_x_usd, entry_amount_y_usd,
              cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd, position_mode
         FROM positions
        WHERE closed_at IS NOT NULL
          AND paper_exited_at IS NULL
          AND realized_pnl_usd IS NOT NULL
          AND deposited_usd > 0
          AND timestamp IS NOT NULL
          AND entry_price_usd > 0
          AND entry_amount_x_usd IS NOT NULL
          AND entry_amount_y_usd IS NOT NULL
        ORDER BY closed_at`,
    )
    .all();
  const claimsByPubkey = readClaimsByPubkey(db);
  const positions: LedgerPosition[] = [];
  for (const row of rows) {
    const openedAtMs = row.timestamp ?? 0;
    const closedAtMs = row.closed_at ?? 0;
    if (closedAtMs < openedAtMs) continue;
    const observations = buildObservationPath(
      db,
      row,
      claimsByPubkey,
      openedAtMs,
      closedAtMs,
      postCloseHours,
    );
    if (observations.length === 0) continue;
    positions.push({
      observationCount: observations.length,
      position: {
        positionId: row.position_id,
        poolAddress: row.pool_address,
        depositedUsd: row.deposited_usd ?? 0,
        openedAtMs,
        closedAtMs,
        realizedPnlUsd: row.realized_pnl_usd ?? 0,
        observedExitReason: readExitReason(db, row.position_id),
        positionMode: row.position_mode,
        observations,
      },
    });
  }
  return positions;
}

type AxisGrid = {
  readonly [K in ExitBandAxis]: {
    readonly axis: K;
    readonly values: readonly ExitBandThresholds[K][];
  };
}[ExitBandAxis];

const SENSITIVITY_GRID: readonly AxisGrid[] = [
  { axis: "positionLossCapPct", values: [0.2, 0.25, 0.3, 0.35, 0.4, 0.5, null] },
  { axis: "lossCapConfirmPolls", values: [1, 2, 3] },
  { axis: "trailingStopPct", values: [0.05, 0.075, 0.1, 0.15, null] },
  { axis: "feeDecayExitPct", values: [0.15, 0.25, 0.35, 0.5, null] },
];

interface Report {
  readonly dbPath: string;
  readonly postCloseHours: number;
  readonly adverseBandFraction: number;
  readonly pricedLiveCloses: number;
  readonly replayable: number;
  readonly medianObservations: number;
  readonly baseline: ExitBandSummary;
  readonly baselinePositions: readonly ExitBandReplayResult[];
  readonly sensitivity: readonly ExitBandSensitivityRow[];
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function buildReport(args: Args): Report {
  const db = new Database(args.dbPath, { readonly: true });
  try {
    db.exec("BEGIN");
    const pricedLiveCloses =
      db
        .query<{ count: number }, []>(
          `SELECT count(*) AS count FROM positions
            WHERE closed_at IS NOT NULL AND paper_exited_at IS NULL
              AND realized_pnl_usd IS NOT NULL`,
        )
        .get()?.count ?? 0;
    const ledger = readPositions(db, args.postCloseHours);
    const positions = ledger.map((entry) => entry.position);
    const baselinePositions = replayExitBandPositions({
      positions,
      thresholds: DEFAULT_EXIT_BAND_THRESHOLDS,
      adverseBandFraction: args.adverseBandFraction,
    });
    const baseline = simulateExitBandReplay({
      positions,
      thresholds: DEFAULT_EXIT_BAND_THRESHOLDS,
      adverseBandFraction: args.adverseBandFraction,
    });
    const sensitivity = SENSITIVITY_GRID.flatMap((grid) =>
      buildExitBandSensitivity({
        positions,
        base: DEFAULT_EXIT_BAND_THRESHOLDS,
        axis: grid.axis,
        values: grid.values,
        adverseBandFraction: args.adverseBandFraction,
      }),
    );
    db.exec("COMMIT");
    return {
      dbPath: args.dbPath,
      postCloseHours: args.postCloseHours,
      adverseBandFraction: args.adverseBandFraction,
      pricedLiveCloses,
      replayable: positions.length,
      medianObservations: median(ledger.map((entry) => entry.observationCount)),
      baseline,
      baselinePositions,
      sensitivity,
    };
  } finally {
    db.close();
  }
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function usd(value: number): string {
  return value.toFixed(2);
}

function formatAxis(axis: ExitBandAxis): string {
  return axis;
}

const TRIGGER_ORDER: readonly ExitBandTrigger[] = [
  "position-loss-cap",
  "trailing-stop",
  "fee-decay",
  "net-bleed",
  "path-end",
];

function exitMix(summary: ExitBandSummary): string {
  return TRIGGER_ORDER.map((trigger) => trigger + " " + String(summary.exitCounts[trigger])).join(
    ", ",
  );
}

function tableRow(label: string, value: string, summary: ExitBandSummary): string {
  const saved =
    String(summary.savedLosers) +
    " (" +
    String(summary.savedLoserWinners) +
    " / " +
    String(summary.savedLoserAdverse) +
    " / " +
    String(summary.savedLoserNeither) +
    ")";
  return [
    "| " + label,
    value,
    String(summary.positions),
    pct(summary.winRate),
    usd(summary.expectancyUsd),
    usd(summary.totalPnlUsd),
    usd(summary.maxDrawdownUsd),
    saved,
    exitMix(summary) + " |",
  ].join(" | ");
}

function printReport(report: Report): void {
  console.log("ledger: " + report.dbPath);
  console.log(
    "priced live closes: " +
      String(report.pricedLiveCloses) +
      " | replayable (mark path reconstructable): " +
      String(report.replayable) +
      " | median observations per position: " +
      report.medianObservations.toFixed(0),
  );
  if (report.replayable === 0) {
    console.log(
      "NOT RUN: no closed live position has a reconstructable mark path in this ledger — the sensitivity tables are empty. Nothing was written.",
    );
    return;
  }
  console.log(
    "post-close continuation: " +
      String(report.postCloseHours) +
      "h | saved-loser adverse band: " +
      (report.adverseBandFraction * 100).toFixed(1) +
      "% of deposit",
  );
  console.log("");
  console.log(
    "| axis | value | closes | win rate | expectancy | total PnL | max drawdown | saved losers (winner / adverse / neither) | exits |",
  );
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  console.log(tableRow("live defaults", "—", report.baseline));
  for (const row of report.sensitivity) {
    const value = row.value === null ? "off" : String(row.value);
    console.log(tableRow(formatAxis(row.axis), value, row.summary));
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (!existsSync(args.dbPath)) {
    console.error(`ledger not found: ${args.dbPath}`);
    process.exit(1);
  }
  const report = buildReport(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
