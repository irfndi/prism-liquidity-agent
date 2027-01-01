/**
 * Strategy scorecard tests: pure closed-cohort bucketing across market stage,
 * ticket/overhead buckets and fee-realization arms, plus the Blood
 * `strategy-scorecard-ledger` read parity/fallback over a fixture database.
 */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildStrategyScorecardCohort,
  type StrategyScorecardHoldExitRow,
  type StrategyScorecardPosition,
} from "../engine/strategy-scorecard.js";
import { readStrategyScorecardReport } from "../cli/forensics.js";
import {
  LEDGER_FIXTURE_REL,
  strategyScorecardLedgerParityDiffs,
} from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

const zeroEvents = {
  compoundEvents: 0,
  solConversionEvents: 0,
  quoteConversionEvents: 0,
  periodicClaimEvents: 0,
  exitSweepEvents: 0,
} as const;

function position(overrides: Partial<StrategyScorecardPosition> = {}): StrategyScorecardPosition {
  return {
    marketStage: "growth",
    realizedPnlUsd: 1,
    depositedUsd: 20,
    entryOverheadUsd: 0.2,
    cumulativeFeesClaimedUsd: 0.1,
    feeEvents: zeroEvents,
    provenanceKind: "normal",
    emptyReap: false,
    entryFillVerified: true,
    repaired: false,
    ...overrides,
  };
}

function bucketCloses(
  rows: ReadonlyArray<{ readonly key: string; readonly closes: number }>,
  key: string,
): number {
  return rows.find((row) => row.key === key)?.closes ?? -1;
}

function crossTabCloses(
  rows: ReadonlyArray<StrategyScorecardHoldExitRow> | undefined,
): ReadonlyArray<readonly [string, string, number]> {
  return (rows ?? []).map((cell) => [cell.holdBucket, cell.exitReason, cell.closes] as const);
}

function makeFixtureDb(dir: string, name: string): string {
  const path = join(dir, name);
  const db = new Database(path);
  db.exec(`
    CREATE TABLE positions (
      position_id TEXT PRIMARY KEY,
      pool_address TEXT,
      timestamp REAL,
      closed_at REAL,
      realized_pnl_usd REAL,
      deposited_usd REAL,
      entry_overhead_usd REAL,
      cumulative_fees_claimed_usd REAL,
      token_x_symbol TEXT,
      token_y_symbol TEXT,
      position_mode TEXT,
      paper_exited_at REAL
    );
    CREATE TABLE position_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      position_id TEXT,
      event TEXT,
      metadata TEXT,
      created_at INTEGER,
      value_usd REAL,
      fees_usd REAL
    );
  `);
  return path;
}

function insertPosition(
  path: string,
  row: {
    id: string;
    closedAt: number;
    realized: number | null;
    deposited: number;
    overhead: number;
    fees: number;
    stage: string | null;
    kind?: string;
    paperExitedAt?: number;
    exitReason?: string | null;
    exitReasonKey?: "exitReason" | "reasoning";
  },
) {
  const db = new Database(path);
  try {
    db.query(
      `INSERT INTO positions (position_id, pool_address, timestamp, closed_at, realized_pnl_usd,
         deposited_usd, entry_overhead_usd, cumulative_fees_claimed_usd, token_x_symbol,
         token_y_symbol, position_mode, paper_exited_at)
       VALUES (?, 'pool-1', ?, ?, ?, ?, ?, ?, 'SOL', 'USDC', 'normal', ?)`,
    ).run(
      row.id,
      row.closedAt - 1000,
      row.paperExitedAt === undefined ? row.closedAt : null,
      row.realized,
      row.deposited,
      row.overhead,
      row.fees,
      row.paperExitedAt ?? null,
    );
    const enterMeta =
      row.stage === null ? { fillVerified: true } : { fillVerified: true, marketStage: row.stage };
    db.query(
      `INSERT INTO position_events (position_id, event, metadata, created_at, value_usd, fees_usd)
       VALUES (?, 'ENTER', ?, ?, ?, NULL)`,
    ).run(row.id, JSON.stringify(enterMeta), row.closedAt - 1000, row.deposited);
    const exitKind = row.kind ?? "normal";
    const exitMeta =
      row.exitReason != null && row.exitReason.length > 0
        ? { kind: exitKind, [row.exitReasonKey ?? "exitReason"]: row.exitReason }
        : { kind: exitKind };
    db.query(
      `INSERT INTO position_events (position_id, event, metadata, created_at, value_usd, fees_usd)
       VALUES (?, 'EXIT', ?, ?, ?, NULL)`,
    ).run(row.id, JSON.stringify(exitMeta), row.closedAt, row.realized);
  } finally {
    db.close();
  }
}

function insertEvent(
  path: string,
  id: string,
  event: string,
  metadata: Record<string, string | number | boolean> | null,
  at: number,
) {
  const db = new Database(path);
  try {
    db.query(
      `INSERT INTO position_events (position_id, event, metadata, created_at, value_usd, fees_usd)
       VALUES (?, ?, ?, ?, NULL, NULL)`,
    ).run(id, event, metadata === null ? null : JSON.stringify(metadata), at);
  } finally {
    db.close();
  }
}

describe("strategy scorecard pure cohorts", () => {
  it("excludes quarantined closes and keeps priced counts", () => {
    const report = buildStrategyScorecardCohort("live", [
      position({ marketStage: "growth", realizedPnlUsd: 10, depositedUsd: 50 }),
      position({ marketStage: "reversal", realizedPnlUsd: -4, depositedUsd: 30 }),
      position({ marketStage: null, realizedPnlUsd: null, depositedUsd: 20 }),
      position({
        marketStage: "thin",
        realizedPnlUsd: 0,
        depositedUsd: 10,
        provenanceKind: "tx_history_backfill",
      }),
    ]);
    expect(report.closedTrades).toBe(3);
    expect(report.pricedCloses).toBe(2);
    expect(report.quarantinedCloses).toBe(1);
    expect(report.quarantinedByReason.tx_history_backfill).toBe(1);
    expect(report.byMarketStage.find((row) => row.key === "unknown")?.netPnlUsd).toBeNull();
  });

  it("slices closed cohorts by market stage, ticket, overhead and fee arm", () => {
    const report = buildStrategyScorecardCohort("live", [
      position({
        marketStage: "growth",
        realizedPnlUsd: 10,
        depositedUsd: 50,
        entryOverheadUsd: 0.5,
        cumulativeFeesClaimedUsd: 1,
        feeEvents: { ...zeroEvents, compoundEvents: 2 },
      }),
      position({
        marketStage: "reversal",
        realizedPnlUsd: -4,
        depositedUsd: 30,
        entryOverheadUsd: 1.5,
        cumulativeFeesClaimedUsd: 0.2,
        feeEvents: { ...zeroEvents, solConversionEvents: 1 },
      }),
      position({
        marketStage: null,
        realizedPnlUsd: null,
        depositedUsd: 20,
        entryOverheadUsd: 4,
        cumulativeFeesClaimedUsd: 0,
        feeEvents: { ...zeroEvents, periodicClaimEvents: 1 },
      }),
    ]);

    const stage = new Map(report.byMarketStage.map((row) => [row.key, row]));
    expect(stage.get("growth")?.netPnlUsd).toBe(10);
    expect(stage.get("reversal")?.winRatePct).toBe(0);
    expect(stage.get("unknown")?.closes).toBe(1);

    const ticket = new Map(report.byTicketBucket.map((row) => [row.key, row.closes]));
    expect(ticket.get("large")).toBe(1);
    expect(ticket.get("mid")).toBe(1);
    expect(ticket.get("small")).toBe(1);
    expect(ticket.get("dust")).toBe(0);

    const overhead = new Map(report.byOverheadBucket.map((row) => [row.key, row.closes]));
    expect(overhead.get("under-2pct")).toBe(1);
    expect(overhead.get("2-5pct")).toBe(1);
    expect(overhead.get("over-10pct")).toBe(1);
    expect(overhead.get("unmeasured")).toBe(0);

    const arm = new Map(report.byFeeRealizationArm.map((row) => [row.key, row.closes]));
    expect(arm.get("auto_compound")).toBe(1);
    expect(arm.get("accumulate_sol")).toBe(1);
    expect(arm.get("claim_to_wallet")).toBe(1);
  });

  it("cross-tabs hold duration against the EXIT reason tag", () => {
    const minute = 60_000;
    const hour = 60 * minute;
    const report = buildStrategyScorecardCohort("live", [
      position({
        openedAt: 0,
        closedAt: 5 * minute,
        exitReason: "[tp-target] take profit",
        realizedPnlUsd: 2,
      }),
      position({
        openedAt: 0,
        closedAt: 10 * minute,
        exitReason: "[position-loss-cap] stop",
        realizedPnlUsd: -1,
      }),
      position({ openedAt: 0, closedAt: 2 * hour, exitReason: "Trailing stop hit" }),
      position({ openedAt: 0, closedAt: 2 * hour, exitReason: null }),
      position({ openedAt: 0, closedAt: 20 * hour, exitReason: "   " }),
      // quarantined closes never enter a cross-tab cell
      position({
        openedAt: 0,
        closedAt: 2 * hour,
        exitReason: "[tp-target] take profit",
        provenanceKind: "tx_history_backfill",
      }),
    ]);

    const cells = report.holdDurationByExitReason.map((cell) => [
      cell.holdBucket,
      cell.holdBucketLabel,
      cell.exitReason,
      cell.closes,
    ]);
    expect(cells).toEqual([
      ["under-15m", "<15m", "position-loss-cap", 1],
      ["under-15m", "<15m", "tp-target", 1],
      ["1h-4h", "1h-4h", "trailing-stop", 1],
      ["1h-4h", "1h-4h", "unknown", 1],
      ["12h-plus", ">=12h", "unknown", 1],
    ]);

    const tpCell = report.holdDurationByExitReason.find((cell) => cell.exitReason === "tp-target");
    expect(tpCell?.pricedCloses).toBe(1);
    expect(tpCell?.netPnlUsd).toBe(2);
    expect(tpCell?.winRatePct).toBe(100);

    const unknownCells = report.holdDurationByExitReason.filter(
      (cell) => cell.exitReason === "unknown",
    );
    expect(unknownCells.reduce((total, cell) => total + cell.closes, 0)).toBe(2);

    const crossTabCloses = report.holdDurationByExitReason.reduce(
      (total, cell) => total + cell.closes,
      0,
    );
    expect(crossTabCloses).toBe(report.closedTrades);
    for (const bucket of report.holdDurationBuckets) {
      const crossTabClosesInBucket = report.holdDurationByExitReason
        .filter((cell) => cell.holdBucket === bucket.key)
        .reduce((total, cell) => total + cell.closes, 0);
      expect(crossTabClosesInBucket).toBe(bucket.closes);
    }
  });

  it("slices closed cohorts by hold duration and quote token", () => {
    const minute = 60_000;
    const hour = 60 * minute;
    const report = buildStrategyScorecardCohort("live", [
      position({ openedAt: 0, closedAt: 14 * minute, tokenYSymbol: "SOL" }),
      position({ openedAt: 0, closedAt: 15 * minute, tokenYSymbol: "WSOL" }),
      position({ openedAt: 0, closedAt: hour, tokenYSymbol: "USDC" }),
      position({ openedAt: 0, closedAt: 4 * hour, tokenYSymbol: "USDT" }),
      position({ openedAt: 0, closedAt: 12 * hour, tokenYSymbol: "PYUSD" }),
      position({ openedAt: 0, closedAt: 12 * hour + 1, tokenYSymbol: "EURC" }),
      position({ openedAt: 0, closedAt: 1_000, tokenYSymbol: "HYPE" }),
      position({ openedAt: 1_000, closedAt: 0, tokenYSymbol: "  " }),
      position({ openedAt: null, closedAt: 1_000, tokenYSymbol: null }),
      position({ openedAt: 0, closedAt: null }),
      position({ openedAt: -1_000, closedAt: 0, tokenYSymbol: "SOL" }),
      position({ openedAt: 0, closedAt: -1 }),
      position({ openedAt: 0, closedAt: 0, tokenYSymbol: "SOL" }),
    ]);

    const hold = new Map(report.holdDurationBuckets.map((row) => [row.key, row.closes]));
    expect(hold.get("under-15m")).toBe(3);
    expect(hold.get("15m-1h")).toBe(1);
    expect(hold.get("1h-4h")).toBe(1);
    expect(hold.get("4h-12h")).toBe(1);
    expect(hold.get("12h-plus")).toBe(2);
    // negative, missing-open and missing-close timestamps land in unknown (never 0 duration)
    expect(hold.get("unknown")).toBe(5);

    const quote = new Map(report.quoteTokenBuckets.map((row) => [row.key, row.closes]));
    expect(quote.get("sol")).toBe(4);
    expect(quote.get("usdc")).toBe(1);
    expect(quote.get("stable-other")).toBe(3);
    expect(quote.get("exotic")).toBe(1);
    expect(quote.get("unknown")).toBe(4);
  });
});

describe("strategy scorecard ledger read", () => {
  it("reads live and paper cohorts through the TS fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "strategy-scorecard-"));
    try {
      const livePath = makeFixtureDb(dir, "live.sqlite");
      const paperPath = makeFixtureDb(dir, "paper.sqlite");
      insertPosition(livePath, {
        id: "live-compound",
        closedAt: 1_000_000,
        realized: 5,
        deposited: 50,
        overhead: 0.5,
        fees: 1,
        stage: "growth",
        exitReason: "[tp-target] take profit",
      });
      insertEvent(livePath, "live-compound", "COMPOUND", { compoundedFeesUsd: 0.8 }, 1_000_001);
      insertPosition(livePath, {
        id: "live-sol",
        closedAt: 1_000_000,
        realized: -1,
        deposited: 20,
        overhead: 0.2,
        fees: 0.3,
        stage: "reversal",
      });
      insertEvent(
        livePath,
        "live-sol",
        "CLAIM",
        { kind: "fee_accumulation", destination: "accumulate-sol", outputUsd: 0.25 },
        1_000_002,
      );
      insertPosition(paperPath, {
        id: "paper-sweep",
        closedAt: 1_000_000,
        realized: 2,
        deposited: 80,
        overhead: 0,
        fees: 0.5,
        stage: null,
        exitReason: "[tvl-drop] tvl fell",
        exitReasonKey: "reasoning",
      });
      insertPosition(paperPath, {
        id: "paper-exited",
        closedAt: 1_000_000,
        paperExitedAt: 1_000_000,
        realized: -0.5,
        deposited: 20,
        overhead: 0.2,
        fees: 0,
        stage: "growth",
      });
      insertEvent(paperPath, "paper-sweep", "CLAIM", { kind: "exit_sweep" }, 1_000_003);

      const report = readStrategyScorecardReport(
        livePath,
        { all: true, now: 1_100_000, paperDbPath: paperPath },
        { binary: null },
      );
      expect(report.live.closedTrades).toBe(2);
      expect(report.paper?.closedTrades).toBe(2);
      expect(
        report.live.byFeeRealizationArm.find((row) => row.key === "auto_compound")?.closes,
      ).toBe(1);
      expect(
        report.live.byFeeRealizationArm.find((row) => row.key === "accumulate_sol")?.closes,
      ).toBe(1);
      expect(
        report.paper?.byFeeRealizationArm.find((row) => row.key === "exit_sweep")?.closes,
      ).toBe(1);
      expect(report.live.byMarketStage.find((row) => row.key === "growth")?.closes).toBe(1);
      expect(report.paper?.byMarketStage.find((row) => row.key === "unknown")?.closes).toBe(1);
      expect(bucketCloses(report.live.holdDurationBuckets, "under-15m")).toBe(2);
      expect(bucketCloses(report.live.quoteTokenBuckets, "usdc")).toBe(2);
      const paperCohort = report.paper!;
      expect(bucketCloses(paperCohort.holdDurationBuckets, "under-15m")).toBe(2);
      expect(bucketCloses(paperCohort.quoteTokenBuckets, "usdc")).toBe(2);
      expect(crossTabCloses(report.live.holdDurationByExitReason)).toEqual([
        ["under-15m", "tp-target", 1],
        ["under-15m", "unknown", 1],
      ]);
      expect(crossTabCloses(paperCohort.holdDurationByExitReason)).toEqual([
        ["under-15m", "tvl-drop", 1],
        ["under-15m", "unknown", 1],
      ]);

      if (bloodBinary !== null) {
        const kernelled = readStrategyScorecardReport(
          livePath,
          { all: true, now: 1_100_000, paperDbPath: paperPath },
          { binary: bloodBinary },
        );
        expect(JSON.stringify(kernelled)).toBe(JSON.stringify(report));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back when the Blood binary fails and matches the ledger fixture", () => {
    const dir = mkdtempSync(join(tmpdir(), "strategy-scorecard-broken-"));
    try {
      const broken = join(dir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      const primary = readStrategyScorecardReport(
        FIXTURE,
        { all: true, now: 1_700_001_000_000 },
        { binary: broken },
      );
      const fallback = readStrategyScorecardReport(
        FIXTURE,
        { all: true, now: 1_700_001_000_000 },
        { binary: null },
      );
      expect(JSON.stringify(primary)).toBe(JSON.stringify(fallback));
      expect(fallback.live.closedTrades).toBeGreaterThan(0);
      if (bloodBinary !== null) {
        expect(strategyScorecardLedgerParityDiffs(bloodBinary, FIXTURE)).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
