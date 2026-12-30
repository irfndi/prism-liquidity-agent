/**
 * Issue #1255 — `prism forensics` market-stage PnL / win-rate attribution
 * read-only report shape over the recorded ENTER-event stage.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMarketStageAttributionReport } from "../cli/forensics.js";
import { buildMarketStageAttribution } from "../engine/market-stage-attribution.js";

const HOUR = 3_600_000;
const NOW = 10_000 * 24 * HOUR;

const SCHEMA = `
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
    closed_at INTEGER, realized_pnl_usd REAL, position_mode TEXT
  );
  CREATE TABLE position_events (
    id TEXT PRIMARY KEY, pool_address TEXT NOT NULL, position_pubkey TEXT,
    position_id TEXT, event TEXT NOT NULL, value_usd REAL, fees_usd REAL,
    value_sol REAL, fees_sol REAL, sol_price_usd REAL, price REAL,
    metadata TEXT, created_at INTEGER NOT NULL
  );
`;

let tempDir: string | null = null;

function makeDb(): string {
  tempDir = mkdtempSync(join(tmpdir(), "prism-forensics-market-stage-"));
  const dbPath = join(tempDir, "prism.db");
  const db = new Database(dbPath);
  db.exec(SCHEMA);
  db.close();
  return dbPath;
}

function insertClosedPosition(
  dbPath: string,
  row: {
    id: string;
    closedAt: number;
    realized: number | null;
    deposited?: number;
    stage?: string | null;
    emptyReap?: boolean;
  },
): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO positions (position_id, pool_address, timestamp, closed_at, realized_pnl_usd, deposited_usd, token_x_symbol, token_y_symbol)
     VALUES (?, 'PoolA', ?, ?, ?, ?, 'SOL', 'USDC')`,
  ).run(row.id, row.closedAt - HOUR, row.closedAt, row.realized, row.deposited ?? 100);
  if (row.stage !== undefined && row.stage !== null) {
    db.query(
      `INSERT INTO position_events (id, pool_address, position_id, event, metadata, created_at)
       VALUES (?, 'PoolA', ?, 'ENTER', ?, ?)`,
    ).run(
      `enter-${row.id}`,
      row.id,
      JSON.stringify({ marketStage: row.stage }),
      row.closedAt - HOUR,
    );
  }
  if (row.emptyReap === true) {
    db.query(
      `INSERT INTO position_events (id, pool_address, position_id, event, metadata, created_at)
       VALUES (?, 'PoolA', ?, 'EXIT', ?, ?)`,
    ).run(`exit-${row.id}`, row.id, JSON.stringify({ emptyReap: true }), row.closedAt);
  }
  db.close();
}

afterEach(() => {
  if (tempDir !== null) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("buildMarketStageAttribution (pure)", () => {
  it("buckets closes by stage in fixed order and normalizes unknown stages", () => {
    const report = buildMarketStageAttribution([
      { marketStage: "thin", realizedPnlUsd: 10 },
      { marketStage: "thin", realizedPnlUsd: -4 },
      { marketStage: "thin", realizedPnlUsd: null },
      { marketStage: "growth", realizedPnlUsd: 5 },
      { marketStage: null, realizedPnlUsd: -2 },
      { marketStage: "bogus", realizedPnlUsd: 1 },
    ]);
    expect(report.rows.map((row) => row.marketStage)).toEqual(["growth", "thin", "unknown"]);
    const thin = report.rows.find((row) => row.marketStage === "thin")!;
    expect(thin).toMatchObject({
      closes: 3,
      pricedCloses: 2,
      wins: 1,
      losses: 1,
      winRate: 0.5,
      netPnlUsd: 6,
      avgWinUsd: 10,
      avgLossUsd: -4,
      profitFactor: 2.5,
      expectancyUsd: 3,
    });
    const unknown = report.rows.find((row) => row.marketStage === "unknown")!;
    expect(unknown.closes).toBe(2);
    expect(unknown.netPnlUsd).toBe(-1);
    expect(report.quarantinedCloses).toBe(0);
  });

  it("excludes quarantined non-economic closes", () => {
    const report = buildMarketStageAttribution([
      { marketStage: "thin", realizedPnlUsd: 10, depositedUsd: 100 },
      { marketStage: "thin", realizedPnlUsd: 0, depositedUsd: 100, emptyReap: true },
    ]);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]?.closes).toBe(1);
    expect(report.quarantinedCloses).toBe(1);
    expect(report.quarantinedByReason.empty_reap).toBe(1);
  });
});

describe("readMarketStageAttributionReport (real SQLite, read-only)", () => {
  it("reads the ENTER-event stage for each closed position and exposes the report shape", () => {
    const dbPath = makeDb();
    insertClosedPosition(dbPath, {
      id: "p-thin-win",
      closedAt: NOW - 2 * HOUR,
      realized: 12,
      stage: "thin",
    });
    insertClosedPosition(dbPath, {
      id: "p-thin-loss",
      closedAt: NOW - HOUR,
      realized: -7,
      stage: "thin",
    });
    insertClosedPosition(dbPath, {
      id: "p-legacy",
      closedAt: NOW - 30 * 60_000,
      realized: 3,
      stage: null,
    });
    insertClosedPosition(dbPath, {
      id: "p-reap",
      closedAt: NOW - 20 * 60_000,
      realized: 0,
      stage: "thin",
      emptyReap: true,
    });

    const report = readMarketStageAttributionReport(dbPath, { all: true, now: NOW });
    expect(report.rows).toEqual([
      {
        marketStage: "thin",
        closes: 2,
        pricedCloses: 2,
        wins: 1,
        losses: 1,
        winRate: 0.5,
        netPnlUsd: 5,
        avgWinUsd: 12,
        avgLossUsd: -7,
        profitFactor: 12 / 7,
        expectancyUsd: 2.5,
      },
      {
        marketStage: "unknown",
        closes: 1,
        pricedCloses: 1,
        wins: 1,
        losses: 0,
        winRate: 1,
        netPnlUsd: 3,
        avgWinUsd: 3,
        avgLossUsd: null,
        profitFactor: null,
        expectancyUsd: 3,
      },
    ]);
    expect(report.quarantinedCloses).toBe(1);
    expect(report.quarantinedByReason.empty_reap).toBe(1);
  });

  it("legacy DB without position_events keeps every close in unknown", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-forensics-market-stage-legacy-"));
    const dbPath = join(dir, "prism.db");
    const db = new Database(dbPath);
    db.exec(`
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
        closed_at INTEGER, realized_pnl_usd REAL
      );
      INSERT INTO positions (position_id, pool_address, timestamp, closed_at, realized_pnl_usd, deposited_usd)
      VALUES ('p-legacy', 'PoolA', ${NOW - HOUR}, ${NOW}, -1.5, 100);
    `);
    db.close();
    try {
      const report = readMarketStageAttributionReport(dbPath, { all: true, now: NOW });
      expect(report.rows).toHaveLength(1);
      expect(report.rows[0]).toMatchObject({
        marketStage: "unknown",
        closes: 1,
        pricedCloses: 1,
        netPnlUsd: -1.5,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
