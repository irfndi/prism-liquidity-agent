/**
 * Realized fee-vs-IL decomposition and the causal entry-veto simulator.
 *
 * The decisive property is causality: a rule may only read closes on the same
 * pool that were already closed at or before the position's own entry time, so
 * a losing close can never veto the position that produced it or any position
 * that was already open when it closed.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  holdDurationBucketKey,
  quoteTokenBucketKey,
  simulateCohortEntryVetoes,
  type CohortFeeIlRow,
  type CohortVetoSimulationRule,
} from "../engine/cohort-fee-il.js";
import { readStrategyScorecardReport } from "../cli/forensics.js";

const HOUR_MS = 3_600_000;

function rule(
  simulation: ReturnType<typeof simulateCohortEntryVetoes>,
  id: CohortVetoSimulationRule["id"],
): CohortVetoSimulationRule {
  const found = simulation.rules.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`rule ${id} missing from the simulation`);
  return found;
}

function close(overrides: Partial<CohortFeeIlRow> = {}): CohortFeeIlRow {
  return {
    poolAddress: "pool-a",
    openedAt: 0,
    closedAt: HOUR_MS,
    realizedPnlUsd: 1,
    cumulativeFeesClaimedUsd: 0.4,
    tokenYSymbol: "SOL",
    ...overrides,
  };
}

function onlyHoldBucket(rows: ReadonlyArray<CohortFeeIlRow>) {
  const bucket = simulateCohortEntryVetoes(rows).byHoldDuration.find((row) => row.key === "1h-4h");
  if (bucket === undefined) throw new Error("1h-4h bucket missing");
  return bucket;
}

describe("fee-vs-IL decomposition", () => {
  it("separates fee capture from the liquidity leg", () => {
    const dominated = onlyHoldBucket([
      close({ realizedPnlUsd: -2, cumulativeFeesClaimedUsd: 0.5 }),
    ]);
    expect(dominated.claimedFeesUsd).toBe(0.5);
    expect(dominated.liquidityPnlUsd).toBe(-2.5);
    expect(dominated.ilDominantCloses).toBe(1);
    expect(dominated.feeCoverageRatio).toBeCloseTo(0.2, 10);

    const feeCovered = onlyHoldBucket([
      close({ realizedPnlUsd: 1, cumulativeFeesClaimedUsd: 1.5 }),
    ]);
    expect(feeCovered.liquidityPnlUsd).toBe(-0.5);
    expect(feeCovered.ilDominantCloses).toBe(0);
    expect(feeCovered.feeCoverageRatio).toBeCloseTo(3, 10);

    const profitable = onlyHoldBucket([close({ realizedPnlUsd: 3, cumulativeFeesClaimedUsd: 1 })]);
    expect(profitable.liquidityPnlUsd).toBe(2);
    expect(profitable.ilDominantCloses).toBe(0);
    expect(profitable.feeCoverageRatio).toBeNull();
  });

  it("never reads an unmeasured fee claim as zero fees", () => {
    const unknownFees = onlyHoldBucket([
      close({ realizedPnlUsd: -2, cumulativeFeesClaimedUsd: null }),
    ]);
    expect(unknownFees.claimedFeesUsd).toBe(0);
    expect(unknownFees.liquidityPnlUsd).toBeNull();
    expect(unknownFees.ilDominantCloses).toBe(0);
    expect(unknownFees.feeCoverageRatio).toBeNull();

    const negativeFees = onlyHoldBucket([
      close({ realizedPnlUsd: -2, cumulativeFeesClaimedUsd: -1 }),
    ]);
    expect(negativeFees.claimedFeesUsd).toBe(0);
    expect(negativeFees.ilDominantCloses).toBe(0);
    expect(negativeFees.feeCoverageRatio).toBeNull();

    const unpriced = onlyHoldBucket([close({ realizedPnlUsd: null, cumulativeFeesClaimedUsd: 1 })]);
    expect(unpriced.netPnlUsd).toBeNull();
    expect(unpriced.liquidityPnlUsd).toBeNull();
    expect(unpriced.ilDominantCloses).toBe(0);
  });

  it("keeps the scorecard hold and quote buckets", () => {
    expect(holdDurationBucketKey(close({ openedAt: 0, closedAt: 14 * 60_000 }))).toBe("under-15m");
    expect(holdDurationBucketKey(close({ openedAt: 0, closedAt: 45 * 60_000 }))).toBe("15m-1h");
    expect(holdDurationBucketKey(close({ openedAt: 0, closedAt: 2 * HOUR_MS }))).toBe("1h-4h");
    expect(holdDurationBucketKey(close({ openedAt: 0, closedAt: 8 * HOUR_MS }))).toBe("4h-12h");
    expect(holdDurationBucketKey(close({ openedAt: 0, closedAt: 13 * HOUR_MS }))).toBe("12h-plus");
    expect(holdDurationBucketKey(close({ openedAt: null, closedAt: HOUR_MS }))).toBe("unknown");
    expect(holdDurationBucketKey(close({ openedAt: HOUR_MS, closedAt: 0 }))).toBe("unknown");
    expect(quoteTokenBucketKey(close({ tokenYSymbol: "WSOL" }))).toBe("sol");
    expect(quoteTokenBucketKey(close({ tokenYSymbol: "usdc" }))).toBe("usdc");
    expect(quoteTokenBucketKey(close({ tokenYSymbol: "PYUSD" }))).toBe("stable-other");
    expect(quoteTokenBucketKey(close({ tokenYSymbol: "BONK" }))).toBe("exotic");
    expect(quoteTokenBucketKey(close({ tokenYSymbol: null }))).toBe("unknown");
  });
});

describe("fee-vs-IL cohorts", () => {
  it("aggregates claims, liquidity PnL and the IL-dominant share per hold bucket", () => {
    const simulation = simulateCohortEntryVetoes([
      close({
        poolAddress: "pool-a",
        openedAt: 0,
        closedAt: HOUR_MS,
        realizedPnlUsd: -2,
        cumulativeFeesClaimedUsd: 0.5,
      }),
      close({
        poolAddress: "pool-b",
        openedAt: 0,
        closedAt: 2 * HOUR_MS,
        realizedPnlUsd: 3,
        cumulativeFeesClaimedUsd: 1,
      }),
      close({
        poolAddress: "pool-c",
        openedAt: 0,
        closedAt: 3 * HOUR_MS,
        realizedPnlUsd: -1,
        cumulativeFeesClaimedUsd: null,
      }),
    ]);
    const bucket = simulation.byHoldDuration.find((row) => row.key === "1h-4h")!;
    expect(bucket.closes).toBe(3);
    expect(bucket.pricedCloses).toBe(3);
    expect(bucket.claimedFeesUsd).toBeCloseTo(1.5, 10);
    expect(bucket.liquidityPnlUsd).toBeCloseTo(0 - 2.5 + 2, 10);
    expect(bucket.netPnlUsd).toBeCloseTo(0, 10);
    expect(bucket.ilDominantCloses).toBe(1);
    expect(bucket.ilDominantSharePct).toBeCloseTo(100 / 3, 10);
    expect(simulation.byHoldDuration.find((row) => row.key === "under-15m")?.closes).toBe(0);
    const exotic = simulation.byQuoteToken.find((row) => row.key === "sol")!;
    expect(exotic.closes).toBe(3);
    expect(simulation.allNetPnlUsd).toBeCloseTo(0, 10);
    expect(simulation.pricedCloses).toBe(3);
  });
});

describe("causal entry-veto simulation", () => {
  it("never vetoes from its own outcome or from a close that was not yet known", () => {
    const simulation = simulateCohortEntryVetoes([
      {
        poolAddress: "pool-a",
        openedAt: 0,
        closedAt: HOUR_MS,
        realizedPnlUsd: -3,
        cumulativeFeesClaimedUsd: 1,
        tokenYSymbol: "SOL",
      },
      {
        // opened while the losing close above was still OPEN, so its outcome
        // was not knowable at this entry time
        poolAddress: "pool-a",
        openedAt: HOUR_MS / 2,
        closedAt: 2 * HOUR_MS,
        realizedPnlUsd: -2,
        cumulativeFeesClaimedUsd: 0.5,
        tokenYSymbol: "SOL",
      },
      {
        // opened after the first close and so may read it
        poolAddress: "pool-a",
        openedAt: 2 * HOUR_MS,
        closedAt: 3 * HOUR_MS,
        realizedPnlUsd: -1,
        cumulativeFeesClaimedUsd: 0.2,
        tokenYSymbol: "SOL",
      },
      {
        // a different pool shares nothing with the losing history
        poolAddress: "pool-b",
        openedAt: 3 * HOUR_MS,
        closedAt: 4 * HOUR_MS,
        realizedPnlUsd: -5,
        cumulativeFeesClaimedUsd: 0.1,
        tokenYSymbol: "SOL",
      },
    ]);
    const feeIl = rule(simulation, "pool-fee-il-memory");
    expect(feeIl.vetoedCloses).toBe(1);
    expect(feeIl.vetoedNetPnlUsd).toBeCloseTo(-1, 10);
    expect(feeIl.deltaNetPnlUsd).toBeCloseTo(1, 10);

    const priorLoss = rule(simulation, "pool-prior-loss");
    expect(priorLoss.vetoedCloses).toBe(1);
    expect(priorLoss.vetoedNetPnlUsd).toBeCloseTo(-1, 10);
  });

  it("fails open when the entry time or the pool is unknown", () => {
    const simulation = simulateCohortEntryVetoes([
      close({
        poolAddress: "pool-a",
        openedAt: 0,
        closedAt: HOUR_MS,
        realizedPnlUsd: -3,
        cumulativeFeesClaimedUsd: 1,
      }),
      close({
        poolAddress: "pool-a",
        openedAt: null,
        closedAt: 2 * HOUR_MS,
        realizedPnlUsd: -2,
        cumulativeFeesClaimedUsd: 0.5,
      }),
      close({
        poolAddress: null,
        openedAt: 3 * HOUR_MS,
        closedAt: 4 * HOUR_MS,
        realizedPnlUsd: -1,
        cumulativeFeesClaimedUsd: 0.2,
      }),
    ]);
    expect(rule(simulation, "pool-fee-il-memory").vetoedCloses).toBe(0);
    expect(rule(simulation, "pool-prior-loss").vetoedCloses).toBe(0);
    expect(rule(simulation, "pool-fee-il-coverage").vetoedCloses).toBe(0);
  });

  it("prices the coverage rule on the pool's aggregate fees vs liquidity loss", () => {
    const simulation = simulateCohortEntryVetoes([
      close({
        poolAddress: "pool-a",
        openedAt: 0,
        closedAt: HOUR_MS,
        realizedPnlUsd: -1,
        cumulativeFeesClaimedUsd: 0.9,
      }),
      close({
        poolAddress: "pool-a",
        openedAt: HOUR_MS,
        closedAt: 2 * HOUR_MS,
        realizedPnlUsd: 0.5,
        cumulativeFeesClaimedUsd: 0.2,
      }),
    ]);
    // First close: fees 0.9 against a 1.9 liquidity loss -> IL-dominant. The
    // second close sees that history and both pool-level rules veto it.
    const coverage = rule(simulation, "pool-fee-il-coverage");
    expect(coverage.vetoedCloses).toBe(1);
    expect(coverage.vetoedNetPnlUsd).toBeCloseTo(0.5, 10);
    expect(coverage.deltaNetPnlUsd).toBeCloseTo(-0.5, 10);
    expect(rule(simulation, "pool-fee-il-memory").vetoedCloses).toBe(1);
  });

  it("vetoes an exotic quote leg without reading any history", () => {
    const simulation = simulateCohortEntryVetoes([
      close({ poolAddress: "pool-a", tokenYSymbol: "BONK", realizedPnlUsd: -1 }),
    ]);
    const exotic = rule(simulation, "quote-exotic");
    expect(exotic.vetoedCloses).toBe(1);
    expect(exotic.deltaNetPnlUsd).toBeCloseTo(1, 10);
  });

  it("splits folds chronologically and only supports a rule that works out of sample", () => {
    // Six priced closes on one pool, chronological: the first three are the
    // train fold and the last three the test fold. The first close is
    // IL-dominated and every later close is a fresh ENTER on the same pool.
    const rows: CohortFeeIlRow[] = [0, 1, 2, 3, 4, 5].map((index) =>
      close({
        poolAddress: "pool-a",
        openedAt: index * 2 * HOUR_MS,
        closedAt: index * 2 * HOUR_MS + HOUR_MS,
        realizedPnlUsd: index === 0 ? -4 : -1,
        cumulativeFeesClaimedUsd: index === 0 ? 1 : 0.2,
      }),
    );
    const simulation = simulateCohortEntryVetoes(rows);
    expect(simulation.trainPricedCloses).toBe(3);
    expect(simulation.testPricedCloses).toBe(3);
    const feeIl = rule(simulation, "pool-fee-il-memory");
    // closes 1..5 see the first close's IL-dominant history
    expect(feeIl.vetoedCloses).toBe(5);
    expect(feeIl.testVetoedPricedCloses).toBe(3);
    expect(feeIl.trainDeltaUsd).toBeCloseTo(2, 10);
    expect(feeIl.testDeltaUsd).toBeCloseTo(3, 10);
    expect(feeIl.outOfSampleSupported).toBe(true);

    // A rule that only vetoes profitable closes is never supported: the first
    // close is a WIN here, so skipping it loses money.
    const winners = simulateCohortEntryVetoes(
      rows.map((row) => ({ ...row, realizedPnlUsd: 1, cumulativeFeesClaimedUsd: 0.5 })),
    );
    expect(rule(winners, "pool-prior-loss").outOfSampleSupported).toBe(false);
    expect(rule(winners, "pool-fee-il-memory").vetoedCloses).toBe(0);
  });

  it("requires the minimum test-fold sample before calling a rule supported", () => {
    const rows: CohortFeeIlRow[] = [0, 1].map((index) =>
      close({
        poolAddress: "pool-a",
        openedAt: index * 2 * HOUR_MS,
        closedAt: index * 2 * HOUR_MS + HOUR_MS,
        realizedPnlUsd: -4,
        cumulativeFeesClaimedUsd: 1,
      }),
    );
    const simulation = simulateCohortEntryVetoes(rows);
    const feeIl = rule(simulation, "pool-fee-il-memory");
    expect(feeIl.vetoedCloses).toBe(1);
    expect(feeIl.testVetoedPricedCloses).toBeLessThan(3);
    expect(feeIl.outOfSampleSupported).toBe(false);
  });
});

function makeScorecardDb(dir: string): string {
  const path = join(dir, "live.sqlite");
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
      position_mode TEXT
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
  const insert = db.query(
    `INSERT INTO positions (position_id, pool_address, timestamp, closed_at, realized_pnl_usd,
       deposited_usd, entry_overhead_usd, cumulative_fees_claimed_usd, token_x_symbol,
       token_y_symbol, position_mode)
     VALUES (?, ?, ?, ?, ?, 30, 0.3, ?, 'SOL', ?, 'normal')`,
  );
  insert.run("p1", "pool-a", 0, HOUR_MS, -3, 1, "SOL");
  insert.run("p2", "pool-a", 2 * HOUR_MS, 3 * HOUR_MS, -2, 0.5, "SOL");
  insert.run("p3", "pool-b", 4 * HOUR_MS, 5 * HOUR_MS, 4, 0.2, "SOL");
  db.close();
  return path;
}

describe("scorecard report wiring", () => {
  it("attaches the veto simulation to the live cohort", () => {
    const dir = mkdtempSync(join(tmpdir(), "cohort-fee-il-"));
    try {
      const dbPath = makeScorecardDb(dir);
      const report = readStrategyScorecardReport(
        dbPath,
        { all: true, now: 100 * HOUR_MS },
        { binary: null },
      );
      const simulation = report.live.vetoSimulation;
      expect(simulation).toBeDefined();
      expect(simulation!.closes).toBe(3);
      expect(simulation!.pricedCloses).toBe(3);
      const feeIl = rule(simulation!, "pool-fee-il-memory");
      expect(feeIl.vetoedCloses).toBe(1);
      expect(feeIl.vetoedNetPnlUsd).toBeCloseTo(-2, 10);
      const exotic = rule(simulation!, "quote-exotic");
      expect(exotic.vetoedCloses).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
