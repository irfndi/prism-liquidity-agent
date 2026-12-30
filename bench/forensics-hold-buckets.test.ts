import { afterEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readHoldBucketReport } from "../cli/forensics.js";

const HOUR = 3_600_000;
const NOW = 10_000 * 24 * HOUR;

function schema(withMode: boolean, withSol = false): string {
  return `
    CREATE TABLE audit (
      id TEXT PRIMARY KEY, timestamp INTEGER, cycle_id TEXT, pool_address TEXT,
      action TEXT, confidence REAL, reasoning TEXT, metrics_json TEXT,
      risk_result_json TEXT, executed INTEGER, paper_trading INTEGER,
      tx_signature TEXT, error TEXT, rule_ids_json TEXT, policy_version TEXT, position_id TEXT
    );
    CREATE TABLE positions (
      position_id TEXT PRIMARY KEY, pool_address TEXT NOT NULL, position_pubkey TEXT,
      deposited_usd REAL, current_value_usd REAL, token_x_symbol TEXT, token_y_symbol TEXT,
      active_bin_id INTEGER, lower_bin_id INTEGER, upper_bin_id INTEGER, timestamp INTEGER,
      out_of_range_since INTEGER, oor_cycle_count INTEGER DEFAULT 0,
      last_fee_claim_at INTEGER DEFAULT 0, trailing_stop_threshold REAL,
      highest_value_usd REAL, last_rebalance_at INTEGER DEFAULT 0, paper_exited_at INTEGER,
      entry_signal_timestamp INTEGER, entry_signal_snapshot_id INTEGER, entry_price_usd REAL,
      entry_amount_x_usd REAL, entry_amount_y_usd REAL,
      cumulative_fees_claimed_usd REAL NOT NULL DEFAULT 0,
      cumulative_rewards_claimed_usd REAL NOT NULL DEFAULT 0,
      closed_at INTEGER, realized_pnl_usd REAL${withMode ? ", position_mode TEXT" : ""}${withSol ? ", realized_pnl_sol REAL" : ""}
    );
  `;
}

let tempDir: string | null = null;

function makeDb(withMode: boolean, withSol = false): string {
  tempDir = mkdtempSync(join(tmpdir(), "prism-forensics-buckets-"));
  const dbPath = join(tempDir, "prism.db");
  const db = new Database(dbPath);
  db.exec(schema(withMode, withSol));
  db.close();
  return dbPath;
}

afterEach(() => {
  if (tempDir !== null) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

function insertPosition(
  dbPath: string,
  row: {
    id: string;
    openedAt: number | null;
    closedAt: number;
    realized: number | null;
    mode?: string | null;
    withMode: boolean;
    /** Stored SOL twin; only written when the schema carries the column. */
    realizedSol?: number | null;
    withSol?: boolean;
  },
): void {
  const db = new Database(dbPath);
  const solCol = row.withSol === true ? ", realized_pnl_sol" : "";
  const solVal = row.withSol === true ? ", ?" : "";
  const solArgs = row.withSol === true ? [row.realizedSol ?? null] : [];
  if (row.withMode) {
    db.query(
      `INSERT INTO positions (position_id, pool_address, timestamp, closed_at, realized_pnl_usd, deposited_usd, position_mode${solCol})
       VALUES (?, 'PoolA', ?, ?, ?, 100, ?${solVal})`,
    ).run(row.id, row.openedAt, row.closedAt, row.realized, row.mode ?? null, ...solArgs);
  } else {
    db.query(
      `INSERT INTO positions (position_id, pool_address, timestamp, closed_at, realized_pnl_usd, deposited_usd${solCol})
       VALUES (?, 'PoolA', ?, ?, ?, 100${solVal})`,
    ).run(row.id, row.openedAt, row.closedAt, row.realized, ...solArgs);
  }
  db.close();
}

function insertExitAudit(
  dbPath: string,
  positionId: string,
  timestamp: number,
  reasoning: string,
): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO audit (id, timestamp, cycle_id, pool_address, action, confidence, reasoning, executed, position_id)
     VALUES (?, ?, 'cycle-1', 'PoolA', 'EXIT', 1, ?, 1, ?)`,
  ).run(`exit-${positionId}`, timestamp, reasoning, positionId);
  db.close();
}

describe("readHoldBucketReport (cli/forensics)", () => {
  it("buckets by hold time × lane × exit reason with expectancy stats", async () => {
    const dbPath = makeDb(true);
    // <1h launch loss, exit tagged [launch-drawdown]
    insertPosition(dbPath, {
      id: "pos-short",
      openedAt: NOW - 30 * 60_000,
      closedAt: NOW - 10 * 60_000,
      realized: -5,
      mode: "launch",
      withMode: true,
    });
    insertExitAudit(dbPath, "pos-short", NOW - 10 * 60_000, "[launch-drawdown] 25% drawdown");
    // 6-48h normal win, exit tagged [trailing-stop]
    insertPosition(dbPath, {
      id: "pos-mid",
      openedAt: NOW - 20 * HOUR,
      closedAt: NOW - 2 * HOUR,
      realized: 8,
      mode: null,
      withMode: true,
    });
    insertExitAudit(dbPath, "pos-mid", NOW - 2 * HOUR, "[trailing-stop] banked");

    const report = await readHoldBucketReport(dbPath, { all: true, now: NOW });
    expect(report.rows).toHaveLength(2);

    const short = report.rows.find((r) => r.bucket === "<1h")!;
    expect(short.lane).toBe("launch");
    expect(short.exitReason).toBe("launch-drawdown");
    expect(short.netPnlUsd).toBe(-5);
    expect(short.expectancyUsd).toBe(-5);
    expect(short.avgLossUsd).toBe(-5);

    const mid = report.rows.find((r) => r.bucket === "6-48h")!;
    expect(mid.lane).toBe("normal");
    expect(mid.exitReason).toBe("trailing-stop");
    expect(mid.netPnlUsd).toBe(8);
    expect(mid.avgWinUsd).toBe(8);

    expect(report.rows.map((r) => r.exitReason)).toEqual(["launch-drawdown", "trailing-stop"]);
    expect(report.bucketTotals.map((r) => r.bucket)).toEqual(["<1h", "6-48h"]);
    expect(report.bucketTotals[0]!.expectancyUsd).toBe(-5);
    expect(report.quarantinedCloses).toBe(0);
  });

  it("legacy DB without position_mode column falls back to the normal lane", async () => {
    const dbPath = makeDb(false);
    insertPosition(dbPath, {
      id: "pos-legacy",
      openedAt: NOW - 2 * HOUR,
      closedAt: NOW - HOUR,
      realized: 3,
      withMode: false,
    });
    const report = await readHoldBucketReport(dbPath, { all: true, now: NOW });
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]!.lane).toBe("normal");
    expect(report.rows[0]!.bucket).toBe("1-6h");
    // No EXIT audit row → unknown reason, never fabricated.
    expect(report.rows[0]!.exitReason).toBe("unknown");
  });

  it("window filter excludes closes older than the window", async () => {
    const dbPath = makeDb(true);
    insertPosition(dbPath, {
      id: "pos-old",
      openedAt: NOW - 90 * 24 * HOUR,
      closedAt: NOW - 89 * 24 * HOUR,
      realized: -3,
      mode: "launch",
      withMode: true,
    });
    insertPosition(dbPath, {
      id: "pos-new",
      openedAt: NOW - 2 * HOUR,
      closedAt: NOW - HOUR,
      realized: 3,
      mode: "launch",
      withMode: true,
    });
    const report = await readHoldBucketReport(dbPath, { windowDays: 30, now: NOW });
    const lanes = report.rows.map((r) => r.closes);
    expect(report.rows).toHaveLength(1);
    expect(lanes[0]).toBe(1);
  });

  it("parses hot-window colon exit tags and resolves reasons independent of the audit cutoff", async () => {
    const dbPath = makeDb(true);
    insertPosition(dbPath, {
      id: "pos-hot",
      openedAt: NOW - 2 * HOUR,
      closedAt: NOW - HOUR,
      realized: 1.5,
      mode: "hot-window",
      withMode: true,
    });
    // EXIT audit timestamped BEFORE the 30d window cutoff: the window filters
    // positions, not the reason lookup, so --window and --all agree.
    insertExitAudit(dbPath, "pos-hot", NOW - 40 * 24 * HOUR, "[hot-window:timebox] aged out");
    const report = await readHoldBucketReport(dbPath, { windowDays: 30, now: NOW });
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]!.exitReason).toBe("hot-window:timebox");
  });

  it("SOL stats ride the stored realized_pnl_sol; NULL stays unknown, USD win can be SOL loss", async () => {
    const dbPath = makeDb(true, true);
    // USD win, SOL loss (SOL beta between entry and exit).
    insertPosition(dbPath, {
      id: "pos-solbeta",
      openedAt: NOW - 2 * HOUR,
      closedAt: NOW - HOUR,
      realized: 10,
      realizedSol: -0.02,
      withMode: true,
      withSol: true,
    });
    // Legacy twin missing: USD counts, SOL subset excludes.
    insertPosition(dbPath, {
      id: "pos-nosol",
      openedAt: NOW - 2 * HOUR,
      closedAt: NOW - HOUR,
      realized: 10,
      realizedSol: null,
      withMode: true,
      withSol: true,
    });

    const report = await readHoldBucketReport(dbPath, { all: true, now: NOW });
    const row = report.rows[0]!;
    expect(row.pricedCloses).toBe(2);
    expect(row.netPnlUsd).toBe(20);
    expect(row.sol.solPricedCloses).toBe(1);
    expect(row.sol.netPnlSol).toBeCloseTo(-0.02, 10);
    expect(row.sol.expectancySol).toBeCloseTo(-0.02, 10);
    expect(row.sol.losses).toBe(1);
    expect(row.sol.avgLossSol).toBeCloseTo(-0.02, 10);
    expect(report.bucketTotals).toHaveLength(1);
    expect(report.bucketTotals[0]!.sol.netPnlSol).toBeCloseTo(-0.02, 10);
  });

  it("legacy DB without realized_pnl_sol column reads fine with empty SOL stats", async () => {
    const dbPath = makeDb(true, false);
    insertPosition(dbPath, {
      id: "pos-legacy-sol",
      openedAt: NOW - 2 * HOUR,
      closedAt: NOW - HOUR,
      realized: 4,
      withMode: true,
    });
    const report = await readHoldBucketReport(dbPath, { all: true, now: NOW });
    expect(report.rows[0]!.netPnlUsd).toBe(4);
    expect(report.rows[0]!.sol.solPricedCloses).toBe(0);
    expect(report.rows[0]!.sol.netPnlSol).toBeNull();
  });

  it("NULL open timestamp lands in the unknown bucket, never >48h via epoch zero", async () => {
    const dbPath = makeDb(true);
    insertPosition(dbPath, {
      id: "pos-notime",
      openedAt: null,
      closedAt: NOW - HOUR,
      realized: 2,
      withMode: true,
    });
    const report = await readHoldBucketReport(dbPath, { all: true, now: NOW });
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]!.bucket).toBe("unknown");
  });
});
