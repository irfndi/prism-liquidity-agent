/**
 * Venue paper scorecard tests: pure closed-book metrics, the Blood
 * `venue-scorecard-ledger` / `venue-scorecard-damm-ledger` read parity and the
 * TypeScript fallback over synthetic ledgers.
 */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readVenueScorecardReport } from "../engine/venue-scorecard.js";
import {
  venueScorecardDammLedgerParityDiffs,
  venueScorecardLedgerParityDiffs,
} from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

function makePrismDb(path: string): string {
  const db = new Database(path);
  try {
    db.exec(`
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY,
        pool_address TEXT,
        timestamp REAL,
        closed_at REAL,
        paper_exited_at REAL,
        realized_pnl_usd REAL,
        cumulative_fees_claimed_usd REAL,
        deposited_usd REAL
      );
      CREATE TABLE dlmm_pro_paper_positions (
        position_id TEXT PRIMARY KEY,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER,
        realized_pnl_usd REAL,
        cumulative_fees_usd REAL NOT NULL,
        deposited_usd REAL NOT NULL
      );
      CREATE TABLE raydium_paper_positions (
        position_id TEXT PRIMARY KEY,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER,
        realized_pnl_usd REAL,
        cumulative_fees_usd REAL NOT NULL,
        deposited_usd REAL NOT NULL
      );
    `);
    const insertPosition = db.prepare(
      `INSERT INTO positions (position_id, pool_address, timestamp, closed_at,
         paper_exited_at, realized_pnl_usd, cumulative_fees_claimed_usd, deposited_usd)
       VALUES (?, 'pool-classic', ?, ?, ?, ?, ?, ?)`,
    );
    insertPosition.run("paper-classic-1", 1_700_000_000_000, 1_700_000_600_000, null, 3, 0.5, 20);
    insertPosition.run("live-1", 1_700_000_000_000, 1_700_000_600_000, null, 100, 9, 50);
    insertPosition.run("paper-classic-2", 1_700_000_600_000, null, 1_700_001_200_000, -1, 0.25, 20);
    insertPosition.run(
      "paper-classic-3",
      1_700_001_200_000,
      1_700_001_800_000,
      null,
      null,
      null,
      10,
    );
    const insertVenue = (table: string) =>
      db.prepare(
        `INSERT INTO ${table} (position_id, opened_at, closed_at, realized_pnl_usd,
           cumulative_fees_usd, deposited_usd) VALUES (?, ?, ?, ?, ?, ?)`,
      );
    const insertDlmmPro = insertVenue("dlmm_pro_paper_positions");
    insertDlmmPro.run("dlmm-pro-1", 1_000, 61_000, 2, 1, 25);
    insertDlmmPro.run("dlmm-pro-2", 1_000, 181_000, 2, 1, 25);
    const insertRaydium = insertVenue("raydium_paper_positions");
    insertRaydium.run("raydium-1", 2_000, 302_000, null, 0.5, 30);
  } finally {
    db.close();
  }
  return path;
}

function makeDammDb(path: string): string {
  const db = new Database(path);
  try {
    db.exec(`
      CREATE TABLE pools (
        address TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at_ms INTEGER,
        first_seen_ms INTEGER NOT NULL,
        last_seen_ms INTEGER NOT NULL,
        dex_liquidity_usd REAL,
        fee_rate_ppm INTEGER
      );
      CREATE TABLE bars (
        pool TEXT NOT NULL REFERENCES pools(address) ON DELETE CASCADE,
        ts_sec INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume_usd REAL NOT NULL,
        fees_usd REAL,
        PRIMARY KEY (pool, ts_sec)
      );
    `);
    const barTs = 1_700_000_000;
    const createdMs = (barTs - 2 * 3_600) * 1_000;
    db.query(
      `INSERT INTO pools (address, name, created_at_ms, first_seen_ms, last_seen_ms,
         dex_liquidity_usd, fee_rate_ppm) VALUES ('damm-pool-a', 'DAMM/SOL', ?, 1, 2, 50000, 4000)`,
    ).run(createdMs);
    const insertBar = db.prepare(
      `INSERT INTO bars (pool, ts_sec, open, high, low, close, volume_usd, fees_usd)
       VALUES ('damm-pool-a', ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertBar.run(barTs, 1.0, 1.05, 0.95, 1.0, 1_000_000, 10_000);
    insertBar.run(barTs + 3_600, 1.0, 1.25, 1.0, 1.2, 1_000_000, 10_000);
  } finally {
    db.close();
  }
  return path;
}

type ScorecardReport = ReturnType<typeof readVenueScorecardReport>;
type ScorecardRow = ScorecardReport["venues"][number];

function requireRow(report: ScorecardReport, venue: string): ScorecardRow {
  const row = report.venues.find((candidate) => candidate.venue === venue);
  if (row === undefined) throw new Error(`missing venue row: ${venue}`);
  return row;
}

describe("venue scorecard pure metrics", () => {
  it("computes the classic paper book and excludes live closes", () => {
    const dir = mkdtempSync(join(tmpdir(), "venue-scorecard-classic-"));
    try {
      const dbPath = makePrismDb(join(dir, "prism.sqlite"));
      const report = readVenueScorecardReport(dbPath, { now: 1_700_100_000_000 }, { binary: null });
      const classic = requireRow(report, "meteora-dlmm-classic");
      expect(classic.label).toBe("Meteora DLMM Classic");
      expect(classic.closes).toBe(3);
      expect(classic.priced).toBe(2);
      expect(classic.winRatePct).toBeCloseTo(50, 10);
      expect(classic.netPnlUsd).toBe(2);
      expect(classic.grossFeesUsd).toBeCloseTo(0.75, 10);
      expect(classic.feeRetentionPct).toBeCloseTo((100 * 2) / 0.75, 10);
      expect(classic.profitFactor).toBe(3);
      expect(classic.maxDrawdownPct).toBeCloseTo(2.5, 10);
      expect(classic.avgHoldMin).toBeCloseTo(10, 10);
      expect(classic.promotionReady).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports null metrics instead of $0.00 for unpriced and empty venues", () => {
    const dir = mkdtempSync(join(tmpdir(), "venue-scorecard-unpriced-"));
    try {
      const dbPath = makePrismDb(join(dir, "prism.sqlite"));
      const report = readVenueScorecardReport(dbPath, { now: 1_700_100_000_000 }, { binary: null });
      const raydium = requireRow(report, "raydium-clmm-paper");
      expect(raydium.closes).toBe(1);
      expect(raydium.priced).toBe(0);
      expect(raydium.winRatePct).toBeNull();
      expect(raydium.netPnlUsd).toBeNull();
      expect(raydium.grossFeesUsd).toBeNull();
      expect(raydium.feeRetentionPct).toBeNull();
      expect(raydium.profitFactor).toBeNull();
      expect(raydium.profitFactorUnbounded).toBe(false);
      expect(raydium.maxDrawdownPct).toBeNull();
      expect(raydium.avgHoldMin).toBeCloseTo(5, 10);
      expect(raydium.promotionReady).toBeNull();

      const orca = requireRow(report, "orca-whirlpool-paper");
      expect(orca.closes).toBe(0);
      expect(orca.priced).toBe(0);
      expect(orca.netPnlUsd).toBeNull();
      expect(orca.grossFeesUsd).toBeNull();
      expect(orca.avgHoldMin).toBeNull();
      expect(orca.promotionReady).toBeNull();
      expect(report.venues.map((row) => row.venue)).toEqual([
        "meteora-dlmm-classic",
        "meteora-dlmm-pro-paper",
        "raydium-clmm-paper",
        "orca-whirlpool-paper",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks an all-win profit factor unbounded and keeps the DAMM row optional", () => {
    const dir = mkdtempSync(join(tmpdir(), "venue-scorecard-unbounded-"));
    try {
      const dbPath = makePrismDb(join(dir, "prism.sqlite"));
      const dammPath = makeDammDb(join(dir, "damm.sqlite"));
      const withoutDamm = readVenueScorecardReport(
        dbPath,
        { now: 1_700_100_000_000 },
        { binary: null },
      );
      const dlmmPro = requireRow(withoutDamm, "meteora-dlmm-pro-paper");
      expect(dlmmPro.closes).toBe(2);
      expect(dlmmPro.priced).toBe(2);
      expect(dlmmPro.netPnlUsd).toBe(4);
      expect(dlmmPro.grossFeesUsd).toBe(2);
      expect(dlmmPro.feeRetentionPct).toBe(200);
      expect(dlmmPro.profitFactor).toBeNull();
      expect(dlmmPro.profitFactorUnbounded).toBe(true);
      expect(dlmmPro.maxDrawdownPct).toBe(0);
      expect(dlmmPro.avgHoldMin).toBeCloseTo(2, 10);
      expect(dlmmPro.promotionReady).toBe(false);
      expect(withoutDamm.dammDbPath).toBeNull();
      expect(withoutDamm.venues).toHaveLength(4);

      const withDamm = readVenueScorecardReport(
        dbPath,
        { now: 1_700_100_000_000, dammDbPath: dammPath },
        { binary: null },
      );
      expect(withDamm.dammDbPath).toBe(dammPath);
      expect(withDamm.venues).toHaveLength(5);
      const damm = requireRow(withDamm, "meteora-damm-v2");
      expect(damm.label).toBe("Meteora DAMM v2");
      expect(damm.closes).toBeGreaterThan(0);
      expect(damm.priced).toBe(damm.closes);
      expect(damm.netPnlUsd).not.toBeNull();
      expect(damm.avgHoldMin).toBeCloseTo(60, 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails loudly on a missing ledger or a non-recorder DAMM database", () => {
    const dir = mkdtempSync(join(tmpdir(), "venue-scorecard-errors-"));
    try {
      const dbPath = makePrismDb(join(dir, "prism.sqlite"));
      expect(() =>
        readVenueScorecardReport(join(dir, "missing.sqlite"), {}, { binary: null }),
      ).toThrow(/Database not found/);
      const bogus = join(dir, "bogus.sqlite");
      const db = new Database(bogus);
      db.exec("CREATE TABLE unrelated (id INTEGER)");
      db.close();
      expect(() =>
        readVenueScorecardReport(dbPath, { dammDbPath: bogus }, { binary: null }),
      ).toThrow(/not a damm-recorder capture/);
      expect(() =>
        readVenueScorecardReport(
          dbPath,
          { dammDbPath: join(dir, "nope.sqlite") },
          { binary: null },
        ),
      ).toThrow(/DAMM recorder database not found/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("venue scorecard ledger read", () => {
  it("falls back when the Blood binary fails and leaves the ledgers untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "venue-scorecard-broken-"));
    try {
      const dbPath = makePrismDb(join(dir, "prism.sqlite"));
      const dammPath = makeDammDb(join(dir, "damm.sqlite"));
      const before = readFileSync(dbPath);
      const broken = join(dir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      const fallback = readVenueScorecardReport(
        dbPath,
        { now: 1_700_100_000_000, dammDbPath: dammPath },
        { binary: null },
      );
      const primary = readVenueScorecardReport(
        dbPath,
        { now: 1_700_100_000_000, dammDbPath: dammPath },
        { binary: broken },
      );
      expect(JSON.stringify(primary)).toBe(JSON.stringify(fallback));
      expect(readFileSync(dbPath).equals(before)).toBe(true);

      if (bloodBinary !== null) {
        const kernelled = readVenueScorecardReport(
          dbPath,
          { now: 1_700_100_000_000, dammDbPath: dammPath },
          { binary: bloodBinary },
        );
        expect(JSON.stringify(kernelled)).toBe(JSON.stringify(fallback));
        expect(venueScorecardLedgerParityDiffs(bloodBinary, dbPath)).toEqual([]);
        expect(venueScorecardDammLedgerParityDiffs(bloodBinary, dammPath)).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
