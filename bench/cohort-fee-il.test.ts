/**
 * Realized fee-vs-IL decomposition and the causal entry-veto simulator.
 *
 * The decisive properties are causality and counterfactual consistency: a rule
 * may only read retained closes on the same pool that closed strictly before
 * the position's own entry time, a vetoed close never becomes later history,
 * folds split by entry time, and an incomplete measurement never reads as a
 * measured coverage.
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
  it("separates fee capture from the non-fee leg", () => {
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
    expect(unknownFees.decomposedCloses).toBe(0);
    expect(unknownFees.liquidityPnlUsd).toBeNull();
    expect(unknownFees.ilDominantCloses).toBe(0);
    expect(unknownFees.ilDominantSharePct).toBeNull();
    expect(unknownFees.feeCoverageRatio).toBeNull();

    const negativeFees = onlyHoldBucket([
      close({ realizedPnlUsd: -2, cumulativeFeesClaimedUsd: -1 }),
    ]);
    expect(negativeFees.claimedFeesUsd).toBe(0);
    expect(negativeFees.decomposedCloses).toBe(0);
    expect(negativeFees.ilDominantCloses).toBe(0);
    expect(negativeFees.feeCoverageRatio).toBeNull();

    const unpriced = onlyHoldBucket([close({ realizedPnlUsd: null, cumulativeFeesClaimedUsd: 1 })]);
    expect(unpriced.netPnlUsd).toBeNull();
    expect(unpriced.liquidityPnlUsd).toBeNull();
    expect(unpriced.decomposedCloses).toBe(0);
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
  it("aggregates claims, the non-fee leg and the IL-dominant share per hold bucket", () => {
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
    // the unknown fee claim is left out of the decomposition entirely
    expect(bucket.decomposedCloses).toBe(2);
    expect(bucket.claimedFeesUsd).toBeCloseTo(1.5, 10);
    expect(bucket.liquidityPnlUsd).toBeCloseTo(-2.5 + 2, 10);
    expect(bucket.netPnlUsd).toBeCloseTo(0, 10);
    expect(bucket.ilDominantCloses).toBe(1);
    // denominator is the decomposed closes, not every priced close
    expect(bucket.ilDominantSharePct).toBeCloseTo(50, 10);
    expect(simulation.byHoldDuration.find((row) => row.key === "under-15m")?.closes).toBe(0);
    expect(simulation.allNetPnlUsd).toBeCloseTo(0, 10);
    expect(simulation.pricedCloses).toBe(3);
  });

  it("keeps each quote leg in its own aggregate", () => {
    const simulation = simulateCohortEntryVetoes([
      close({ poolAddress: "pool-a", tokenYSymbol: "SOL", realizedPnlUsd: -1 }),
      close({ poolAddress: "pool-b", tokenYSymbol: "USDC", realizedPnlUsd: 2 }),
      close({ poolAddress: "pool-c", tokenYSymbol: "USDC", realizedPnlUsd: -3 }),
      close({ poolAddress: "pool-d", tokenYSymbol: "BONK", realizedPnlUsd: -4 }),
    ]);
    const byKey = new Map(simulation.byQuoteToken.map((row) => [row.key, row]));
    expect(byKey.get("sol")?.closes).toBe(1);
    expect(byKey.get("usdc")?.closes).toBe(2);
    expect(byKey.get("usdc")?.netPnlUsd).toBeCloseTo(-1, 10);
    expect(byKey.get("exotic")?.closes).toBe(1);
    expect(byKey.get("exotic")?.ilDominantCloses).toBe(1);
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

  it("a zero-duration close cannot read itself and an invalidly ordered close seeds nothing", () => {
    const simulation = simulateCohortEntryVetoes([
      close({
        poolAddress: "pool-a",
        openedAt: 0,
        closedAt: 0,
        realizedPnlUsd: -3,
        cumulativeFeesClaimedUsd: 1,
      }),
      close({
        // closed BEFORE it opened: unusable as history
        poolAddress: "pool-b",
        openedAt: 2 * HOUR_MS,
        closedAt: HOUR_MS,
        realizedPnlUsd: -3,
        cumulativeFeesClaimedUsd: 1,
      }),
      close({
        poolAddress: "pool-b",
        openedAt: 3 * HOUR_MS,
        closedAt: 4 * HOUR_MS,
        realizedPnlUsd: -2,
        cumulativeFeesClaimedUsd: 0.5,
      }),
    ]);
    expect(rule(simulation, "pool-fee-il-memory").vetoedCloses).toBe(0);
    expect(rule(simulation, "pool-prior-loss").vetoedCloses).toBe(0);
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
    // the untimed entry is never fold-scored
    expect(simulation.trainPricedCloses + simulation.testPricedCloses).toBe(2);
  });

  it("prices the coverage rule on the pool's aggregate fees vs the non-fee loss", () => {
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
        openedAt: 2 * HOUR_MS,
        closedAt: 3 * HOUR_MS,
        realizedPnlUsd: 0.5,
        cumulativeFeesClaimedUsd: 0.2,
      }),
    ]);
    // First close: fees 0.9 against a 1.9 non-fee loss -> IL-dominant. The
    // second close sees that history and both pool-level rules veto it.
    const coverage = rule(simulation, "pool-fee-il-coverage");
    expect(coverage.vetoedCloses).toBe(1);
    expect(coverage.vetoedNetPnlUsd).toBeCloseTo(0.5, 10);
    expect(coverage.deltaNetPnlUsd).toBeCloseTo(-0.5, 10);
    expect(rule(simulation, "pool-fee-il-memory").vetoedCloses).toBe(1);
  });

  it("reads the whole prior history, not just the latest close", () => {
    // close1 alone is fee-covered; close2 alone is fee-short; together the
    // aggregate covers the non-fee loss, so the third entry is NOT vetoed.
    const simulation = simulateCohortEntryVetoes([
      close({
        poolAddress: "pool-a",
        openedAt: 0,
        closedAt: HOUR_MS,
        realizedPnlUsd: 5,
        cumulativeFeesClaimedUsd: 6,
      }),
      close({
        poolAddress: "pool-a",
        openedAt: 2 * HOUR_MS,
        closedAt: 3 * HOUR_MS,
        realizedPnlUsd: -2.4,
        cumulativeFeesClaimedUsd: 0.1,
      }),
      close({
        poolAddress: "pool-a",
        openedAt: 4 * HOUR_MS,
        closedAt: 5 * HOUR_MS,
        realizedPnlUsd: 1,
        cumulativeFeesClaimedUsd: 0.2,
      }),
    ]);
    // history at close2: fees 6 vs non-fee loss 1 -> covered, no veto
    // history at close3: fees 6.1 vs non-fee loss 3.5 -> covered, no veto
    expect(rule(simulation, "pool-fee-il-coverage").vetoedCloses).toBe(0);
  });

  it("drops a vetoed close from the counterfactual history of later entries", () => {
    // close2 is vetoed by the coverage rule; its large fee claim must not then
    // make close3 look covered.
    const simulation = simulateCohortEntryVetoes([
      close({
        poolAddress: "pool-a",
        openedAt: 0,
        closedAt: HOUR_MS,
        realizedPnlUsd: -0.1,
        cumulativeFeesClaimedUsd: 0.9,
      }),
      close({
        poolAddress: "pool-a",
        openedAt: 2 * HOUR_MS,
        closedAt: 3 * HOUR_MS,
        realizedPnlUsd: 4,
        cumulativeFeesClaimedUsd: 5,
      }),
      close({
        poolAddress: "pool-a",
        openedAt: 4 * HOUR_MS,
        closedAt: 5 * HOUR_MS,
        realizedPnlUsd: 1,
        cumulativeFeesClaimedUsd: 0.2,
      }),
    ]);
    const coverage = rule(simulation, "pool-fee-il-coverage");
    // close2 sees close1 (fees 0.9 vs loss 1.0) and is vetoed; close3 then
    // sees only the retained close1 and is vetoed too.
    expect(coverage.vetoedCloses).toBe(2);
    expect(coverage.vetoedNetPnlUsd).toBeCloseTo(5, 10);
  });

  it("vetoes an exotic quote leg without reading any history", () => {
    const simulation = simulateCohortEntryVetoes([
      close({ poolAddress: "pool-a", tokenYSymbol: "BONK", realizedPnlUsd: -1 }),
    ]);
    const exotic = rule(simulation, "quote-exotic");
    expect(exotic.vetoedCloses).toBe(1);
    expect(exotic.deltaNetPnlUsd).toBeCloseTo(1, 10);
  });

  it("splits folds chronologically by entry time", () => {
    const simulation = simulateCohortEntryVetoes([
      // earliest ENTRY but the latest close: entry-time folds keep it in train
      close({
        poolAddress: "pool-a",
        openedAt: 0,
        closedAt: 10 * HOUR_MS,
        realizedPnlUsd: 5,
        cumulativeFeesClaimedUsd: 0.2,
        tokenYSymbol: "BONK",
      }),
      close({ poolAddress: "pool-b", openedAt: HOUR_MS, closedAt: 2 * HOUR_MS }),
      close({ poolAddress: "pool-c", openedAt: 3 * HOUR_MS, closedAt: 4 * HOUR_MS }),
      close({ poolAddress: "pool-d", openedAt: 5 * HOUR_MS, closedAt: 6 * HOUR_MS }),
    ]);
    expect(simulation.trainPricedCloses).toBe(2);
    expect(simulation.testPricedCloses).toBe(2);
    const exotic = rule(simulation, "quote-exotic");
    expect(exotic.vetoedCloses).toBe(1);
    expect(exotic.trainDeltaUsd).toBeCloseTo(-5, 10);
    expect(exotic.testDeltaUsd).toBeNull();
  });

  it("supports a rule that improves only the test fold and rejects a train-fold loss", () => {
    // Six entries on one pool in entry-time order. The first close is
    // IL-dominant and seeds the memory rule for the five later entries.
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
    const feeIl = rule(simulation, "pool-fee-il-memory");
    expect(feeIl.vetoedCloses).toBe(5);
    expect(feeIl.testVetoedPricedCloses).toBe(3);
    expect(feeIl.trainDeltaUsd).toBeCloseTo(2, 10);
    expect(feeIl.testDeltaUsd).toBeCloseTo(3, 10);
    expect(feeIl.outOfSampleSupported).toBe(true);

    // A rule that vetoes a profitable train fold is never supported, even
    // when the test fold would improve.
    const mixed = simulateCohortEntryVetoes(
      [0, 1, 2, 3, 4, 5].map((index) =>
        close({
          poolAddress: `pool-${index}`,
          openedAt: index * 2 * HOUR_MS,
          closedAt: index * 2 * HOUR_MS + HOUR_MS,
          realizedPnlUsd: index < 3 ? 2 : -3,
          cumulativeFeesClaimedUsd: 0.4,
          tokenYSymbol: "BONK",
        }),
      ),
    );
    const exotic = rule(mixed, "quote-exotic");
    expect(exotic.trainDeltaUsd).toBeCloseTo(-6, 10);
    expect(exotic.testDeltaUsd).toBeCloseTo(9, 10);
    expect(exotic.outOfSampleSupported).toBe(false);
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

  it("uses pre-window history rows without scoring them", () => {
    const simulation = simulateCohortEntryVetoes(
      [
        close({
          poolAddress: "pool-a",
          openedAt: 100 * HOUR_MS,
          closedAt: 101 * HOUR_MS,
          realizedPnlUsd: -1,
          cumulativeFeesClaimedUsd: 0.2,
        }),
      ],
      {
        historyRows: [
          close({
            poolAddress: "pool-a",
            openedAt: 0,
            closedAt: HOUR_MS,
            realizedPnlUsd: -3,
            cumulativeFeesClaimedUsd: 1,
          }),
        ],
      },
    );
    expect(simulation.closes).toBe(1);
    const feeIl = rule(simulation, "pool-fee-il-memory");
    expect(feeIl.vetoedCloses).toBe(1);
    expect(feeIl.vetoedNetPnlUsd).toBeCloseTo(-1, 10);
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
  const insertEvent = db.query(
    `INSERT INTO position_events (position_id, event, metadata, created_at, value_usd, fees_usd)
     VALUES (?, ?, ?, ?, ?, NULL)`,
  );
  insertEvent.run("p1", "ENTER", JSON.stringify({ fillVerified: true }), 0, 30);
  insertEvent.run("p1", "EXIT", JSON.stringify({ kind: "normal" }), HOUR_MS, -3);
  insertEvent.run("p2", "ENTER", JSON.stringify({ fillVerified: true }), 2 * HOUR_MS, 30);
  insertEvent.run("p2", "EXIT", JSON.stringify({ kind: "normal" }), 3 * HOUR_MS, -2);
  insertEvent.run("p3", "ENTER", JSON.stringify({ fillVerified: true }), 4 * HOUR_MS, 30);
  insertEvent.run("p3", "EXIT", JSON.stringify({ kind: "normal" }), 5 * HOUR_MS, 4);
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

  it("scores only the economic cohort and feeds pre-window pool history", () => {
    const dir = mkdtempSync(join(tmpdir(), "cohort-fee-il-window-"));
    try {
      const dbPath = join(dir, "window.sqlite");
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE positions (
          position_id TEXT PRIMARY KEY, pool_address TEXT, timestamp REAL, closed_at REAL,
          realized_pnl_usd REAL, deposited_usd REAL, entry_overhead_usd REAL,
          cumulative_fees_claimed_usd REAL, token_x_symbol TEXT, token_y_symbol TEXT,
          position_mode TEXT
        );
        CREATE TABLE position_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, position_id TEXT, event TEXT, metadata TEXT,
          created_at INTEGER, value_usd REAL, fees_usd REAL
        );
      `);
      const insert = db.query(
        `INSERT INTO positions (position_id, pool_address, timestamp, closed_at, realized_pnl_usd,
           deposited_usd, entry_overhead_usd, cumulative_fees_claimed_usd, token_x_symbol,
           token_y_symbol, position_mode)
         VALUES (?, ?, ?, ?, ?, 30, 0.3, ?, 'SOL', 'SOL', 'normal')`,
      );
      const insertEvent = db.query(
        `INSERT INTO position_events (position_id, event, metadata, created_at, value_usd, fees_usd)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      );
      const add = (
        id: string,
        pool: string,
        openedAt: number,
        closedAt: number,
        realized: number,
        fees: number,
        kind: string,
      ) => {
        insert.run(id, pool, openedAt, closedAt, realized, fees);
        insertEvent.run(id, "ENTER", JSON.stringify({ fillVerified: true }), openedAt, 30);
        insertEvent.run(id, "EXIT", JSON.stringify({ kind }), closedAt, realized);
      };
      // pre-window IL-dominant close on pool-a
      add("p1", "pool-a", 20 * HOUR_MS, 21 * HOUR_MS, -3, 1, "normal");
      // in-window closes: p2 on pool-a (history p1), p3 on pool-b
      add("p2", "pool-a", 24 * HOUR_MS, 26 * HOUR_MS, -2, 0.5, "normal");
      add("p3", "pool-b", 27 * HOUR_MS, 28 * HOUR_MS, 4, 0.2, "normal");
      // quarantined synthetic close in the window must not enter the replay
      add("p4", "pool-b", 29 * HOUR_MS, 30 * HOUR_MS, -9, 1, "tx_history_backfill");
      db.close();

      // window is now - 1 day = 26h: p1 is history only, p2/p3/p4 are in window
      const report = readStrategyScorecardReport(
        dbPath,
        { windowDays: 1, now: 50 * HOUR_MS },
        { binary: null },
      );
      const simulation = report.live.vetoSimulation!;
      expect(simulation.closes).toBe(2);
      expect(report.live.closedTrades).toBe(2);
      const feeIl = rule(simulation, "pool-fee-il-memory");
      expect(feeIl.vetoedCloses).toBe(1);
      expect(feeIl.vetoedNetPnlUsd).toBeCloseTo(-2, 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
